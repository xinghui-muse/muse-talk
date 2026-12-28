// 独立运行服务端：空间代码（server/src/actions.ts）原样运行，
// 平台接缝在这里组装——存储 bun:sqlite + drizzle 迁移、模型走
// LLM 环境变量、agent 走工具循环、背景文件走 BACKGROUND_FILE、
// 定时同步用本地定时器。空间里这些由平台提供，接口形状一致。

import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Actions } from "../server/src/actions";
import * as schema from "../server/src/schema";
import { spawnTask } from "./agent";
import { llmConfigured } from "./llm";
import type { Ctx } from "./space-sdk/index";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.DATA_DIR || join(root, "data");
mkdirSync(dataDir, { recursive: true });
const sqlite = new Database(join(dataDir, "muse-talk.db"), { create: true });
sqlite.exec("PRAGMA journal_mode=WAL;");

// drizzle 迁移按序执行，已执行的记在 _migrations，重复启动不重跑。
sqlite.exec(
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
);
const applied = new Set(
  (sqlite.query("SELECT name FROM _migrations").all() as Array<{ name: string }>).map(
    (r) => r.name,
  ),
);
for (const file of readdirSync(join(root, "drizzle"))
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  if (applied.has(file)) continue;
  const sql = readFileSync(join(root, "drizzle", file), "utf8");
  sqlite.transaction(() => {
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
    sqlite
      .query("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)")
      .run(file, Date.now());
  })();
}

const dbBase = drizzle(sqlite, { schema });
// 空间版 db 有 batch（一批语句一起落）；bun:sqlite 的 drizzle 没有，
// 兼容层补上：顺序逐条执行，形状与空间版一致。
const db = new Proxy(dbBase, {
  get(target, prop, receiver) {
    if (prop === "batch") {
      return async (statements: Array<PromiseLike<unknown>>) => {
        const results: unknown[] = [];
        for (const stmt of statements) results.push(await stmt);
        return results;
      };
    }
    const value = Reflect.get(target, prop, receiver);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const actionNames = Object.keys(Actions);

async function invoke(name: string, args: unknown): Promise<unknown> {
  const def = (Actions as Record<string, any>)[name];
  if (!def) throw new Error(`未知动作 ${name}`);
  const parsed = def.request.parse(args ?? {});
  const result = await def.handler(ctx, parsed);
  return def.response.parse(result);
}

const ctx: Ctx = {
  db: () => db,
  viewer: { isOwner: true },
  invalidateQueries: () => {},
  agent: {
    spawnTask: (prompt, opts) => {
      if (!llmConfigured()) {
        // 同步照实报错，talk / startOpening 会把错误存到这一轮，
        // 页面明示未配置，不假装角色在想。
        return Promise.reject(
          new Error(
            "LLM_API_KEY 未配置：独立版的回复需要自备 OpenAI 兼容接口凭据（见 .env.example）",
          ),
        );
      }
      // 后台跑，不堵动作响应；成败由 saveReply 等交付动作落地
      // 与否体现，页面轮询，与空间版派发语义一致。
      void spawnTask(prompt, opts, invoke, actionNames).catch((err) =>
        console.error(`[agent] ${opts.expectsAction} 失败：`, err),
      );
      return Promise.resolve({ ok: true });
    },
  },
};

// 背景文件：配了 BACKGROUND_FILE 就整份送入（启动时与每轮定时
// 同步前），与空间版 syncBackgroundFile 同一入口。读不到不送，
// 旧背景保留。
async function ingestBackgroundFile() {
  const path = process.env.BACKGROUND_FILE;
  if (!path || !existsSync(path)) return;
  try {
    await invoke("syncBackgroundFile", { text: readFileSync(path, "utf8") });
  } catch (err) {
    console.error("[background] 送入失败：", err);
  }
}

const clientDir = join(root, "standalone", "dist", "client");
const port = Number(process.env.PORT || 4174);

const server = Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/actions" && req.method === "POST") {
      try {
        const body = (await req.json()) as { action: string; args?: unknown };
        const result = await invoke(body.action, body.args);
        return Response.json({ ok: true, result });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 400 },
        );
      }
    }
    if (url.pathname === "/healthz") return Response.json({ ok: true });
    const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const file = Bun.file(join(clientDir, rel));
    if (await file.exists()) return new Response(file);
    const index = Bun.file(join(clientDir, "index.html"));
    if (await index.exists()) return new Response(index);
    return new Response("client 未构建：先 bun run build:standalone", {
      status: 503,
    });
  },
});

console.log(`muse-talk 独立版 http://localhost:${server.port}（数据 ${dataDir}）`);
void ingestBackgroundFile();

// 定时同步：SYNC_HOURS 默认 0.5（与空间版每半小时一致），设 0
// 关闭。每轮先把 BACKGROUND_FILE 整份送入。共享近况提炼
// （refreshSharedMemory）在空间版由 Muse 本人读自己的记忆完成；
// 独立版没有这份记忆来源，默认不自动提炼，配 SHARED_SYNC=1
// 才让自备 LLM 按背景文件与上一份近况提炼。
const syncHours = Number(process.env.SYNC_HOURS ?? 0.5);
if (syncHours > 0) {
  const tick = async () => {
    await ingestBackgroundFile();
    if (process.env.SHARED_SYNC === "1") {
      await invoke("refreshSharedMemory", {}).catch((err) =>
        console.error("[sync] 失败：", err),
      );
    }
  };
  setInterval(tick, syncHours * 3600_000);
}
