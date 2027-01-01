// 独立运行兼容层测试：SDK shim 形状、模型未配置照实报错、
// agent 未配置照实报错。空间代码本身的行为由空间侧验收，
// 这里只验空间代码之外的这一层。构建后由 node --test 运行。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defineAction, z } from "../standalone/space-sdk/index";
import { chatComplete } from "../standalone/llm";
import { spawnTask } from "../standalone/agent";

describe("space-sdk shim", () => {
  test("defineAction 原样返回定义，z 可用", async () => {
    const def = defineAction({
      description: "t",
      request: z.object({ n: z.number() }),
      response: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
    });
    assert.deepEqual(def.request.parse({ n: 1 }), { n: 1 });
    assert.throws(() => def.request.parse({ n: "x" }));
  });
});

describe("未配置照实报错", () => {
  test("LLM 没配 key 时报错", async () => {
    const saved = process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      await assert.rejects(
        chatComplete([{ role: "user", content: "hi" }]),
        /LLM_API_KEY/,
      );
    } finally {
      if (saved) process.env.LLM_API_KEY = saved;
    }
  });

  test("agent 没配 key 时报错，不假装派发成功", async () => {
    const saved = process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      await assert.rejects(
        spawnTask("prompt", { expectsAction: "saveReply" }, async () => null, [
          "saveReply",
        ]),
        /LLM_API_KEY/,
      );
    } finally {
      if (saved) process.env.LLM_API_KEY = saved;
    }
  });
});

// ---- 聊天历史概要与索引（docs/CHAT-HISTORY-INDEX.md 验收）----
// 构造数据 + 假 agent 派发，直接调空间动作：独立版与空间版
// 同一套动作与提炼通路，这里验的就是那条通路。时区用 UTC，
// 日期按相对今天构造，不碰任何真实对话数据。
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { Actions } from "../server/src/actions";
import { gateJudgmentPrompt } from "../server/src/talk";
import { renderEpisodeIndex, residentHistory } from "../server/src/episodes";
import * as schema from "../server/src/schema";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const DAY = 86_400_000;

function utcDay(offsetDays: number, hour = 10): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, hour, 0, 0),
  );
}

function openingArgs(at = new Date()) {
  return {
    hour: at.getUTCHours(),
    minute: at.getUTCMinutes(),
    year: at.getUTCFullYear(),
    month: at.getUTCMonth() + 1,
    day: at.getUTCDate(),
    weekday: at.getUTCDay(),
    timezone: "UTC",
  };
}

type Dispatch = { prompt: string; expectsAction: string };

function makeSpace(opts?: {
  failSpawn?: boolean;
  /** 决策门判定 mock 的返回；缺省判无历史断言。 */
  gateJudgment?: { hasHistoricalAssertion: boolean; assertions: string[] };
  /** 决策门判定 mock 抛错（模拟判定调用失败）。 */
  gateError?: boolean;
  /** 决策门判定 mock 先等这个 promise（模拟判定在飞）。 */
  gateHold?: Promise<void>;
}) {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of readdirSync(join(repoRoot, "drizzle"))
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    const sql = readFileSync(join(repoRoot, "drizzle", file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) sqlite.exec(stmt);
    }
  }
  const runRemote = (sqlText: string, params: unknown[], method: string) => {
    const stmt = sqlite.prepare(sqlText);
    stmt.setReturnArrays(true);
    const bound = params.map((v) => (typeof v === "boolean" ? (v ? 1 : 0) : (v as never)));
    if (method === "run") {
      stmt.run(...bound);
      return { rows: [] as unknown[] };
    }
    if (method === "get") return { rows: (stmt.get(...bound) as unknown[]) ?? [] };
    return { rows: stmt.all(...bound) as unknown[][] };
  };
  const db = drizzle(
    async (sqlText, params, method) => runRemote(sqlText, params, method),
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
  const dispatches: Dispatch[] = [];
  const gatePrompts: string[] = [];
  const ctx: any = {
    db: () => db,
    viewer: { isOwner: true },
    invalidateQueries: () => {},
    inference: {
      complete: async (prompt: string) => {
        gatePrompts.push(prompt);
        if (opts?.gateHold) await opts.gateHold;
        if (opts?.gateError) throw new Error("inference unavailable");
        return opts?.gateJudgment ?? { hasHistoricalAssertion: false, assertions: [] };
      },
    },
    agent: {
      spawnTask: async (prompt: string, spawnOpts: { expectsAction: string }) => {
        dispatches.push({ prompt, expectsAction: spawnOpts.expectsAction });
        if (opts?.failSpawn) throw new Error("LLM_API_KEY 未配置");
        return { ok: true };
      },
    },
    blobs: {
      put: async () => {},
      getUrl: async (key: string) => `/blobs/${key}`,
      delete: async () => {},
    },
    executePrivileged: async () => {
      throw new Error("no privileged in test");
    },
  };
  async function invoke(name: string, args: unknown = {}): Promise<any> {
    const def = (Actions as Record<string, any>)[name];
    const parsed = def.request.parse(args);
    const result = await def.handler(ctx, parsed);
    return def.response.parse(result);
  }
  let turnSeq = 0;
  function insertTurn(at: Date, userText: string, replyText: string): number {
    turnSeq++;
    const info = sqlite
      .prepare(
        "INSERT INTO turns (kind, user_text, created_at, dispatched, segments, replied_at) VALUES ('turn', ?, ?, 1, ?, ?)",
      )
      .run(
        userText,
        at.getTime(),
        JSON.stringify([{ emotion: "neutral", text: replyText }]),
        at.getTime() + 60_000,
      );
    return Number(info.lastInsertRowid);
  }
  function insertDay(offsetDays: number, count: number, label: string): number[] {
    const ids: number[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        insertTurn(
          new Date(utcDay(offsetDays, 9).getTime() + i * 10 * 60_000),
          `${label}第${i + 1}句`,
          `接${label}第${i + 1}句`,
        ),
      );
    }
    return ids;
  }
  function setting(key: string): string | null {
    const row = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }
  function gateChecks(table: "turns" | "openings", id: number): any[] {
    const row = sqlite.prepare(`SELECT gate_checks FROM ${table} WHERE id = ?`).get(id) as
      | { gate_checks: string | null }
      | undefined;
    return row?.gate_checks ? JSON.parse(row.gate_checks) : [];
  }
  return { sqlite, ctx, invoke, dispatches, gatePrompts, gateChecks, insertTurn, insertDay, setting };
}

