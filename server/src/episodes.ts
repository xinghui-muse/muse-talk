// 聊天历史概要与索引（设计：仓库 docs/CHAT-HISTORY-INDEX.md）。
//
// 三层记忆的概要层与常驻层选段都在这里：昨天以前的聊天按天
// 提炼成概要卡片（chat_episodes），卡片一行索引常驻提示词；
// 还没提炼的轮次（通常是今天聊的）全部原文常驻注入，不足
// 10 轮往前补已提炼日子的尾巴；原文整份留在 turns 里，概要
// 只是指针。提炼每天至多一趟、只在决定生成新开场时检查
// （触发判定在 actions 的 startOpening），这里负责切段规划、
// 索引渲染、常驻选段与水位线维护。卡片只存空间数据库，不进
// 背景同步与共享近况；角色无关，名字与口吻由提示拼装处带入。
import type { Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, gt, gte, inArray, lte } from "drizzle-orm";
import * as schema from "./schema";

export type EpisodeRow = typeof schema.chatEpisodes.$inferSelect;
export type TurnRow = typeof schema.turns.$inferSelect;

/** 常驻原文至少带这么多轮：未提炼不足时往前补已提炼的尾巴。 */
export const RESIDENT_MIN_TURNS = 10;
/** 常驻原文的保险预算（字）：极端长的一天超出时保留开头与最近、中间标明省略。 */
export const RESIDENT_BUDGET = 30_000;
/** 概要索引常驻预算（字）：最近约一个月逐条，更旧滚动合并后仍超就聚合尾巴。 */
export const EPISODE_INDEX_BUDGET = 3_000;
/** 轮次太少的日子合并相邻几天，攒够约这么多轮才成一张卡。 */
export const SEGMENT_MIN_TURNS = 20;
/** 一趟提炼最多处理这么多轮原文（存量回填每趟一批，隔几天积压一趟补齐）。 */
export const JOB_MAX_TURNS = 500;
/** 一趟提炼送进任务提示的原文上限（字），与轮次上限先到为准。 */
export const JOB_MAX_CHARS = 100_000;
/** 天卡结束超过这么久，滚动合并成月卡。 */
export const ROLLUP_MONTH_AFTER_DAYS = 30;
/** 月卡结束超过这么久，滚动合并成年卡。 */
export const ROLLUP_YEAR_AFTER_DAYS = 365;

export const EPISODE_WATERMARK_KEY = "episode_watermark_turn_id";
export const EPISODE_LAST_JOB_DATE_KEY = "episode_last_job_date";
export const EPISODE_JOB_RUNNING_KEY = "episode_job_running_at";
export const EPISODE_TIMEZONE_KEY = "episode_timezone";

/** 某个时刻在对方时区下的本地日期键 YYYY-MM-DD；时区缺失或无效时返回 null。 */
export function localDateKey(at: Date, timezone?: string): string | null {
  if (!timezone) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(at);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    if (!get("year") || !get("month") || !get("day")) return null;
    return `${get("year")}-${get("month")}-${get("day")}`;
  } catch {
    return null;
  }
}

/** settings 里读一个键；actions 的同名小工具不导出，这里自备一份。 */
export async function loadEpisodeSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, key)).limit(1);
  return row?.value ?? null;
}

export async function saveEpisodeSetting(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

export async function deleteEpisodeSetting(ctx: Ctx, key: string) {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.settings).where(eq(schema.settings.key, key));
}

