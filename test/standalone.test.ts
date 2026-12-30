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

function makeSpace(opts?: { failSpawn?: boolean }) {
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
  const ctx: any = {
    db: () => db,
    viewer: { isOwner: true },
    invalidateQueries: () => {},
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
  return { sqlite, ctx, invoke, dispatches, insertTurn, insertDay, setting };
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
    assert.deepEqual(JSON.parse(row.snapshot), {
      desire: 90,
      threshold: 85,
      restraint: 50,
      afterglow: 80,
      cooldownUntil: null,
    });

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