describe("聊天历史概要与索引", () => {
  test("跨天新开场派一趟提炼，落卡后索引常驻、片段可调取、常驻只剩今天加尾巴", async () => {
    const space = makeSpace();
    const day3 = space.insertDay(-3, 25, "三天前");
    space.insertTurn(utcDay(-3, 20), "紫藤花架下那杯茶", "记住了，紫藤花架");
    const day2 = space.insertDay(-2, 25, "前天");
    const day1 = space.insertDay(-1, 25, "昨天");
    space.insertDay(0, 5, "今天上午");

    const { opening } = await space.invoke("startOpening", openingArgs());
    assert.ok(opening, "应生成新开场");
    const distill = space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes");
    assert.equal(distill.length, 1, "提炼只派一趟");
    assert.match(distill[0].prompt, /待提炼的聊天原文/);
    assert.match(distill[0].prompt, /紫藤花架/);

    // 模拟提炼 agent 落卡：一天一张。
    const saved = await space.invoke("saveChatEpisodes", {
      cards: [
        {
          fromTurnId: day3[0],
          toTurnId: day3[day3.length - 1] + 1,
          title: "紫藤花架那天",
          summary: "那天聊到紫藤花架下的茶。情绪松弛，约好下次还去。",
          keywords: ["紫藤花架"],
          openThreads: ["下次还去紫藤花架"],
        },
        {
          fromTurnId: day2[0],
          toTurnId: day2[day2.length - 1],
          title: "前天的日常",
          summary: "前天聊了日常琐事。没有定下什么。",
          keywords: [],
          openThreads: [],
        },
        {
          fromTurnId: day1[0],
          toTurnId: day1[day1.length - 1],
          title: "昨天的日常",
          summary: "昨天聊了日常琐事。气氛平静。",
          keywords: [],
          openThreads: [],
        },
      ],
      rollups: [],
    });
    assert.equal(saved.savedCards, 3);
    assert.equal(saved.watermark, day1[day1.length - 1]);

    const index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(index && index.includes("紫藤花架那天"), "索引带卡片标题");
    assert.ok((index?.length ?? 0) <= 3100, "索引在预算内");

    const fetched = await space.invoke("fetchBackground", { keywords: ["紫藤花架"] });
    assert.equal(fetched.episodeMatches.length, 1, "keywords 先命中卡片");
    assert.ok(fetched.chatMatches.length >= 1, "原文也命中");
    assert.equal(fetched.chatMatches[0].episodeId, fetched.episodeMatches[0].id);
    const byEpisode = await space.invoke("fetchBackground", {
      episodes: [fetched.episodeMatches[0].id],
    });
    assert.match(byEpisode.episodes[0].summary, /紫藤花架/);
    assert.ok(
      byEpisode.episodes[0].turns.some((t: any) => t.userText.includes("紫藤花架")),
      "片段调取带原文",
    );

    // 常驻：今天 5 轮 + 昨天尾巴补满 10 轮。
    const resident = await residentHistory(space.ctx, { timezone: "UTC" });
    assert.equal(resident.filter((e) => e.kind === "turn").length, 10);

    // 下午提起上午的事：回复提示带今天上午原文与概要索引，不必调取。
    await space.invoke("talk", { text: "上午说的还记得吗", ...openingArgs() });
    const reply = space.dispatches.filter((d) => d.expectsAction === "saveReply").at(-1);
    assert.ok(reply && reply.prompt.includes("今天上午第1句"), "上午原文常驻进回复提示");
    assert.ok(reply.prompt.includes("紫藤花架那天"), "概要索引常驻进回复提示");
    assert.ok(reply.prompt.length < 50_000, "提示长度有界");

    // 同一天再生成新开场（把开场时刻拨回两小时前），日期门挡住第二趟。
    space.sqlite
      .prepare("UPDATE openings SET created_at = ?")
      .run(Date.now() - 2 * 3600_000);
    await space.invoke("startOpening", openingArgs());
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes").length,
      1,
      "一天内多次新开场只派一趟",
    );
  });

  test("不重新生成开场不触发，回复派发不查", async () => {
    const space = makeSpace();
    space.insertDay(-1, 25, "昨天");
    // 她刚开口在等回应：开场轮在最近 5 分钟。
    const at = Date.now() - 5 * 60_000;
    const info = space.sqlite
      .prepare(
        "INSERT INTO openings (created_at, local_hour, local_minute, timezone, dispatched, segments, replied_at) VALUES (?, 10, 0, 'UTC', 1, ?, ?)",
      )
      .run(at, JSON.stringify([{ emotion: "neutral", text: "回来了？" }]), at);
    space.sqlite
      .prepare(
        "INSERT INTO turns (kind, opening_id, user_text, created_at, dispatched, segments, replied_at) VALUES ('opening', ?, '', ?, 1, ?, ?)",
      )
      .run(
        Number(info.lastInsertRowid),
        at,
        JSON.stringify([{ emotion: "neutral", text: "回来了？" }]),
        at,
      );
    const { opening } = await space.invoke("startOpening", openingArgs());
    assert.equal(opening, null, "延续对话不生成新开场");
    assert.equal(space.dispatches.length, 0, "不检查不触发提炼");

    await space.invoke("talk", { text: "在的", ...openingArgs() });
    assert.deepEqual(
      space.dispatches.map((d) => d.expectsAction),
      ["saveReply"],
      "回复派发不查提炼",
    );
    // 跨午夜连续聊：昨天未提炼轮次全部常驻原文，不断档。
    assert.match(space.dispatches[0].prompt, /昨天第1句/);
    assert.match(space.dispatches[0].prompt, /昨天第25句/);
  });

  test("轮次太少的日子合并攒够约 20 轮才成卡", async () => {
    const space = makeSpace();
    space.insertDay(-3, 6, "三天前");
    space.insertDay(-2, 6, "前天");
    const day1 = space.insertDay(-1, 6, "昨天");
    await space.invoke("startOpening", openingArgs());
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes").length,
      0,
      "18 轮攒不够，不派",
    );
    assert.equal(space.setting("episode_last_job_date"), null, "没派就不写日期标记");

    space.insertDay(-1, 4, "昨天补");
    space.sqlite.prepare("UPDATE openings SET created_at = ?").run(Date.now() - 2 * 3600_000);
    await space.invoke("startOpening", openingArgs());
    const distill = space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes");
    assert.equal(distill.length, 1);
    assert.match(distill[0].prompt, /共 22 轮/, "三天合并成一段");
    assert.ok(day1.length === 6);
  });

  test("删轮立即 stale 退出索引，重建后被删内容不出现；范围空删卡", async () => {
    const space = makeSpace();
    const day1 = space.insertDay(-1, 25, "昨天");
    const secretId = space.insertTurn(utcDay(-1, 21), "秘密口令是青梅酒", "青梅酒，记住了");
    await space.invoke("startOpening", openingArgs());
    const saved = await space.invoke("saveChatEpisodes", {
      cards: [
        {
          fromTurnId: day1[0],
          toTurnId: secretId,
          title: "昨天聊了酒",
          summary: "昨天聊到青梅酒。约好一起喝。",
          keywords: ["青梅酒"],
          openThreads: [],
        },
      ],
      rollups: [],
    });
    assert.equal(saved.savedCards, 1);
    let index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(index?.includes("昨天聊了酒"));

    const deleted = await space.invoke("deleteTurn", { turnId: secretId });
    assert.ok(deleted.staleEpisodes >= 1);
    index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(!index?.includes("昨天聊了酒"), "stale 卡退出索引");
    const fetched = await space.invoke("fetchBackground", { keywords: ["青梅酒"] });
    assert.equal(fetched.episodeMatches.length, 0, "概要搜索不再命中");
    assert.equal(fetched.chatMatches.length, 0, "原文搜索不再命中");
    const cardId = (
      space.sqlite.prepare("SELECT id FROM chat_episodes").get() as { id: number }
    ).id;
    const staleFetch = await space.invoke("fetchBackground", { episodes: [cardId] });
    assert.equal(staleFetch.episodes[0].summary, null, "stale 概要不外露");
    assert.ok(
      !staleFetch.episodes[0].turns.some((t: any) => t.userText.includes("青梅酒")),
      "剩余原文不含被删轮次",
    );

    // 下一趟每日提炼重建（把日期标记拨回昨天、开场拨回两小时前）。
    space.sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'episode_last_job_date'")
      .run(new Date(Date.now() - DAY).toISOString().slice(0, 10));
    space.sqlite.prepare("UPDATE openings SET created_at = ?").run(Date.now() - 2 * 3600_000);
    await space.invoke("startOpening", openingArgs());
    const distill = space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes");
    assert.equal(distill.length, 2, "下一趟派重建");
    assert.match(distill[1].prompt, /重建旧卡/);
    assert.ok(!distill[1].prompt.includes("青梅酒"), "重建材料不含被删内容");
    await space.invoke("saveChatEpisodes", {
      cards: [
        {
          fromTurnId: day1[0],
          toTurnId: secretId,
          title: "昨天的日常",
          summary: "昨天聊了日常。气氛平静。",
          keywords: [],
          openThreads: [],
        },
      ],
      rollups: [],
    });
    index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(index?.includes("昨天的日常") && !index.includes("青梅酒"));

    // 范围空删卡：一轮一张的卡，删掉那轮卡就没了。
    const lone = space.insertTurn(utcDay(-5, 10), "孤单的一轮", "嗯");
    await space.invoke("saveChatEpisodes", {
      cards: [
        {
          fromTurnId: lone,
          toTurnId: lone,
          title: "孤单卡",
          summary: "只有一轮。",
          keywords: [],
          openThreads: [],
        },
      ],
      rollups: [],
    });
    await space.invoke("deleteTurn", { turnId: lone });
    const remaining = space.sqlite
      .prepare("SELECT COUNT(*) AS n FROM chat_episodes WHERE title = '孤单卡'")
      .get() as { n: number };
    assert.equal(remaining.n, 0);
  });

  test("清空聊天记录连卡与水位线一起清，只清记忆不动概要层", async () => {
    const space = makeSpace();
    const day1 = space.insertDay(-1, 25, "昨天");
    await space.invoke("startOpening", openingArgs());
    await space.invoke("saveChatEpisodes", {
      cards: [
        {
          fromTurnId: day1[0],
          toTurnId: day1[day1.length - 1],
          title: "昨天的日常",
          summary: "昨天聊了日常。",
          keywords: [],
          openThreads: [],
        },
      ],
      rollups: [],
    });
    await space.invoke("remember", { text: "喜欢茶" });
    await space.invoke("clearHistory", { memories: true });
    let count = space.sqlite.prepare("SELECT COUNT(*) AS n FROM chat_episodes").get() as {
      n: number;
    };
    assert.equal(count.n, 1, "只清记住的事不动概要层");

    const cleared = await space.invoke("clearHistory", {});
    assert.equal(cleared.deleted.episodes, 1);
    count = space.sqlite.prepare("SELECT COUNT(*) AS n FROM chat_episodes").get() as {
      n: number;
    };
    assert.equal(count.n, 0);
    assert.equal(space.setting("episode_watermark_turn_id"), null);
    assert.equal(space.setting("episode_last_job_date"), null);
    assert.equal(await renderEpisodeIndex(space.ctx, "UTC"), null, "清空后索引为空");
  });

  test("滚动合并：旧天卡按月合成月卡，索引收起子卡", async () => {
    const space = makeSpace();
    const insertCard = (started: Date, title: string) => {
      const info = space.sqlite
        .prepare(
          "INSERT INTO chat_episodes (from_turn_id, to_turn_id, started_at, ended_at, title, summary, keywords, open_threads, status, source_hash, level, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 'ready', 'h', 0, NULL, ?, ?)",
        )
        .run(
          90000 + Math.floor(started.getTime() / DAY),
          90000 + Math.floor(started.getTime() / DAY),
          started.getTime(),
          started.getTime() + 3600_000,
          title,
          `${title}的概要。细节在原文里。`,
          Date.now(),
          Date.now(),
        );
      return Number(info.lastInsertRowid);
    };
    const marchA = insertCard(new Date(Date.UTC(2025, 2, 5, 10)), "三月上旬");
    const marchB = insertCard(new Date(Date.UTC(2025, 2, 20, 10)), "三月下旬");
    space.insertDay(-1, 25, "昨天");
    await space.invoke("startOpening", openingArgs());
    const distill = space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes");
    assert.equal(distill.length, 1);
    assert.match(distill[0].prompt, /待滚动合并的概要卡片/);
    assert.match(distill[0].prompt, /2025年3月/);

    const saved = await space.invoke("saveChatEpisodes", {
      cards: [],
      rollups: [
        {
          level: 1,
          childIds: [marchA, marchB],
          title: "三月",
          summary: "三月聊了两次。月初月末各一段。",
          keywords: [],
          openThreads: [],
        },
      ],
    });
    assert.equal(saved.savedRollups, 1);
    const index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(index?.includes("三月：三月聊了两次"), "索引露月卡");
    assert.ok(!index?.includes("三月上旬"), "子卡收进月卡");
    const monthId = (
      space.sqlite.prepare("SELECT id FROM chat_episodes WHERE level = 1").get() as { id: number }
    ).id;
    const fetched = await space.invoke("fetchBackground", { episodes: [monthId] });
    assert.equal(fetched.episodes[0].children.length, 2, "月卡展开到子卡");
  });

  test("1000 轮历史：索引有界，600 轮以前的事搜得到并附片段号", async () => {
    const space = makeSpace();
    let firstCardRange: [number, number] | null = null;
    for (let day = 40; day >= 1; day--) {
      const ids = space.insertDay(-day, 25, `第${41 - day}天`);
      if (day === 40) {
        space.sqlite
          .prepare("UPDATE turns SET user_text = '很久以前的海棠果约定' WHERE id = ?")
          .run(ids[2]);
        firstCardRange = [ids[0], ids[ids.length - 1]];
      }
      space.sqlite
        .prepare(
          "INSERT INTO chat_episodes (from_turn_id, to_turn_id, started_at, ended_at, title, summary, keywords, open_threads, status, source_hash, level, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 'ready', 'h', 0, NULL, ?, ?)",
        )
        .run(
          ids[0],
          ids[ids.length - 1],
          utcDay(-day, 9).getTime(),
          utcDay(-day, 15).getTime(),
          `第${41 - day}天`,
          `第${41 - day}天聊了日常。气氛平静，聊了不少。`,
          Date.now(),
          Date.now(),
        );
    }
    const index = await renderEpisodeIndex(space.ctx, "UTC");
    assert.ok(index && index.length <= 3200, `索引有界（${index?.length} 字）`);
    const fetched = await space.invoke("fetchBackground", { keywords: ["海棠果"] });
    assert.equal(fetched.chatMatches.length, 1, "600 轮以前原文搜得到");
    assert.ok(fetched.chatMatches[0].episodeId !== null, "命中附所属片段号");
    assert.ok(firstCardRange);
  });

  test("常驻超预算省略中间并标明范围，开头与最近保留", async () => {
    const space = makeSpace();
    const filler = "聊".repeat(180);
    for (let i = 0; i < 300; i++) {
      space.insertTurn(
        new Date(utcDay(0, 8).getTime() + i * 60_000),
        `第${i + 1}轮${filler}`,
        `回${i + 1}${filler}`,
      );
    }
    const resident = await residentHistory(space.ctx, { timezone: "UTC" });
    const omitted = resident.find((e) => e.kind === "omitted");
    assert.ok(omitted && omitted.kind === "omitted" && omitted.count > 0, "中间省略标明");
    const turns = resident.filter((e) => e.kind === "turn");
    assert.ok(turns.length < 300);
    const first = turns[0];
    const last = turns[turns.length - 1];
    assert.ok(first?.kind === "turn" && first.row.userText.startsWith("第1轮"));
    assert.ok(last?.kind === "turn" && last.row.userText.startsWith("第300轮"));
  });

  test("提炼任务接下后失败：当天不重派，次日重试", async () => {
    const space = makeSpace();
    space.insertDay(-1, 25, "昨天");
    await space.invoke("startOpening", openingArgs());
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes").length,
      1,
    );
    // 任务没落卡（失败）：同一天再新开场不重派。
    space.sqlite.prepare("UPDATE openings SET created_at = ?").run(Date.now() - 2 * 3600_000);
    await space.invoke("startOpening", openingArgs());
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes").length,
      1,
      "当天不重试",
    );
    // 次日：日期标记与运行标记都成了昨天，再新开场重试一趟。
    space.sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'episode_last_job_date'")
      .run(new Date(Date.now() - DAY).toISOString().slice(0, 10));
    space.sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'episode_job_running_at'")
      .run(String(Date.now() - DAY));
    space.sqlite.prepare("UPDATE openings SET created_at = ?").run(Date.now() - 2 * 3600_000);
    await space.invoke("startOpening", openingArgs());
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes").length,
      2,
      "次日重试",
    );
  });

  test("没配 LLM 时概要层休眠：派发失败清标记可重试，常驻与原文搜索照常", async () => {
    const space = makeSpace({ failSpawn: true });
    space.insertDay(-1, 25, "昨天");
    space.insertTurn(utcDay(-1, 21), "没配模型也要记得的事", "嗯");
    const { opening } = await space.invoke("startOpening", openingArgs());
    assert.ok(opening, "开场照常返回（错误存开场上）");
    assert.equal(space.setting("episode_last_job_date"), null, "派发没接下清日期标记");
    assert.equal(space.setting("episode_job_running_at"), null);
    const fetched = await space.invoke("fetchBackground", { keywords: ["没配模型"] });
    assert.equal(fetched.chatMatches.length, 1, "无概要时原文搜索照常");
    const resident = await residentHistory(space.ctx, { timezone: "UTC" });
    assert.equal(resident.filter((e) => e.kind === "turn").length, 26, "未提炼全部常驻");
  });
});