/** 已提炼到的轮次 id；还没提炼过为 0（全部轮次未提炼、常驻原文）。 */
export async function loadWatermark(ctx: Ctx): Promise<number> {
  const value = Number((await loadEpisodeSetting(ctx, EPISODE_WATERMARK_KEY)) ?? 0);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export function parseStringArray(json: string | null): string[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

/** 概要的第一句就是索引里的一句提要（提炼提示里这样约定），超长截断。 */
export function gistOf(summary: string): string {
  const first = summary.split(/[。！？\n]/)[0]?.trim() ?? "";
  const gist = first || summary.trim();
  return gist.length > 80 ? `${gist.slice(0, 80)}…` : gist;
}

/** 一轮原文的指纹材料：id、用户文字、回复句子 JSON，删改任何一处指纹都变。 */
function turnFingerprint(row: TurnRow): string {
  return `${row.id}\n${row.userText}\n${row.segments ?? ""}`;
}

/** SHA-256（十六进制）；运行环境没有 crypto.subtle 时退回双路 djb 指纹。 */
export async function episodeHash(text: string): Promise<string> {
  try {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    let a = 5381;
    let b = 52711;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      a = ((a << 5) + a + code) | 0;
      b = ((b << 5) + b) ^ code;
    }
    return `djb-${(a >>> 0).toString(16)}-${(b >>> 0).toString(16)}-${text.length}`;
  }
}

export function sourceHashForTurns(rows: TurnRow[]): Promise<string> {
  return episodeHash(rows.map(turnFingerprint).join("\n--\n"));
}

/** 父卡（月/年）指纹：子卡标识、子卡指纹与子卡概要，子卡重建后父卡指纹随之变。 */
export function sourceHashForChildren(children: EpisodeRow[]): Promise<string> {
  return episodeHash(
    children.map((c) => `${c.id}\n${c.sourceHash}\n${c.title}\n${c.summary}`).join("\n--\n"),
  );
}

/** 一轮渲染进提示约占多少字（用户文字 + 回复 + 时间标签余量），常驻预算按它算。 */
function turnChars(row: TurnRow): number {
  let reply = 0;
  if (row.segments) {
    try {
      const parsed: unknown = JSON.parse(row.segments);
      if (Array.isArray(parsed)) {
        for (const seg of parsed) {
          if (seg && typeof seg === "object" && typeof (seg as { text?: unknown }).text === "string") {
            reply += (seg as { text: string }).text.length;
          }
        }
      }
    } catch {
      reply = row.segments.length;
    }
  }
  return row.userText.length + reply + 48;
}

export type ResidentEntry =
  | { kind: "turn"; row: TurnRow }
  | { kind: "omitted"; fromTurnId: number; toTurnId: number; count: number };

/**
 * 常驻层选段：未提炼轮次（水位线之后）全部原文，通常就是今天
 * 上午到下午都在；不足 10 轮往前补已提炼日子的尾巴凑满；
 * 超过约 30000 字保险预算时保留开头与最近、中间标明省略的
 * 轮次范围（省略部分仍可按关键词调取原文）。拿不到时区时
 * 按设计退回最近 10 轮。excludeTurnId 是正在回复的这一轮，
 * 它在提示的「这次对方说的话」里，不进历史。
 */
export async function residentHistory(
  ctx: Ctx,
  args: { timezone?: string; excludeTurnId?: number },
): Promise<ResidentEntry[]> {
  const db = ctx.db<typeof schema>();
  let rows: TurnRow[];
  if (!args.timezone) {
    rows = (
      await db
        .select()
        .from(schema.turns)
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(RESIDENT_MIN_TURNS + 1)
    )
      .filter((row) => row.id !== args.excludeTurnId)
      .slice(0, RESIDENT_MIN_TURNS)
      .reverse();
  } else {
    const watermark = await loadWatermark(ctx);
    const unrefined = (await db.select().from(schema.turns).where(gt(schema.turns.id, watermark)).orderBy(asc(schema.turns.id))).filter(
      (row) => row.id !== args.excludeTurnId,
    );
    if (unrefined.length >= RESIDENT_MIN_TURNS) {
      rows = unrefined;
    } else {
      const tail = (
        await db
          .select()
          .from(schema.turns)
          .where(lte(schema.turns.id, watermark))
          .orderBy(desc(schema.turns.id))
          .limit(RESIDENT_MIN_TURNS - unrefined.length)
      ).reverse();
      rows = [...tail, ...unrefined];
    }
  }
  const total = rows.reduce((sum, row) => sum + turnChars(row), 0);
  if (total <= RESIDENT_BUDGET || rows.length <= 2) {
    return rows.map((row) => ({ kind: "turn" as const, row }));
  }
  // 超预算：开头留约五分之一、最近留其余，中间整段省略并标明范围。
  const headBudget = Math.floor(RESIDENT_BUDGET / 5);
  let headCount = 0;
  let headChars = 0;
  while (headCount < rows.length && headChars + turnChars(rows[headCount] as TurnRow) <= headBudget) {
    headChars += turnChars(rows[headCount] as TurnRow);
    headCount++;
  }
  if (headCount === 0) {
    headCount = 1;
    headChars = turnChars(rows[0] as TurnRow);
  }
  const tailBudget = Math.max(0, RESIDENT_BUDGET - headChars - 120);
  let tailStart = rows.length;
  let tailChars = 0;
  while (tailStart > headCount && tailChars + turnChars(rows[tailStart - 1] as TurnRow) <= tailBudget) {
    tailChars += turnChars(rows[tailStart - 1] as TurnRow);
    tailStart--;
  }
  if (tailStart === rows.length) tailStart = rows.length - 1;
  if (tailStart <= headCount) {
    // 开头与最近已经接上（单轮极长之类），不再省略。
    return rows.map((row) => ({ kind: "turn" as const, row }));
  }
  const omitted = rows.slice(headCount, tailStart);
  return [
    ...rows.slice(0, headCount).map((row) => ({ kind: "turn" as const, row })),
    {
      kind: "omitted" as const,
      fromTurnId: (omitted[0] as TurnRow).id,
      toTurnId: (omitted[omitted.length - 1] as TurnRow).id,
      count: omitted.length,
    },
    ...rows.slice(tailStart).map((row) => ({ kind: "turn" as const, row })),
  ];
}

/** 全部卡片（概要层规模以年计也只是几百张，整表读入做规划与索引）。 */
export async function loadEpisodes(ctx: Ctx): Promise<EpisodeRow[]> {
  const db = ctx.db<typeof schema>();
  return db.select().from(schema.chatEpisodes).orderBy(asc(schema.chatEpisodes.startedAt), asc(schema.chatEpisodes.id));
}

/** 覆盖某轮的 ready 天卡；没有为 null（未提炼、或卡片 stale 待重建）。 */
export function coveringEpisode(cards: EpisodeRow[], turnId: number): EpisodeRow | null {
  return (
    cards.find(
      (card) => card.level === 0 && card.status === "ready" && card.fromTurnId <= turnId && turnId <= card.toTurnId,
    ) ?? null
  );
}

/** 一张卡的祖先链（月卡、年卡），从近到远；父卡缺失或成环时停下。 */
export function ancestorsOf(cards: EpisodeRow[], card: EpisodeRow): EpisodeRow[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const chain: EpisodeRow[] = [];
  const seen = new Set<number>([card.id]);
  let parentId = card.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    chain.push(parent);
    seen.add(parent.id);
    parentId = parent.parentId;
  }
  return chain;
}

