// 独立运行服务端：空间代码（server/src/actions.ts）原样运行，
// 平台接缝在这里组装——存储 node:sqlite + drizzle 迁移、模型走
// LLM 环境变量、agent 走工具循环、背景文件走 BACKGROUND_FILE、
// 定时同步用本地定时器。空间里这些由平台提供，接口形状一致。

import { drizzle } from "drizzle-orm/sqlite-proxy";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Actions } from "../server/src/actions";
import { privilegedHandlers } from "../server/src/privileged";
import * as schema from "../server/src/schema";
import { spawnTask } from "./agent";
import { chatComplete, llmConfigured } from "./llm";
import { z, type Ctx } from "./space-sdk/index";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
// Node 不自动读 .env（Bun 会），这里显式加载仓库根的 .env。
const envFile = join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);
const dataDir = process.env.DATA_DIR || join(root, "data");
mkdirSync(dataDir, { recursive: true });
const sqlite = new DatabaseSync(join(dataDir, "muse-talk.db"));
sqlite.exec("PRAGMA journal_mode=WAL;");

// drizzle 迁移按序执行，已执行的记在 _migrations，重复启动不重跑。
sqlite.exec(
  "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
);
const applied = new Set(
  (sqlite.prepare("SELECT name FROM _migrations").all() as Array<{ name: string }>).map(
    (r) => r.name,
  ),
);
for (const file of readdirSync(join(root, "drizzle"))
  .filter((f) => f.endsWith(".sql"))
  .sort()) {
  if (applied.has(file)) continue;
  const sql = readFileSync(join(root, "drizzle", file), "utf8");
  sqlite.exec("BEGIN");
  try {
    for (const stmt of sql.split("--> statement-breakpoint")) {
      const trimmed = stmt.trim();
      if (trimmed) sqlite.exec(trimmed);
    }
    sqlite
      .prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)")
      .run(file, Date.now());
    sqlite.exec("COMMIT");
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

// drizzle 的 sqlite-proxy 驱动接 node:sqlite：空间代码的查询全部
// await，形状与空间版一致；batch 由驱动的 batchCallback 提供
// （一批语句一个事务）。
type RemoteMethod = "run" | "all" | "values" | "get";
function runRemote(sql: string, params: unknown[], method: RemoteMethod) {
  const stmt = sqlite.prepare(sql);
  stmt.setReturnArrays(true);
  const bound = params.map((v) =>
    typeof v === "boolean" ? (v ? 1 : 0) : (v as never),
  );
  if (method === "run") {
    stmt.run(...bound);
    return { rows: [] as unknown[] };
  }
  if (method === "get") {
    return { rows: (stmt.get(...bound) as unknown[]) ?? [] };
  }
  return { rows: stmt.all(...bound) as unknown[][] };
}
const db = drizzle(
  async (sql, params, method) => runRemote(sql, params, method),
  async (batch) => {
    sqlite.exec("BEGIN");
    try {
      const results = batch.map((q) => runRemote(q.sql, q.params, q.method));
      sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      sqlite.exec("ROLLBACK");
      throw err;
    }
  },
  { schema },
);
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
  // 决策门判定：与聊天同一个 LLM（同一份 LLM_* 配置，不另配
  // 模型）。schema 转 JSON Schema 作输出契约，模型只回 JSON，
  // 解析后按 schema 校验再返回；没配 key 时 chatComplete 照实
  // 抛错，动作层静默降级回自判版。
  inference: {
    async complete(prompt, options) {
      const jsonSchema = JSON.stringify(z.toJSONSchema(options.schema));
      const message = await chatComplete(
        [
          ...(options.system ? [{ role: "system" as const, content: options.system }] : []),
          {
            role: "user" as const,
            content: `${prompt}\n\n只输出一个 JSON 对象，不要代码围栏、不要解释，形状符合这个 JSON Schema：\n${jsonSchema}`,
          },
        ],
        { timeoutMs: (options.timeout_secs ?? 60) * 1000 },
      );
      const text = (message.content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
      return options.schema.parse(JSON.parse(text));
    },
  },
  // 语音缓存的二进制存储：文件落在 data/blobs/<key>，页面经
  // /blobs/<key> 取。key 只许相对路径，不许跳出 blobs 目录。
  blobs: {
    async put(key, bytes) {
      const target = blobPath(key);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    },
    async getUrl(key) {
      return `/blobs/${key}`;
    },
    async delete(key) {
      rmSync(blobPath(key), { force: true });
    },
  },
  // 特权处理：独立版直接调空间代码的 handler（本机语音合成
  // 命令）。部署环境没有这个命令时 handler 抛错，动作层把那
  // 一句语音当作没有——按钮音效与文字照常。
  async executePrivileged(descriptor, args) {
    const handler = (
      privilegedHandlers as Record<string, (a: unknown) => Promise<unknown>>
    )[descriptor.name];
    if (!handler) throw new Error(`未知特权处理 ${descriptor.name}`);
    return handler(descriptor.request.parse(args)) as never;
  },
};

const blobsDir = join(dataDir, "blobs");
function blobPath(key: string): string {
  const target = resolve(blobsDir, key);
  if (target !== blobsDir && !target.startsWith(blobsDir + sep)) {
    throw new Error(`非法 blob key ${key}`);
  }
  return target;
}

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

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".mp3": "audio/mpeg",
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const sendJson = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/actions" && req.method === "POST") {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        action: string;
        args?: unknown;
      };
      const result = await invoke(body.action, body.args);
      sendJson(200, { ok: true, result });
    } catch (err) {
      sendJson(400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }
  if (url.pathname === "/healthz") return sendJson(200, { ok: true });
  if (url.pathname.startsWith("/blobs/") && req.method === "GET") {
    try {
      const target = blobPath(decodeURIComponent(url.pathname.slice(7)));
      if (!existsSync(target)) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        return res.end("not found");
      }
      res.writeHead(200, {
        "content-type": MIME[extname(target)] ?? "application/octet-stream",
        "cache-control": "private, max-age=31536000, immutable",
      });
      return res.end(readFileSync(target));
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      return res.end("bad blob key");
    }
  }
  const rel = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
  const filePath = join(clientDir, rel);
  const target = existsSync(filePath) ? filePath : join(clientDir, "index.html");
  if (!existsSync(target)) {
    res.writeHead(503, { "content-type": "text/plain; charset=utf-8" });
    res.end("client 未构建：先 npm run build");
    return;
  }
  res.writeHead(200, {
    "content-type": MIME[extname(target)] ?? "application/octet-stream",
  });
  res.end(readFileSync(target));
});
await new Promise<void>((resolve) => server.listen(port, resolve));

console.log(`muse-talk 独立版 http://localhost:${port}（数据 ${dataDir}）`);
void ingestBackgroundFile();

// 定时同步：SYNC_HOURS 默认 0.5（与空间版每半小时一致），设 0
// 关闭。每轮先把 BACKGROUND_FILE 整份送入。共享近况提炼
// （refreshSharedMemory）在空间版由 Muse 本人读自己的记忆完成；
// 独立版没有这份记忆来源，默认不自动提炼，配 SHARED_SYNC=1
// 才让自备 LLM 按背景文件与上一份近况提炼。
// 主动聊心跳（不在场档）：本地定时器每 30 分钟跑与空间版同一
// 检查函数（proactiveHeartbeat 动作）——纯代码闸门，零模型调
// 用，只有可能开口时才唤起 agent 留话。在场档由页面本地每 2
// 分钟检查，随客户端代码走。PROACTIVE=0 关闭。
if (process.env.PROACTIVE !== "0") {
  setInterval(
    () => {
      void invoke("proactiveHeartbeat", {}).catch((err) =>
        console.error("[proactive] 心跳失败：", err),
      );
    },
    30 * 60_000,
  );
}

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