// ---- 聊天记录往前翻页（SPEC 验收条目）----
// 构造一百余轮历史：getState 只给最近 40 轮，getOlderTurns 按
// id 游标一页页往前翻到最早；翻出来的轮次删起来与最近轮次
// 同待遇，级联走同一 deleteTurn。不碰任何真实对话数据。
describe("聊天记录往前翻页", () => {
  test("往前翻页到最早，删更早的普通轮与开场轮级联照常、概要卡 stale", async () => {
    const space = makeSpace();
    // 最早一轮是开场轮（连 openings 记录），其后 119 轮普通轮，
    // 共 120 轮：最近 40 加往前两页正好翻到最早。
    const openingAt = utcDay(-5, 8);
    const openingInfo = space.sqlite
      .prepare(
        "INSERT INTO openings (created_at, local_hour, local_minute, timezone, dispatched, segments, replied_at) VALUES (?, 8, 0, 'UTC', 1, ?, ?)",
      )
      .run(
        openingAt.getTime(),
        JSON.stringify([{ emotion: "neutral", text: "最早的那句开场" }]),
        openingAt.getTime(),
      );
    const openingRowId = Number(openingInfo.lastInsertRowid);
    const openingTurnInfo = space.sqlite
      .prepare(
        "INSERT INTO turns (kind, opening_id, user_text, created_at, dispatched, segments, replied_at) VALUES ('opening', ?, '', ?, 1, ?, ?)",
      )
      .run(
        openingRowId,
        openingAt.getTime(),
        JSON.stringify([{ emotion: "neutral", text: "最早的那句开场" }]),
        openingAt.getTime(),
      );
    const ids = [
      Number(openingTurnInfo.lastInsertRowid),
      ...space.insertDay(-4, 40, "四天前"),
      ...space.insertDay(-3, 40, "三天前"),
      ...space.insertDay(-2, 39, "前天"),
    ];
    assert.equal(ids.length, 120);

    // 首屏仍是最近 40 轮，只多一个「还有更早」的信号。
    const state = await space.invoke("getState", {});
    assert.equal(state.turns.length, 40);
    assert.equal(state.hasOlderTurns, true);
    assert.equal(state.turns[0].id, ids[80]);
    assert.equal(state.turns.at(-1).id, ids[119]);

    // 往前翻两页到最早：无重无漏，开场轮也在内。
    const page1 = await space.invoke("getOlderTurns", { beforeTurnId: state.turns[0].id });
    assert.equal(page1.turns.length, 40);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.turns[0].id, ids[40]);
    assert.equal(page1.turns.at(-1).id, ids[79]);
    const page2 = await space.invoke("getOlderTurns", { beforeTurnId: page1.turns[0].id });
    assert.equal(page2.turns.length, 40);
    assert.equal(page2.hasMore, false, "翻到最早就没有更早了");
    assert.equal(page2.turns[0].id, ids[0]);
    assert.equal(page2.turns[0].kind, "opening");
    const merged = [...page2.turns, ...page1.turns, ...state.turns].map((t: any) => t.id);
    assert.deepEqual(merged, ids, "三段拼起来正是全部历史");

    // 恢复补页用的大页与小页都认 limit。
    const big = await space.invoke("getOlderTurns", { beforeTurnId: ids[80], limit: 100 });
    assert.equal(big.turns.length, 80);
    assert.equal(big.hasMore, false);
    const small = await space.invoke("getOlderTurns", { beforeTurnId: ids[80], limit: 10 });
    assert.equal(small.turns.length, 10);
    assert.equal(small.hasMore, true);

    // 给更早的一轮普通轮挂上记忆、独有语音与概要卡，删它验级联。
    const victim = ids[10];
    space.sqlite
      .prepare("INSERT INTO memories (text, turn_id, created_at) VALUES (?, ?, ?)")
      .run("源自更早一轮的记忆", victim, Date.now());
    space.sqlite
      .prepare("INSERT INTO voice_cache (text_hash, text, blob_key, created_at) VALUES (?, ?, ?, ?)")
      .run("hash-older", "接四天前第10句", "voice/hash-older.mp3", Date.now());
    const cardInfo = space.sqlite
      .prepare(
        "INSERT INTO chat_episodes (from_turn_id, to_turn_id, started_at, ended_at, title, summary, keywords, open_threads, status, source_hash, level, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, '[]', '[]', 'ready', 'h', 0, NULL, ?, ?)",
      )
      .run(ids[5], ids[20], openingAt.getTime(), openingAt.getTime(), "更早的卡", "更早几天的概要。", Date.now(), Date.now());
    const cardId = Number(cardInfo.lastInsertRowid);

    const deleted = await space.invoke("deleteTurn", { turnId: victim });
    assert.equal(deleted.ok, true);
    assert.ok(deleted.deletedMemories >= 1, "源自这一轮的记忆一并删");
    assert.ok(deleted.deletedVoice >= 1, "独有语音缓存一并删");
    assert.ok(deleted.staleEpisodes >= 1, "覆盖它的概要卡 stale");
    const count = (sql: string, ...params: unknown[]) =>
      (space.sqlite.prepare(sql).get(...(params as never[])) as { n: number }).n;
    assert.equal(count("SELECT COUNT(*) AS n FROM turns WHERE id = ?", victim), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM memories WHERE turn_id = ?", victim), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM voice_cache WHERE text_hash = 'hash-older'"), 0);
    const card = space.sqlite
      .prepare("SELECT status FROM chat_episodes WHERE id = ?")
      .get(cardId) as { status: string };
    assert.equal(card.status, "stale");

    // 删最早的开场轮：开场记录连带删。
    const deletedOpening = await space.invoke("deleteTurn", { turnId: ids[0] });
    assert.equal(deletedOpening.ok, true);
    assert.equal(count("SELECT COUNT(*) AS n FROM turns WHERE id = ?", ids[0]), 0);
    assert.equal(count("SELECT COUNT(*) AS n FROM openings WHERE id = ?", openingRowId), 0);

    // 删后再翻：游标认 id 不认位置，删掉的轮次不复活、其余不重不漏。
    const again = await space.invoke("getOlderTurns", { beforeTurnId: ids[40], limit: 100 });
    assert.deepEqual(
      again.turns.map((t: any) => t.id),
      ids.slice(1, 40).filter((id) => id !== victim),
    );
    assert.equal(again.hasMore, false);
    const beforeEarliest = await space.invoke("getOlderTurns", { beforeTurnId: ids[0] });
    assert.deepEqual(beforeEarliest.turns, []);
    assert.equal(beforeEarliest.hasMore, false);
  });

  test("历史不超过一页时没有翻页入口信号", async () => {
    const space = makeSpace();
    const ids = space.insertDay(-1, 30, "昨天");
    const state = await space.invoke("getState", {});
    assert.equal(state.turns.length, 30);
    assert.equal(state.hasOlderTurns, false);
    const page = await space.invoke("getOlderTurns", { beforeTurnId: ids[0] });
    assert.deepEqual(page.turns, []);
    assert.equal(page.hasMore, false);
  });
});