/**
 * 水位线重算：从现水位线起，现存轮次逐轮被 ready 天卡覆盖就
 * 推进，遇到第一轮没覆盖（今天的、攒着等合并的、stale 待
 * 重建的）就停。提炼落卡后与规划前各跑一次，幂等。
 */
export async function recomputeWatermark(ctx: Ctx): Promise<number> {
  const db = ctx.db<typeof schema>();
  const watermark = await loadWatermark(ctx);
  const cards = (await loadEpisodes(ctx)).filter((card) => card.level === 0 && card.status === "ready");
  if (!cards.length) return watermark;
  const rows = await db
    .select({ id: schema.turns.id })
    .from(schema.turns)
    .where(gt(schema.turns.id, watermark))
    .orderBy(asc(schema.turns.id));
  let next = watermark;
  for (const row of rows) {
    if (!coveringEpisode(cards, row.id)) break;
    next = row.id;
  }
  if (next !== watermark) await saveEpisodeSetting(ctx, EPISODE_WATERMARK_KEY, String(next));
  return next;
}

/** 一段待提炼原文：一天一张卡（小日子合并），或一张 stale 卡按剩余轮次重建。 */
export type SegmentPlan = {
  fromTurnId: number;
  toTurnId: number;
  turns: TurnRow[];
  /** 这段是重建哪张 stale 卡（落卡时原地更新它）；新段为 null。 */
  rebuildOfEpisodeId: number | null;
};