// ---- 欲望张力查看与编辑（docs/DESIRE-TENSION.md 查看与编辑一节）----
// 构造数据直接调空间动作：手动调整落账本条目、删条目重放
// 回退、删调整之前的轮次定值不飘、清空连条目清、调整不进
// 提示词原文/概要/搜索、翻页时间线标记位置、冷却与每日上限
// 对调整条目的口径。不碰任何真实对话与真实账目。
describe("欲望张力查看与编辑", () => {
  const adjustmentCount = (space: ReturnType<typeof makeSpace>) =>
    (
      space.sqlite.prepare("SELECT COUNT(*) AS n FROM desire_adjustments").get() as {
        n: number;
      }
    ).n;

  test("调值落条目、数值没变不落、阶段与余韵注明、feeling 不被覆盖", async () => {
    const space = makeSpace();
    const turnId = space.insertTurn(new Date(), "在吗", "在呢");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "在呢" }],
      desireShift: 5,
      feeling: "想被你看见",
    });
    const before = await space.invoke("getDesireState", {});
    assert.equal(Math.round(before.desire), 37);
    assert.equal(before.feeling, "想被你看见");
    assert.ok(before.feelingAt);

    // 数值没变不落条目。
    const unchanged = await space.invoke("adjustDesireState", {
      desire: 37,
      restraint: 70,
      afterglow: 0,
    });
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.adjustment, null);
    assert.equal(adjustmentCount(space), 0);

    // 调到目标值落一笔条目，记调前→调后与调整后快照。
    const adjusted = await space.invoke("adjustDesireState", {
      desire: 90,
      restraint: 50,
      threshold: 85,
      afterglow: 80,
    });
    assert.equal(adjusted.changed, true);
    assert.deepEqual(adjusted.adjustment.changes.desire, { from: 37, to: 90 });
    assert.deepEqual(adjusted.adjustment.changes.restraint, { from: 70, to: 50 });
    assert.equal(adjusted.state.desire, 90);
    assert.equal(adjusted.state.stage, "limit", "渴望到忍耐极限是到极限");
    assert.equal(adjusted.state.afterglowHigh, true, "余韵 80 注明正高");
    assert.equal(adjusted.state.feeling, "想被你看见", "调整不覆盖 feeling");
    assert.equal(adjustmentCount(space), 1);
    const row = space.sqlite
      .prepare("SELECT changes, snapshot FROM desire_adjustments")
      .get() as { changes: string; snapshot: string };
    const snapshot = JSON.parse(row.snapshot);
    assert.deepEqual(
      {
        ...snapshot,
        pressure: Math.round(snapshot.pressure),
        defense: Math.round(snapshot.defense),
      },
      {
        desire: 90,
        threshold: 85,
        restraint: 50,
        afterglow: 80,
        pressure: 20,
        defense: 85,
        cooldownUntil: null,
      },
    );

    // 阶段分档：渴望回落到升温区，余韵退到不高。
    const warmed = await space.invoke("adjustDesireState", { desire: 50, afterglow: 10 });
    assert.equal(warmed.state.stage, "warming");
    assert.equal(warmed.state.afterglowHigh, false);
  });

  test("删调整条目重放回退；删调整之前的轮次定值不飘", async () => {
    const space = makeSpace();
    const first = space.insertTurn(new Date(), "第一句", "嗯");
    await space.invoke("saveReply", {
      turnId: first,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "嗯" }],
      desireShift: 15,
    });
    assert.equal(Math.round((await space.invoke("getDesireState", {})).desire), 47);

    const adjusted = await space.invoke("adjustDesireState", { desire: 70, restraint: 50 });
    const second = space.insertTurn(new Date(), "第二句", "听着呢");
    await space.invoke("saveReply", {
      turnId: second,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "听着呢" }],
      desireShift: 5,
    });
    let state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 75);
    assert.equal(Math.round(state.restraint), 50);

    // 删调整之前的轮次：调整仍把数值钉在定值，其后结算照常叠加。
    await space.invoke("deleteTurn", { turnId: first });
    state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 75, "删前轮后定值不飘");
    assert.equal(Math.round(state.restraint), 50);

    // 删调整条目本身：重放回退到没有这次调整的样子。
    const deleted = await space.invoke("deleteDesireAdjustment", {
      id: adjusted.adjustment.id,
    });
    assert.equal(deleted.ok, true);
    state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 37, "期初 32 加剩余结算 +5");
    assert.equal(Math.round(state.restraint), 70);
    assert.equal(adjustmentCount(space), 0);
  });

  test("清空聊天记录连调整条目清、账回初始；只清记住的事不动账本", async () => {
    const space = makeSpace();
    await space.invoke("adjustDesireState", { desire: 70, restraint: 50, afterglow: 30 });
    await space.invoke("remember", { text: "喜欢茶" });

    await space.invoke("clearHistory", { memories: true });
    assert.equal(adjustmentCount(space), 1, "只清记住的事不动账本");
    assert.equal(Math.round((await space.invoke("getDesireState", {})).desire), 70);

    const cleared = await space.invoke("clearHistory", {});
    assert.equal(cleared.deleted.adjustments, 1);
    assert.equal(adjustmentCount(space), 0);
    const state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 32);
    assert.equal(Math.round(state.restraint), 70);
    assert.equal(Math.round(state.afterglow), 0);
    assert.ok(state.threshold >= 85 && state.threshold <= 100);
  });

  test("调整不进提示词原文、概要提炼与关键词搜索，她只感受到状态变了", async () => {
    const space = makeSpace();
    space.insertDay(-1, 25, "昨天");
    await space.invoke("adjustDesireState", { desire: 70, restraint: 50 });

    // 回复提示带状态数值，但不带调整条目的任何文字。
    await space.invoke("talk", { text: "今天怎么样", ...openingArgs() });
    const reply = space.dispatches.filter((d) => d.expectsAction === "saveReply").at(-1);
    assert.ok(reply && reply.prompt.includes("渴望程度 70"), "状态数值进提示词");
    assert.ok(!reply.prompt.includes("手动调整"), "调整条目不进提示词原文");

    // 关键词搜索搜不到调整条目。
    const fetched = await space.invoke("fetchBackground", { keywords: ["手动调整"] });
    assert.equal(fetched.chatMatches.length, 0);
    assert.equal(fetched.episodeMatches.length, 0);
    assert.ok(fetched.notFound.includes("手动调整"));

    // 概要提炼材料里也没有调整条目（跨天新开场派一趟）。
    space.sqlite
      .prepare("UPDATE turns SET created_at = ? WHERE user_text = '今天怎么样'")
      .run(utcDay(-1, 22).getTime());
    await space.invoke("startOpening", openingArgs());
    const distill = space.dispatches.filter((d) => d.expectsAction === "saveChatEpisodes");
    assert.equal(distill.length, 1);
    assert.ok(!distill[0].prompt.includes("手动调整"), "调整条目不进概要提炼");
  });

  test("翻页时间线标记位置：标记随所在页出现，翻到最早带出最早轮次之前的标记", async () => {
    const space = makeSpace();
    const ids = [
      ...space.insertDay(-3, 40, "三天前"),
      ...space.insertDay(-2, 40, "前天"),
      ...space.insertDay(-1, 10, "昨天"),
    ];
    const insertMarker = (at: Date, to: number) => {
      const info = space.sqlite
        .prepare(
          "INSERT INTO desire_adjustments (created_at, changes, snapshot) VALUES (?, ?, ?)",
        )
        .run(
          at.getTime(),
          JSON.stringify({ desire: { from: 32, to } }),
          JSON.stringify({
            desire: to,
            threshold: 90,
            restraint: 70,
            afterglow: 0,
            cooldownUntil: null,
          }),
        );
      return Number(info.lastInsertRowid);
    };
    const beforeEarliest = insertMarker(utcDay(-4, 10), 41);
    const middle = insertMarker(utcDay(-3, 12), 42);
    const recent = insertMarker(utcDay(-1, 12), 43);

    const state = await space.invoke("getState", {});
    assert.equal(state.turns.length, 40);
    assert.deepEqual(
      state.adjustments.map((a: any) => a.id),
      [recent],
      "最近窗口只带窗口内的标记",
    );
    assert.equal(state.hasOlderTurns, true);

    const page1 = await space.invoke("getOlderTurns", { beforeTurnId: state.turns[0].id });
    assert.equal(page1.hasMore, true);
    assert.deepEqual(
      page1.adjustments.map((a: any) => a.id),
      [middle],
      "中间页带该页窗口内的标记",
    );

    const page2 = await space.invoke("getOlderTurns", { beforeTurnId: page1.turns[0].id });
    assert.equal(page2.hasMore, false);
    assert.equal(page2.turns[0].id, ids[0]);
    assert.deepEqual(
      page2.adjustments.map((a: any) => a.id),
      [beforeEarliest],
      "翻到最早带出最早轮次之前的标记",
    );
  });

  test("冷却与每日上限：调整是主人定值不受钳制、不占额度，冷却随快照走", async () => {
    // 每日上限：结算积累满 25 后调整仍能定到 90，且不占负向额度。
    const space = makeSpace();
    const settle = async (shift: number) => {
      const turnId = space.insertTurn(new Date(), `说一句${shift}`, "嗯");
      await space.invoke("saveReply", {
        turnId,
        seq: 1,
        moreComing: false,
        segments: [{ emotion: "neutral", text: "嗯" }],
        desireShift: shift,
      });
    };
    await settle(15);
    await settle(15);
    assert.equal(
      Math.round((await space.invoke("getDesireState", {})).desire),
      57,
      "每日积累上限 25",
    );
    await space.invoke("adjustDesireState", { desire: 90 });
    assert.equal(
      Math.round((await space.invoke("getDesireState", {})).desire),
      90,
      "调整不受单轮与每日上限钳制",
    );
    await settle(-15);
    assert.equal(
      Math.round((await space.invoke("getDesireState", {})).desire),
      75,
      "调整不占每日负向额度",
    );
    await settle(15);
    assert.equal(
      Math.round((await space.invoke("getDesireState", {})).desire),
      75,
      "调整不退还每日正向额度",
    );

    // 冷却期：彻底满足后调整定值生效、冷却不解除，后续结算照常不积累；
    // 删调整条目重放，冷却期状态随快照回退。
    const cooled = makeSpace();
    const releaseTurn = cooled.insertTurn(new Date(), "满足了", "嗯");
    await cooled.invoke("saveReply", {
      turnId: releaseTurn,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "嗯" }],
      released: true,
    });
    let state = await cooled.invoke("getDesireState", {});
    assert.ok(state.cooldownUntil, "released 后进冷却期");
    const adjusted = await cooled.invoke("adjustDesireState", { desire: 70 });
    assert.equal(adjusted.state.desire, 70, "冷却期内调整定值生效");
    assert.ok(adjusted.state.cooldownUntil, "调整不解除冷却");
    const nextTurn = cooled.insertTurn(new Date(), "再来", "嗯");
    await cooled.invoke("saveReply", {
      turnId: nextTurn,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "嗯" }],
      desireShift: 15,
    });
    state = await cooled.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 70, "冷却期内结算不积累");
    await cooled.invoke("deleteDesireAdjustment", { id: adjusted.adjustment.id });
    state = await cooled.invoke("getDesireState", {});
    assert.ok(state.desire >= 10 && state.desire <= 25, "删条目回退到满足后残值");
    assert.ok(state.cooldownUntil, "冷却期状态随快照回退保留");
  });
});

// ---- 六属性压力与防御（docs/DESIRE-TENSION.md 六属性体系）----
// 构造数据直接调空间动作：初始值、单轮与每日钳制、released
// 落压、信任语境不掉防御、手动调整压力/防御、旧账迁移、
// 压力衰减与防御修复。不碰任何真实对话与真实账目。
describe("六属性压力与防御", () => {
  const settle = async (space: ReturnType<typeof makeSpace>, fields: Record<string, unknown>) => {
    const turnId = space.insertTurn(new Date(), "说一句", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "嗯" }],
      ...fields,
    });
    return space.invoke("getDesireState", {});
  };

  test("初始压力 20、防御 85；单轮与每日钳制：压力 ±15/日 25，防御 ±5/日 10", async () => {
    const space = makeSpace();
    let state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.pressure), 20, "压力初始值");
    assert.equal(Math.round(state.defense), 85, "防御完整度初始值");

    state = await settle(space, { pressureShift: 100, defenseShift: -100 });
    assert.equal(Math.round(state.pressure), 35, "pressureShift 单轮钳制 +15");
    assert.equal(Math.round(state.defense), 80, "defenseShift 单轮钳制 −5");

    state = await settle(space, { pressureShift: 15, defenseShift: -5 });
    assert.equal(Math.round(state.pressure), 45, "压力每日正向积累上限 25");
    assert.equal(Math.round(state.defense), 75, "防御每日磨损合计上限 10");

    state = await settle(space, { pressureShift: 15, defenseShift: -5 });
    assert.equal(Math.round(state.pressure), 45, "压力当日额度用尽不再涨");
    assert.equal(Math.round(state.defense), 75, "防御当日额度用尽不再掉");
  });

  test("released 落压 20 且不占压力负向额度；手动调整压力/防御删条目回退", async () => {
    const space = makeSpace();
    const adjusted = await space.invoke("adjustDesireState", { pressure: 60, defense: 44 });
    assert.deepEqual(adjusted.adjustment.changes.pressure, { from: 20, to: 60 });
    assert.deepEqual(adjusted.adjustment.changes.defense, { from: 85, to: 44 });
    assert.equal(Math.round(adjusted.state.pressure), 60);
    assert.equal(Math.round(adjusted.state.defense), 44);

    let state = await settle(space, { released: true });
    assert.equal(Math.round(state.pressure), 40, "彻底满足同时卸掉一截负荷，压力落 20");
    assert.equal(Math.round(state.defense), 44, "released 不动防御完整度");

    state = await settle(space, { pressureShift: -15 });
    assert.equal(Math.round(state.pressure), 25, "落压不占压力每日负向额度");

    const other = makeSpace();
    const marker = await other.invoke("adjustDesireState", { pressure: 66, defense: 44 });
    await other.invoke("deleteDesireAdjustment", { id: marker.adjustment.id });
    state = await other.invoke("getDesireState", {});
    assert.equal(Math.round(state.pressure), 20, "删调整条目压力回退初始");
    assert.equal(Math.round(state.defense), 85, "删调整条目防御回退初始");
  });

  test("信任语境不掉防御：提示词写明边界，结算落点是调节与压力、防御不降", async () => {
    const space = makeSpace();
    await space.invoke("talk", { text: "今天怎么样", ...openingArgs() });
    const reply = space.dispatches.filter((d) => d.expectsAction === "saveReply").at(-1);
    assert.ok(reply && reply.prompt.includes("压力 20（从容），防御完整度 85（完好）"), "六属性带阶段词进状态段");
    assert.ok(reply.prompt.includes("报数 量级（单次事件 / 一天总量 / 端点与极端含义）"), "量级表进状态段");
    assert.ok(reply.prompt.includes("必须现在、不计代价也要立刻行动"), "渴望端点判准在表里");
    assert.ok(
      reply.prompt.includes("防御完整度下降是损伤，不是亲近"),
      "状态段写明信任下放下戒备不降防御",
    );
    assert.ok(
      reply.prompt.includes("信任下主动放下戒备不报 defenseShift 负数"),
      "任务段写明信任时刻的报数口径",
    );

    // 按提示词口径报数的一轮：调节松、压力降、防御因被接住微升。
    const state = await settle(space, {
      restraintShift: -10,
      pressureShift: -8,
      defenseShift: 2,
      feeling: "在他面前不用绷着，是信任",
    });
    assert.equal(Math.round(state.restraint), 60, "信任下松下来的是自我调节");
    assert.equal(Math.round(state.pressure), 12, "信任下压力下降");
    assert.equal(Math.round(state.defense), 87, "防御完整度不降，被接住微升");
  });

  test("feeling 写让数值动起来的感受；方向箭头取最近五笔净变化、手动调整不计", async () => {
    const space = makeSpace();
    await space.invoke("talk", { text: "今天怎么样", ...openingArgs() });
    const reply = space.dispatches.filter((d) => d.expectsAction === "saveReply").at(-1);
    assert.ok(reply, "有正式回复派发");
    assert.ok(
      reply.prompt.includes("写这一轮让数值动起来的那个感受，像写给自己看的，不用机制的词"),
      "状态段与任务段的 feeling 口径是感受注脚、不用机制词",
    );
    assert.ok(
      !reply.prompt.includes("写明此刻浮上来的是哪一种渴望"),
      "不再让她分类汇报是哪一种渴望",
    );
    assert.ok(reply.prompt.includes("不用绷着的安心"), "信任感受换成人话说法");
    assert.ok(reply.prompt.includes("安心把戒备放下"), "任务段信任口径同为人话");

    // 还没有流水：六个方向都基本没动，面板不显示箭头。
    let state = await space.invoke("getDesireState", {});
    assert.deepEqual(state.trend, {
      desire: 0,
      restraint: 0,
      threshold: 0,
      afterglow: 0,
      pressure: 0,
      defense: 0,
    });

    state = await settle(space, { desireShift: 5, restraintShift: -3, pressureShift: 4 });
    assert.equal(state.trend.desire, 1, "渴望最近在涨 →");
    assert.equal(state.trend.restraint, -1, "调节最近在落 ←");
    assert.equal(state.trend.pressure, 1, "压力最近在涨 →");
    assert.equal(state.trend.defense, 0, "防御没动不显示");
    assert.equal(state.trend.threshold, 0, "忍耐极限没重掷不显示");
    assert.equal(state.trend.afterglow, 0, "余韵没动不显示");

    // 手动调整是大跳变也不计：箭头说的是她在相处里的走向，
    // 不是主人的手；调整后的快照只作下一笔流水的起点。
    const adjusted = await space.invoke("adjustDesireState", { desire: 10 });
    assert.equal(adjusted.state.trend.desire, 1, "手动调低渴望不翻方向箭头");

    // 再结算五笔小幅回落：窗口滑过第一笔，净变化翻成落；
    // 第一笔的调节变化也滑出窗口，回到基本没动。
    for (let i = 0; i < 5; i++) state = await settle(space, { desireShift: -2 });
    assert.equal(state.trend.desire, -1, "最近五笔净回落，方向翻 ←（调整跳变没漏进来）");
    assert.equal(state.trend.restraint, 0, "旧变化滑出五笔窗口后不显示");

    // 基本没动的死区与慢变量：净变化不足 0.5 不显示，
    // 防御 +1 这种慢变量的小动要显示。
    const small = makeSpace();
    state = await settle(small, { desireShift: 0.4, defenseShift: 1 });
    assert.equal(state.trend.desire, 0, "净变化不足 0.5 算基本没动");
    assert.equal(state.trend.defense, 1, "防御慢变量动了 1 也显示 →");

    // 余韵在满足后升起，方向照实显示。
    const released = makeSpace();
    state = await settle(released, { released: true });
    assert.equal(state.trend.afterglow, 1, "released 后余韵升起 →");
    assert.equal(state.trend.desire, -1, "released 后渴望落到残值 ←");
  });

  test("四属性旧账迁移：压力/防御按初始起账，旧状态与感受不丢；压力衰减与防御修复", async () => {
    const space = makeSpace();
    space.sqlite
      .prepare("INSERT INTO settings (key, value) VALUES ('desire_state', ?)")
      .run(
        JSON.stringify({
          desire: 44,
          threshold: 90,
          restraint: 66,
          afterglow: 10,
          feeling: "旧感受",
          feelingAt: Date.now(),
          lastSettledAt: Date.now(),
        }),
      );
    const state = await space.invoke("getDesireState", {});
    assert.equal(Math.round(state.desire), 44, "旧账渴望不丢");
    assert.equal(Math.round(state.pressure), 20, "压力按初始值起账");
    assert.equal(Math.round(state.defense), 85, "防御按初始值起账");
    assert.equal(state.feeling, "旧感受", "旧感受不丢");
    const stored = space.sqlite
      .prepare("SELECT value FROM settings WHERE key = 'desire_state'")
      .get() as { value: string };
    assert.equal(JSON.parse(stored.value).pressure, 20, "迁移后六属性形态写回固定锚点");

    // 闲置 48 小时：压力衰减到下限 10，低压时段防御修复 +4。
    const idle = makeSpace();
    await idle.invoke("adjustDesireState", { pressure: 30, defense: 80 });
    const row = idle.sqlite
      .prepare("SELECT value FROM settings WHERE key = 'desire_state'")
      .get() as { value: string };
    const saved = JSON.parse(row.value);
    saved.lastSettledAt -= 48 * 3_600_000;
    saved.loadSettledAt -= 48 * 3_600_000;
    idle.sqlite
      .prepare("UPDATE settings SET value = ? WHERE key = 'desire_state'")
      .run(JSON.stringify(saved));
    const decayed = await idle.invoke("getDesireState", {});
    assert.equal(Math.round(decayed.pressure), 10, "压力闲置衰减下限 10");
    assert.equal(Math.round(decayed.defense), 84, "压力低于 40 时防御每 24 小时修复 +2");
  });
});