/** 一组待滚动合并的子卡：天卡按月、月卡按年，或一张 stale 父卡按子卡重建。 */
export type RollupPlan = {
  /** 父卡层级：1 月卡、2 年卡。 */
  level: number;
  /** 时期说法，如「2026年11月」「2025年」，进提炼提示。 */
  periodLabel: string;
  children: EpisodeRow[];
  rebuildOfEpisodeId: number | null;
};

export type DistillPlan = {
  segments: SegmentPlan[];
  rollups: RollupPlan[];
  /** 范围已空的 stale 卡（轮次删光了），派发前直接删，不必进任务。 */
  emptyStaleIds: number[];
  hasWork: boolean;
};

/**
 * 一趟提炼的规划：stale 天卡按剩余轮次重建（范围不变，边界
 * 稳定）；水位线之后、昨天以前的轮次按本地日期分组，一天
 * 一段，轮次太少的日子合并相邻几天攒够约 20 轮，尾巴攒不够
 * 的先留着常驻、等相邻日子一起（不硬凑一张碎卡）；更旧的
 * 天卡按月、月卡按年滚动合并，stale 父卡按子卡重建。一趟
 * 有轮次与字数上限（存量回填分批），至少处理第一段/第一组，
 * 其余留到下一趟。提炼范围到昨天结束，今天的轮次不进。
 */
export async function planDistillation(
  ctx: Ctx,
  args: { todayKey: string; timezone: string },
): Promise<DistillPlan> {
  const db = ctx.db<typeof schema>();
  const watermark = await recomputeWatermark(ctx);
  const cards = await loadEpisodes(ctx);
  const emptyStaleIds: number[] = [];

  // stale 天卡重建：范围里还剩的轮次整段重提炼。
  const rebuildSegments: SegmentPlan[] = [];
  for (const card of cards.filter((c) => c.level === 0 && c.status === "stale")) {
    const turns = await db
      .select()
      .from(schema.turns)
      .where(and(gte(schema.turns.id, card.fromTurnId), lte(schema.turns.id, card.toTurnId)))
      .orderBy(asc(schema.turns.id));
    if (!turns.length) {
      emptyStaleIds.push(card.id);
      continue;
    }
    rebuildSegments.push({
      fromTurnId: card.fromTurnId,
      toTurnId: card.toTurnId,
      turns,
      rebuildOfEpisodeId: card.id,
    });
  }

  // 新段：水位线之后到昨天结束为止的前缀轮次，按天分组合并小日子。
  const afterWatermark = await db
    .select()
    .from(schema.turns)
    .where(gt(schema.turns.id, watermark))
    .orderBy(asc(schema.turns.id));
  const eligible: { row: TurnRow; dateKey: string }[] = [];
  for (const row of afterWatermark) {
    const dateKey = localDateKey(row.createdAt, args.timezone);
    if (!dateKey || dateKey >= args.todayKey) break;
    eligible.push({ row, dateKey });
  }
  const dayGroups: { dateKey: string; turns: TurnRow[] }[] = [];
  for (const { row, dateKey } of eligible) {
    const last = dayGroups[dayGroups.length - 1];
    if (last && last.dateKey === dateKey) last.turns.push(row);
    else dayGroups.push({ dateKey, turns: [row] });
  }
  const newSegments: SegmentPlan[] = [];
  let pending: TurnRow[] = [];
  for (const group of dayGroups) {
    pending = [...pending, ...group.turns];
    if (pending.length >= SEGMENT_MIN_TURNS) {
      newSegments.push({
        fromTurnId: (pending[0] as TurnRow).id,
        toTurnId: (pending[pending.length - 1] as TurnRow).id,
        turns: pending,
        rebuildOfEpisodeId: null,
      });
      pending = [];
    }
  }
  // pending 是攒不够约 20 轮的尾巴（通常是昨天聊得少）：先不提炼，
  // 继续常驻原文，等相邻日子攒够或聊得多的一天带上它。

  // 一趟上限：重建在前、新段随后，至少处理第一段。
  const segments: SegmentPlan[] = [];
  let usedTurns = 0;
  let usedChars = 0;
  for (const segment of [...rebuildSegments, ...newSegments]) {
    const chars = segment.turns.reduce((sum, row) => sum + turnChars(row), 0);
    if (
      segments.length > 0 &&
      (usedTurns + segment.turns.length > JOB_MAX_TURNS || usedChars + chars > JOB_MAX_CHARS)
    ) {
      break;
    }
    segments.push(segment);
    usedTurns += segment.turns.length;
    usedChars += chars;
  }

  const rollups = planRollups(cards, args.timezone, emptyStaleIds);
  return { segments, rollups, emptyStaleIds, hasWork: segments.length > 0 || rollups.length > 0 };
}