// ---- 决策门（docs/DUAL-SYSTEM-CHAT.md 验收）----
// 快段没自判调取就落下时，同一个 LLM 独立判断是否含历史断言，
// 含则唤起现有慢系统调取+补条通路。判定用 mock inference，核验
// 任务用假 agent 派发记录，补条/收尾直接调动作模拟核验 agent。
describe("决策门", () => {
  test("快段含历史断言且未自判调取：触发核验，对不上补条明说改口，补条不过门", async () => {
    const space = makeSpace({
      gateJudgment: {
        hasHistoricalAssertion: true,
        assertions: ["上周三定的是蓝色方案"],
      },
    });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的就是蓝色方案，我记得很清楚。" }],
    });
    assert.equal(saved.moreComing, true, "核验在后台跑，行级标志暂留");
    const pending = (await space.invoke("getTurn", { turnId })).turn;
    assert.equal(pending.gatePending, true, "决策门后台在途，界面不显示思考");
    assert.equal(pending.bubbles[0].moreComing, false, "快段本身已说完，本轮界面完成");
    assert.equal(space.gatePrompts.length, 1, "决策门判了一次");
    assert.match(space.gatePrompts[0], /上周三定的就是蓝色方案/, "判的是已出口的快段");
    assert.match(space.gatePrompts[0], /只有明确的事实断言才判含断言/, "保守档：明确硬事实才触发");
    const verify = space.dispatches.filter((d) => d.expectsAction === "finishGateCheck");
    assert.equal(verify.length, 1, "唤起慢系统核验");
    assert.match(verify[0].prompt, /上周三定的是蓝色方案/, "核验提示带断言要点");
    assert.match(verify[0].prompt, /fetchBackground/, "走现有调取通路");
    let checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].trigger, "gate");
    assert.equal(checks[0].outcome, "pending");
    assert.equal(checks[0].strictness, "conservative", "判定记录带部署档位");

    // 核验 agent 调取后发现对不上：补条走同一 saveReply 通路。
    await space.invoke("saveReply", {
      turnId,
      seq: 2,
      moreComing: false,
      gateSupplement: true,
      gateOutcome: "corrected",
      segments: [{ emotion: "troubled", text: "等等，我刚核了原文——定的是青色方案，刚才那句我说错了。" }],
    });
    await space.invoke("finishGateCheck", { turnId, seq: 1, outcome: "supplemented" });
    const { turn } = await space.invoke("getTurn", { turnId });
    assert.equal(turn.moreComing, false);
    assert.equal(turn.gatePending, false, "补条追加后后台线结束");
    assert.equal(turn.bubbles.length, 2);
    assert.equal(turn.bubbles[1].seq, 2, "补条作为新气泡自然追加");
    assert.equal(turn.bubbles[1].gate, true, "补条带 gate 标记");
    assert.match(turn.bubbles[1].segments[0].text, /我说错了/, "补条明说改口");
    checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].outcome, "supplemented");
    assert.equal(checks[0].supplementKind, "corrected");
    assert.equal(space.gatePrompts.length, 1, "补条本身不过决策门，无递归");
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "finishGateCheck").length,
      1,
      "补条不再唤起核验",
    );
  });

  test("纯闲聊不触发：判无断言，不唤起核验，不留等待", async () => {
    const space = makeSpace();
    const turnId = space.insertTurn(new Date(), "今天好累", "嗯");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "shy", text: "累就早点歇着，别硬撑。" }],
    });
    assert.equal(saved.moreComing, false);
    assert.equal(space.dispatches.length, 0);
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].trigger, "none");
    assert.equal(checks[0].outcome, "none");
  });

  test("推断调侃不算历史断言：纯推断不触发，判定提示明说不列", async () => {
    const space = makeSpace();
    const turnId = space.insertTurn(new Date(), "你生日是哪天来着", "嗯");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [
        { emotion: "angry", text: "哼，你是不是想我了？怕明年又忘我生日是不是。" },
      ],
    });
    assert.equal(saved.moreComing, false, "纯推断调侃不留等待");
    assert.equal(space.dispatches.length, 0, "不唤起核验");
    assert.match(space.gatePrompts[0], /推断与调侃/, "判定提示把推断排除在断言外");
    assert.match(space.gatePrompts[0], /又忘/, "判定提示点名「又忘」式推断");
    assert.match(space.gatePrompts[0], /只列事实断言/, "要点只列事实，推断不列");
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].trigger, "none");
    assert.deepEqual(checks[0].assertions, []);
  });

  test("事实与推断同句：只核日期，核对无误静默，不补「你没忘」", async () => {
    const space = makeSpace({
      gateJudgment: {
        hasHistoricalAssertion: true,
        assertions: ["她的生日是12月22日"],
      },
    });
    const turnId = space.insertTurn(new Date(), "你生日是哪天来着", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [
        {
          emotion: "angry",
          text: "12月22日。才过去八天你现在才问，是想补记在心里，还是怕明年又忘？",
        },
      ],
    });
    const verify = space.dispatches.filter((d) => d.expectsAction === "finishGateCheck");
    assert.equal(verify.length, 1, "日期是事实断言，照常触发核验");
    assert.match(verify[0].prompt, /她的生日是12月22日/, "核验要点只有日期");
    assert.doesNotMatch(verify[0].prompt, /- .*又忘/, "推断不进核验要点");
    assert.match(verify[0].prompt, /不补「你没忘」/, "核验提示明说不替对方下结论");
    assert.match(verify[0].prompt, /静默收尾/, "核对无误静默，不发「没记反」补条");
    const checks = space.gateChecks("turns", turnId);
    assert.deepEqual(checks[0].assertions, ["她的生日是12月22日"], "记录里只有事实断言");

    await space.invoke("finishGateCheck", { turnId, seq: 1, outcome: "confirmed" });
    const { turn } = await space.invoke("getTurn", { turnId });
    assert.equal(turn.bubbles.length, 1, "核对无误无补条");
    assert.equal(turn.moreComing, false);
  });

  test("含糊怀旧不触发：保守档避免过度触发，拿不准倾向不触发", async () => {
    const space = makeSpace();
    const turnId = space.insertTurn(new Date(), "最近怎么样", "嗯");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [
        { emotion: "neutral", text: "还是老样子，上次那个……算了，不提了。你呢？" },
      ],
    });
    assert.equal(saved.moreComing, false, "含糊怀旧不留等待");
    assert.equal(space.dispatches.length, 0, "不唤起核验");
    assert.match(space.gatePrompts[0], /泛泛怀旧/, "判定提示排除泛泛怀旧");
    assert.match(space.gatePrompts[0], /避免过度触发/, "保守档明说避免过度触发");
    assert.match(space.gatePrompts[0], /倾向不触发/, "拿不准倾向不触发");
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].trigger, "none");
    assert.equal(checks[0].strictness, "conservative");
  });

  test("触发标准部署可配：三档口径不同，补充标准进提示，推断哪档都不算", () => {
    const base = { name: "她", userText: "", fastText: "上次那个事，你又忘了吧。" };
    const conservative = gateJudgmentPrompt({
      ...base,
      gate: { strictness: "conservative" },
    });
    assert.match(conservative, /只有明确的事实断言才判含断言/);
    assert.match(conservative, /倾向不触发/);
    const standard = gateJudgmentPrompt({ ...base, gate: { strictness: "standard" } });
    assert.match(standard, /含蓄但带出具体旧事内容的算/);
    assert.doesNotMatch(standard, /倾向不触发/);
    const strict = gateJudgmentPrompt({ ...base, gate: { strictness: "strict" } });
    assert.match(strict, /含蓄的也算/);
    assert.match(strict, /按含断言判/);
    for (const prompt of [conservative, standard, strict]) {
      assert.match(prompt, /推断与调侃/, "推断调侃哪一档都不算断言");
      assert.match(prompt, /又忘/);
    }
    const custom = gateJudgmentPrompt({
      ...base,
      gate: { strictness: "standard", standard: "世界设定里的时间线说法都要核。" },
    });
    assert.match(custom, /本场景的补充标准（部署方定）：世界设定里的时间线说法都要核。/);
    // 不传 gate 时取角色包配置（示例包保守档），与显式保守档一致。
    assert.equal(gateJudgmentPrompt(base), conservative);
  });

  test("已自判调取不重复：先 moreComing 再补条，决策门不判", async () => {
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["不该判到"] },
    });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: true,
      segments: [{ emotion: "thinking", text: "方案啊，我想想。" }],
    });
    const waiting = (await space.invoke("getTurn", { turnId })).turn;
    assert.equal(waiting.moreComing, true, "自判补条在途，等待照旧");
    assert.equal(waiting.gatePending, false, "自判等待不是决策门后台线，思考态不变");
    assert.equal(waiting.bubbles[0].moreComing, true, "她明确说还有下文");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 2,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的蓝色方案。" }],
    });
    assert.equal(saved.moreComing, false);
    assert.equal(space.gatePrompts.length, 0, "自判已唤起，决策门不重复判");
    assert.equal(space.dispatches.length, 0);
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks.length, 1);
    assert.equal(checks[0].trigger, "self");
    assert.equal(checks[0].outcome, "selfVerified");
  });

  test("决策门失败静默降级：判定抛错照常回复，不阻塞不报错", async () => {
    const space = makeSpace({ gateError: true });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    const saved = await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的蓝色方案。" }],
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.moreComing, false, "不留等待，退回自判版");
    assert.equal(space.dispatches.length, 0);
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].trigger, "error");
    assert.equal(checks[0].outcome, "failed");
  });

  test("核验对得上无事：不发废话补条，收尾清等待", async () => {
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["上周三定的是蓝色方案"] },
    });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的就是蓝色方案。" }],
    });
    const finished = await space.invoke("finishGateCheck", {
      turnId,
      seq: 1,
      outcome: "confirmed",
    });
    assert.equal(finished.ok, true);
    const { turn } = await space.invoke("getTurn", { turnId });
    assert.equal(turn.bubbles.length, 1, "没有废话补条");
    assert.equal(turn.moreComing, false);
    assert.equal(space.gateChecks("turns", turnId)[0].outcome, "confirmed");
  });

  test("短应答不过门，开场含历史断言过门", async () => {
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["昨天约好今晚聊方案"] },
    });
    const turnId = space.insertTurn(utcDay(-1, 20), "我今天去", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "嗯，你说，我在听。<我在听>" }],
    });
    assert.equal(space.gatePrompts.length, 0, "短应答不判");

    const openingId = Number(
      space.sqlite
        .prepare(
          "INSERT INTO openings (created_at, local_hour, local_minute, timezone, dispatched) VALUES (?, 20, 0, 'UTC', 1)",
        )
        .run(Date.now()).lastInsertRowid,
    );
    const saved = await space.invoke("saveOpening", {
      openingId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "回来了。昨天约好今晚聊方案的，别想赖。" }],
    });
    assert.equal(saved.moreComing, true, "开场核验在后台跑");
    const pendingOpening = (await space.invoke("getOpening", { openingId })).opening;
    assert.equal(pendingOpening.gatePending, true, "开场决策门不占思考态");
    assert.equal(pendingOpening.bubbles[0].moreComing, false, "开场快段已说完");
    assert.equal(space.gatePrompts.length, 1);
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "finishGateCheck").length,
      1,
    );
    await space.invoke("finishGateCheck", {
      openingId,
      seq: 1,
      outcome: "confirmed",
    });
    const { opening: after } = await space.invoke("getOpening", { openingId });
    assert.equal(after.moreComing, false);
    assert.equal(after.gatePending, false);
    assert.equal(space.gateChecks("openings", openingId)[0].outcome, "confirmed");
  });

  test("核验完成前发新一轮：过期作废，迟到补条丢弃不串轮，记录留痕", async () => {
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["上周三定的是蓝色方案"] },
    });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    await space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的就是蓝色方案。" }],
    });
    assert.equal((await space.invoke("getTurn", { turnId })).turn.gatePending, true);

    // 输入不锁：用户立刻接着说，新一轮照常派发。
    const next = await space.invoke("talk", { text: "先不说方案，晚上吃什么" });
    assert.ok(next.turn.id > turnId, "新一轮已记下");
    const expiredTurn = (await space.invoke("getTurn", { turnId })).turn;
    assert.equal(expiredTurn.gatePending, false, "作废后不再后台等待");
    assert.equal(expiredTurn.moreComing, false);
    let checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].outcome, "expired", "过期作废记进 gate_checks");
    assert.deepEqual(checks[0].assertions, ["上周三定的是蓝色方案"], "未订正的断言留痕");

    // 核验迟到补条：丢弃，不串到新一轮后面。
    await space.invoke("saveReply", {
      turnId,
      seq: 2,
      moreComing: false,
      gateSupplement: true,
      gateOutcome: "corrected",
      segments: [{ emotion: "troubled", text: "等等，定的是青色方案。" }],
    });
    await space.invoke("finishGateCheck", { turnId, seq: 1, outcome: "supplemented" });
    const after = (await space.invoke("getTurn", { turnId })).turn;
    assert.equal(after.bubbles.length, 1, "过期补条不落库、不追加");
    checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].outcome, "expired", "迟到收尾不复活作废记录");
  });

  test("判定还在飞时发新一轮：判定回来记 expired，不唤起核验", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["上周三定的是蓝色方案"] },
      gateHold: hold,
    });
    const turnId = space.insertTurn(new Date(), "方案定了吗", "嗯");
    const saving = space.invoke("saveReply", {
      turnId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "上周三定的就是蓝色方案。" }],
    });
    // 等判定调用真的在飞（快段已落、判定未回）。
    for (let i = 0; i < 100 && space.gatePrompts.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(space.gatePrompts.length, 1, "判定在飞");
    assert.equal((await space.invoke("getTurn", { turnId })).turn.gatePending, true);

    await space.invoke("talk", { text: "换个话题" });
    release();
    const saved = await saving;
    assert.equal(saved.moreComing, false, "作废后不留后台等待");
    assert.equal(
      space.dispatches.filter((d) => d.expectsAction === "finishGateCheck").length,
      0,
      "判定回来不唤起核验",
    );
    const checks = space.gateChecks("turns", turnId);
    assert.equal(checks[0].outcome, "expired");
    assert.deepEqual(checks[0].assertions, ["上周三定的是蓝色方案"], "断言要点补进留痕");
  });

  test("开场核验未完用户开口：过期补条丢弃，镜像轮不串", async () => {
    const space = makeSpace({
      gateJudgment: { hasHistoricalAssertion: true, assertions: ["昨天约好今晚聊方案"] },
    });
    const openingId = Number(
      space.sqlite
        .prepare(
          "INSERT INTO openings (created_at, local_hour, local_minute, timezone, dispatched) VALUES (?, 20, 0, 'UTC', 1)",
        )
        .run(Date.now()).lastInsertRowid,
    );
    await space.invoke("saveOpening", {
      openingId,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "回来了。昨天约好今晚聊方案的，别想赖。" }],
    });
    assert.equal((await space.invoke("getOpening", { openingId })).opening.gatePending, true);

    await space.invoke("talk", { text: "方案明天再说，先聊别的" });
    assert.equal(space.gateChecks("openings", openingId)[0].outcome, "expired");

    await space.invoke("saveOpening", {
      openingId,
      seq: 2,
      moreComing: false,
      gateSupplement: true,
      gateOutcome: "corrected",
      segments: [{ emotion: "troubled", text: "等等，约的是明晚。" }],
    });
    const { opening } = await space.invoke("getOpening", { openingId });
    assert.equal(opening.bubbles.length, 1, "过期开场补条丢弃");
    assert.equal(opening.gatePending, false);
    const state = await space.invoke("getState", {});
    const mirror = state.turns.find((t: any) => t.openingId === openingId);
    assert.equal(mirror.bubbles.length, 1, "镜像轮不串补条");
    assert.equal(mirror.gatePending, false);
  });
});

// ---- 主动聊（docs/PROACTIVE-CHAT.md 验收）----
// 构造数据 + 假 agent 派发：便宜闸门零唤起、过线派发、留话与开场并行排队
// 且刷新不重复生成、模拟几小时不在场调用与条数不超上限。时区选
// 一个此刻约 14 点的 Etc/GMT 偏移，避开夜里静默，不碰真实数据。
import {
  decideHeartbeat,
  emptyProactiveState,
  NOTES_PER_DAY,
  WAKES_PER_DAY,
} from "../server/src/proactive";

function afternoonTimezone(): string {
  const utcHour = new Date().getUTCHours();
  const offset = 14 - utcHour; // 本地 = UTC + offset
  // Etc/GMT 符号反着：Etc/GMT-8 表示 UTC+8。
  return offset === 0 ? "UTC" : `Etc/GMT${offset > 0 ? "-" : "+"}${Math.abs(offset)}`;
}

function seedProactive(
  space: ReturnType<typeof makeSpace>,
  opts: {
    desire: number;
    restraint: number;
    /** 距上次真聊天（他发话的轮次）多少分钟——在场判定认它。 */
    absentMinutes: number;
    /** 距上次进门多少分钟；缺省同上次聊天。进门不算聊天。 */
    seenMinutesAgo?: number;
  },
) {
  const now = Date.now();
  const tz = afternoonTimezone();
  const set = (key: string, value: unknown) =>
    space.sqlite
      .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(key, JSON.stringify(value));
  set("desire_state", {
    desire: opts.desire, threshold: 95, restraint: opts.restraint, afterglow: 0,
    pressure: 20, defense: 85, cooldownUntil: null, feeling: "", feelingAt: null,
    lastSettledAt: now, lastSettledTurnId: null, lastSettledKey: null,
    dayKey: null, dayAccumulated: 0, dayRelieved: 0, dayPressureUp: 0,
    dayPressureDown: 0, dayDefenseUp: 0, dayDefenseDown: 0,
    loadSettledAt: now, timezone: tz,
  });
  set("proactive_state", {
    ...emptyProactiveState(),
    lastSeenAt: now - (opts.seenMinutesAgo ?? opts.absentMinutes) * 60_000,
    timezone: tz,
  });
  // 上次真聊天：他发话的一轮，absentMinutes 之前。
  space.insertTurn(
    new Date(now - opts.absentMinutes * 60_000),
    "我先去忙了",
    "嗯，去吧。",
  );
}