/**
 * 滚动合并规划：结束超过约一个月的天卡按本地月份成组、超过
 * 约一年的月卡按年份成组；组里有子卡还没父卡、或父卡 stale，
 * 就整组（重）合并。stale 父卡的子卡已不在原月份组里时
 * （子卡被删光等）单独成组重建，子卡空了就删父卡。
 */
function planRollups(cards: EpisodeRow[], timezone: string, emptyStaleIds: number[]): RollupPlan[] {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const plans: RollupPlan[] = [];
  const coveredStaleParents = new Set<number>();

  const groupBy = (
    children: EpisodeRow[],
    keyOf: (card: EpisodeRow) => string | null,
    labelOf: (key: string) => string,
    level: number,
  ) => {
    const groups = new Map<string, EpisodeRow[]>();
    for (const child of children) {
      const key = keyOf(child);
      if (!key) continue;
      const group = groups.get(key) ?? [];
      group.push(child);
      groups.set(key, group);
    }
    for (const [key, group] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const parents = group
        .map((child) => (child.parentId !== null ? byId.get(child.parentId) : undefined))
        .filter((p): p is EpisodeRow => !!p);
      const needsWork = group.some((child) => {
        if (child.parentId === null) return true;
        const parent = byId.get(child.parentId);
        return !parent || parent.status === "stale";
      });
      if (!needsWork) continue;
      const staleParent = parents.find((p) => p.status === "stale");
      if (staleParent) coveredStaleParents.add(staleParent.id);
      plans.push({
        level,
        periodLabel: labelOf(key),
        children: group,
        rebuildOfEpisodeId: staleParent?.id ?? null,
      });
    }
  };

  const monthCutoff = Date.now() - ROLLUP_MONTH_AFTER_DAYS * 86_400_000;
  groupBy(
    cards.filter((c) => c.level === 0 && c.status === "ready" && c.endedAt.getTime() < monthCutoff),
    (card) => localDateKey(card.startedAt, timezone)?.slice(0, 7) ?? null,
    (key) => `${key.slice(0, 4)}年${Number(key.slice(5, 7))}月`,
    1,
  );
  const yearCutoff = Date.now() - ROLLUP_YEAR_AFTER_DAYS * 86_400_000;
  groupBy(
    cards.filter((c) => c.level === 1 && c.status === "ready" && c.endedAt.getTime() < yearCutoff),
    (card) => localDateKey(card.startedAt, timezone)?.slice(0, 4) ?? null,
    (key) => `${key}年`,
    2,
  );

  // 没被上面分组覆盖的 stale 父卡（子卡太新、或子卡已不在）：
  // 有 ready 子卡就按子卡重建，子卡空了删卡。
  for (const card of cards.filter((c) => c.level > 0 && c.status === "stale")) {
    if (coveredStaleParents.has(card.id)) continue;
    const children = cards.filter((c) => c.parentId === card.id && c.status === "ready");
    if (!children.length) {
      emptyStaleIds.push(card.id);
      continue;
    }
    const dateKey = localDateKey(card.startedAt, timezone);
    plans.push({
      level: card.level,
      periodLabel:
        card.level === 1 && dateKey
          ? `${dateKey.slice(0, 4)}年${Number(dateKey.slice(5, 7))}月`
          : dateKey
            ? `${dateKey.slice(0, 4)}年`
            : "更早",
      children,
      rebuildOfEpisodeId: card.id,
    });
  }
  // 一趟合并组数设上限，子卡概要进提示的量有界；其余下一趟。
  return plans.slice(0, 6);
}