describe("主动聊心跳", () => {
  test("便宜闸门命中零唤起：在场、离比较线还远", async () => {
    const present = makeSpace();
    seedProactive(present, { desire: 90, restraint: 30, absentMinutes: 5 });
    const r1 = await present.invoke("proactiveHeartbeat", {});
    assert.equal(r1.decision, "gated");
    assert.equal(r1.reason, "present");
    assert.equal(present.dispatches.length, 0);

    const far = makeSpace();
    seedProactive(far, { desire: 10, restraint: 90, absentMinutes: 180 });
    const r2 = await far.invoke("proactiveHeartbeat", {});
    assert.equal(r2.decision, "gated");
    assert.equal(r2.reason, "far-from-line");
    assert.equal(far.dispatches.length, 0);
  });

  test("过线派发一趟，紧接着的心跳不重复唤起；留话与开场并行排队", async () => {
    const space = makeSpace();
    seedProactive(space, { desire: 85, restraint: 40, absentMinutes: 180 });
    const r = await space.invoke("proactiveHeartbeat", {});
    assert.equal(r.decision, "woke");
    assert.equal(space.dispatches.length, 1);
    assert.equal(space.dispatches[0]?.expectsAction, "saveProactiveNote");

    const again = await space.invoke("proactiveHeartbeat", {});
    assert.equal(again.decision, "gated");
    assert.equal(space.dispatches.length, 1, "在飞/间隔闸门不重复唤起");

    const wakeId = space.dispatches[0]?.prompt.match(/"wakeId":\s*"([^"]+)"/)?.[1];
    assert.ok(wakeId, "提示里带 wakeId");
    const saved = await space.invoke("saveProactiveNote", {
      wakeId,
      segments: [{ emotion: "neutral", text: "温室里安静下来了，你回来时这句话还在这儿。" }],
    });
    assert.equal(saved.noted, true);

    // 共享记忆最后同步时间落库，开场上下文带这一事实。
    space.sqlite
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('shared_synced_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(Date.now() - 42 * 60_000));

    // 他回来：留话与开场并行——信件呈现留话串，开场照原机制
    // 生成排队（等留话渐隐走完才播，页面侧），不互相压掉。
    const opened = await space.invoke("startOpening", openingArgs());
    assert.equal(opened.letter?.notes.length, 1);
    assert.ok(opened.opening, "有留话也生成开场排队");
    assert.equal(space.dispatches.length, 2);
    assert.equal(space.dispatches[1]?.expectsAction, "saveOpening");
    // 开场提示词只给事实：留话原文带时刻在历史里，不加行为指令。
    const openingPrompt = space.dispatches[1]?.prompt ?? "";
    assert.ok(openingPrompt.includes("温室里安静下来了"), "留话原文在开场上下文里");
    assert.ok(!openingPrompt.includes("他正在读"), "不加他正在读之类指令");
    assert.ok(!openingPrompt.includes("不要复述"), "不加不要复述之类指令");
    assert.ok(openingPrompt.includes("最后同步于"), "最后同步时间作为事实进上下文");

    await space.invoke("saveOpening", {
      openingId: opened.opening.id,
      seq: 1,
      moreComing: false,
      segments: [{ emotion: "neutral", text: "回来了。纸条看完了？" }],
    });
    // 排队期间刷新：同一开场继续排队、留话页照常，不重复生成。
    const refreshed = await space.invoke("startOpening", openingArgs());
    assert.equal(refreshed.opening?.id, opened.opening.id, "排队开场恢复同一条");
    assert.equal(refreshed.letter?.notes.length, 1);
    assert.equal(space.dispatches.length, 2, "刷新不重复生成开场");

    // 开场播过之后：留话串不再信件式呈现，间隔内不另生成。
    await space.invoke("markOpeningPlayed", { openingId: opened.opening.id });
    const afterPlayed = await space.invoke("startOpening", openingArgs());
    assert.equal(afterPlayed.letter, null, "播过后留话不再呈现");
    assert.equal(afterPlayed.opening, null);
    assert.equal(space.dispatches.length, 2);
  });

  test("最近进过页面但上次聊天已超 30 分钟：心跳不被 present 挡", async () => {
    const space = makeSpace();
    // 1 分钟前进过页面（lastSeenAt 刚刷新），上次真聊天在 3 小时前。
    seedProactive(space, {
      desire: 85,
      restraint: 40,
      absentMinutes: 180,
      seenMinutesAgo: 1,
    });
    const r = await space.invoke("proactiveHeartbeat", {});
    assert.equal(r.decision, "woke", "进门不算聊天，不挡心跳");
    assert.ok(
      Math.abs(r.absentMinutes - 180) <= 1,
      `absentMinutes 按上次聊天算（${r.absentMinutes}）`,
    );
    assert.equal(space.dispatches.length, 1);
  });

  test("模拟 12 小时不在场：心跳每 30 分钟，唤起与留话都被上限封住", () => {
    const state = emptyProactiveState();
    const start = Date.UTC(2026, 0, 5, 8, 0, 0);
    const lastChatAt = start - 60 * 60_000;
    let wakes = 0;
    let notes = 0;
    for (let i = 0; i <= 24; i++) {
      const now = start + i * 30 * 60_000;
      const hour = new Date(now).getUTCHours();
      const decision = decideHeartbeat({
        now,
        lastChatAt,
        localHour: hour,
        localDateKey: "2026-01-05",
        desire: 90,
        restraint: 40,
        threshold: 95,
        notesToday: notes,
        backgroundSyncedAt: null,
        state,
      });
      if (!decision.wake) continue;
      wakes++;
      state.lastWakeAt = now;
      state.wakeDayKey = "2026-01-05";
      state.wakeCount = wakes;
      state.lastWakeOutcome = "noted";
      state.lastWakeSnapshot = { desire: 90, restraint: 40 };
      notes++;
      state.lastNoteAt = now;
      state.lastNoteSnapshot = { desire: 90, restraint: 40 };
    }
    assert.ok(wakes > 0, "过线时确实唤起");
    assert.ok(wakes <= WAKES_PER_DAY, `唤起 ${wakes} 不超每日上限 ${WAKES_PER_DAY}`);
    assert.ok(notes <= NOTES_PER_DAY, `留话 ${notes} 不超每日上限 ${NOTES_PER_DAY}`);
  });
});