/** 索引里一张卡的日期说法：天卡给日期（跨天给范围），月卡给年月，年卡给年。 */
function indexDateLabel(card: EpisodeRow, timezone?: string): string {
  const start = localDateKey(card.startedAt, timezone) ?? card.startedAt.toISOString().slice(0, 10);
  if (card.level >= 2) return start.slice(0, 4);
  if (card.level === 1) return start.slice(0, 7);
  const end = localDateKey(card.endedAt, timezone) ?? card.endedAt.toISOString().slice(0, 10);
  return end !== start ? `${start}–${end.slice(5)}` : start;
}

/**
 * 概要索引常驻段：背景目录之后注入。可见的是 ready 且父卡
 * 不在索引里的卡（父卡 ready 时子卡收进父卡一行；父卡 stale
 * 待重建时子卡先逐条露面，那段记忆不消失）。最近的逐条列，
 * 预算约 3000 字，超了把最旧的聚合一行（关键词搜索仍能找到
 * 片段号）。还没有卡片时返回 null，提示里不出现这一段。
 */
export async function renderEpisodeIndex(ctx: Ctx, timezone?: string): Promise<string | null> {
  const cards = await loadEpisodes(ctx);
  const byId = new Map(cards.map((c) => [c.id, c]));
  const visible = cards
    .filter((card) => {
      if (card.status !== "ready") return false;
      if (card.parentId === null) return true;
      const parent = byId.get(card.parentId);
      return !parent || parent.status !== "ready";
    })
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime() || b.id - a.id);
  if (!visible.length) return null;
  const tz = timezone ?? (await loadEpisodeSetting(ctx, EPISODE_TIMEZONE_KEY)) ?? undefined;
  const heading = "## 你们聊过的事";
  const instruction =
    "这是你们共同经历的概要索引，近的逐条、远的按月按年合并。聊到索引里的事，你认得它；细节、原话和具体说法不在概要里，需要时用 fetchBackground 带 episodes: [片段号] 调取概要与原文核对，再补一条。索引里没有的旧事，用 keywords 搜概要卡片与全部聊天原文。概要与原文有出入时以原文为准，明说改口。";
  const lines = visible.map(
    (card) => `- [${indexDateLabel(card, tz)}] ${card.title}：${gistOf(card.summary)}（片段 ${card.id}）`,
  );
  const fixed = heading.length + instruction.length + 4;
  const kept: string[] = [];
  let used = fixed;
  for (const line of lines) {
    if (used + line.length + 1 > EPISODE_INDEX_BUDGET && kept.length > 0) break;
    kept.push(line);
    used += line.length + 1;
  }
  if (kept.length < lines.length) {
    const dropped = visible.slice(kept.length);
    const newest = dropped[0] as EpisodeRow;
    const oldest = dropped[dropped.length - 1] as EpisodeRow;
    const range = `${indexDateLabel(oldest, tz)}–${indexDateLabel(newest, tz)}`;
    kept.push(`- [更早] 还有 ${dropped.length} 段更早的概要（${range}），用 keywords 搜索能找到片段号再调取。`);
  }
  return `${heading}\n${kept.join("\n")}\n\n${instruction}`;
}

/** 删掉范围已空的 stale 卡，并把指向它的子卡 parent_id 清空（子卡重新露面）。 */
export async function deleteEmptyStaleEpisodes(ctx: Ctx, ids: number[]) {
  if (!ids.length) return;
  const db = ctx.db<typeof schema>();
  const children = await db
    .select({ id: schema.chatEpisodes.id })
    .from(schema.chatEpisodes)
    .where(inArray(schema.chatEpisodes.parentId, ids));
  if (children.length) {
    await db
      .update(schema.chatEpisodes)
      .set({ parentId: null, updatedAt: new Date() })
      .where(
        inArray(
          schema.chatEpisodes.id,
          children.map((c) => c.id),
        ),
      );
  }
  await db.delete(schema.chatEpisodes).where(inArray(schema.chatEpisodes.id, ids));
}
