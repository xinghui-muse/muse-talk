// muse-talk（中文版）：服务端动作。
//
// 页面把用户说的话发来（talk），Muse 的 agent 在一个任务里以角色的
// 身份回复：逐句送回带表情的句子（saveReply），文字在页面逐句显示、
// 切换表情。声音开着时，页面每句单独并行要语音（synthesizeSpeech，
// 服务端合成并缓存；每句等语音真正开始出声字幕才出现，文字停在
// 当前句等语音播完再进下一句；进入时 warmVoice 静默预热合成
// 通道）。值得记住的事
// 由 agent 存下（remember）。
// 角色专属文案（名字、代词、同步说明）取自角色包（pack.ts 接缝）。
//
// agent 调用的动作（saveReply、fetchBackground、remember）不能调用
// ctx.invalidateQueries()，否则宿主会在每条回复到达时刷新页面；
// 页面靠轮询拿回复，多条气泡逐条轮询到、逐条播放。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { privileged } from "@space/privileged";
import { and, asc, desc, eq, gt, gte, inArray, isNotNull, lt, lte, ne, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { fillTemplate, pack } from "./pack";
import {
  applyDesireAdjustment,
  decayedDesireState,
  desireStageOf,
  desireTrend,
  initialDesireState,
  isLegacyDesireJson,
  openingBalanceOf,
  parseDesireAdjustment,
  parseDesireEvent,
  parseDesireState,
  parseOpeningBalance,
  replayDesire,
  settleDesire,
  snapshotOf,
  type DesireAdjustment,
  type DesireEvent,
  type DesireOpeningBalance,
  type DesireSettlement,
  type DesireState,
} from "./desire";
import * as schema from "./schema";
import {
  archiveGreeting,
  archiveName,
  DEFAULT_ARCHIVE,
  mergeArchive,
  parseArchiveValues,
  renderArchive,
  type ArchiveSection,
} from "./archive";
import {
  character,
  distillationPrompt,
  durationLabel,
  EMOTIONS,
  gateJudgmentPrompt,
  gateStrictness,
  gateVerificationPrompt,
  isEmotion,
  lastInteractionLabel,
  noteAtLabel,
  openingPrompt,
  proactivePrompt,
  replyPrompt,
  syncPrompt,
  type Bubble,
  type GateCheck,
  type HistoryEntry,
  type LocalTime,
  type NoteThreadContext,
  type PromptContext,
  type Segment,
} from "./talk";
import {
  decideHeartbeat,
  INITIATION_COOLDOWN_MS,
  noteAllowed,
  parseProactiveState,
  phaseOfHour,
  PRESENCE_SILENCE_MS,
  type ProactiveState,
} from "./proactive";
import {
  ancestorsOf,
  coveringEpisode,
  deleteEmptyStaleEpisodes,
  deleteEpisodeSetting,
  EPISODE_JOB_RUNNING_KEY,
  EPISODE_LAST_JOB_DATE_KEY,
  EPISODE_TIMEZONE_KEY,
  EPISODE_WATERMARK_KEY,
  gistOf,
  loadEpisodes,
  loadEpisodeSetting,
  localDateKey,
  parseStringArray,
  planDistillation,
  recomputeWatermark,
  renderEpisodeIndex,
  residentHistory,
  saveEpisodeSetting,
  sourceHashForChildren,
  sourceHashForTurns,
  type EpisodeRow,
  type ResidentEntry,
} from "./episodes";

const HISTORY_TURNS = 10;
const MEMORY_LIMIT = 40;

const segmentSchema = z.object({ emotion: z.string(), text: z.string() });
/**
 * 欲望张力系统结算字段（可选，搭正式回复/开场的末条气泡，一轮一次）：
 * 变化量服务端钳制（渴望/调节/压力 ±15、防御 ±5），这里只挡离谱值。
 */
const desireSettlementFields = {
  desireShift: z.number().min(-100).max(100).optional(),
  restraintShift: z.number().min(-100).max(100).optional(),
  pressureShift: z.number().min(-100).max(100).optional(),
  defenseShift: z.number().min(-100).max(100).optional(),
  released: z.boolean().optional(),
  feeling: z.string().trim().max(200).optional(),
};
const bubbleSchema = z.object({
  seq: z.number(),
  moreComing: z.boolean(),
  /** 带 <我在听> 标记的短应答为 true；标记已从文字里摘掉。 */
  listening: z.boolean().optional(),
  /** 决策门核验后补的气泡为 true；界面照常播放，不再过门。 */
  gate: z.boolean().optional(),
  segments: z.array(segmentSchema),
});
const turnSchema = z.object({
  id: z.number(),
  // turn 是用户说的一轮，opening 是角色先开口的开场，note 是
  // 他不在时她留的话（后两者 userText 为空）。
  kind: z.string(),
  openingId: z.number().nullable(),
  /** 留话所属串（串里第一条的 id）；普通轮次为 null。 */
  threadId: z.number().nullable(),
  /** 留话被他翻到读过的时刻；未读或普通轮次为 null。 */
  readAt: z.string().nullable(),
  /** 留话串闭合的时刻；未闭合或普通轮次为 null。 */
  closedAt: z.string().nullable(),
  /** 留话时她停在的表情；普通轮次为 null。 */
  noteEmotion: z.string().nullable(),
  userText: z.string(),
  createdAt: z.string(),
  dispatched: z.boolean(),
  segments: z.array(segmentSchema).nullable(),
  /** 多条气泡（seq/moreComing）；旧记录为 null，页面按单条处理。 */
  bubbles: z.array(bubbleSchema).nullable(),
  moreComing: z.boolean(),
  /** 决策门判定/核验在后台跑（行级 moreComing 暂留、末条气泡本身
   *  已说完）：界面不显示思考、不锁输入，快段落下即本轮完成；
   *  补条到了自然追加。快系统自判补条在途时为 false，那条等待
   *  照旧显示（末条气泡 moreComing 为 true）。 */
  gatePending: z.boolean(),
  repliedAt: z.string().nullable(),
  error: z.string().nullable(),
});

type TurnRow = typeof schema.turns.$inferSelect;

function parseSegments(json: string | null): Segment[] | null {
  if (!json) return null;
  try {
    return JSON.parse(json) as Segment[];
  } catch {
    return null;
  }
}

function parseBubbles(json: string | null): Bubble[] | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Bubble[];
    return Array.isArray(parsed) && parsed.length ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 把一条新气泡并进已有的：同 seq 替换（重试去重），按 seq 排序。
 * 旧记录只有 segments 没有 bubbles 时，先把它当作 seq 1。
 */
function mergeBubble(existingJson: string | null, legacySegments: string | null, bubble: Bubble): Bubble[] {
  const bySeq = new Map<number, Bubble>();
  const existing = parseBubbles(existingJson);
  if (existing) {
    for (const b of existing) bySeq.set(b.seq, b);
  } else {
    const legacy = parseSegments(legacySegments);
    if (legacy?.length && bubble.seq !== 1) bySeq.set(1, { seq: 1, moreComing: false, segments: legacy });
  }
  bySeq.set(bubble.seq, bubble);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/** 行级 moreComing 暂留但末条气泡已说完 = 决策门后台判定/核验
 *  在途（自判补条在途时末条气泡自己的 moreComing 为 true）。 */
function gatePendingOf(bubbles: Bubble[] | null, rowMoreComing: number): boolean {
  return rowMoreComing === 1 && !!bubbles?.length && !bubbles.at(-1)?.moreComing;
}

function toTurn(row: TurnRow) {
  const bubbles = parseBubbles(row.bubbles);
  return {
    id: row.id,
    kind: row.kind,
    openingId: row.openingId,
    threadId: row.threadId,
    readAt: row.readAt ? row.readAt.toISOString() : null,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    noteEmotion: row.noteEmotion,
    userText: row.userText,
    createdAt: row.createdAt.toISOString(),
    dispatched: row.dispatched === 1,
    segments: parseSegments(row.segments),
    bubbles,
    moreComing: row.moreComing === 1,
    gatePending: gatePendingOf(bubbles, row.moreComing),
    repliedAt: row.repliedAt ? row.repliedAt.toISOString() : null,
    error: row.error,
  };
}

const openingSchema = z.object({
  id: z.number(),
  createdAt: z.string(),
  dispatched: z.boolean(),
  segments: z.array(segmentSchema).nullable(),
  bubbles: z.array(bubbleSchema).nullable(),
  moreComing: z.boolean(),
  /** 决策门后台判定/核验在途，口径同 turnSchema.gatePending。 */
  gatePending: z.boolean(),
  repliedAt: z.string().nullable(),
  error: z.string().nullable(),
});

type OpeningRow = typeof schema.openings.$inferSelect;

function toOpening(row: OpeningRow) {
  const bubbles = parseBubbles(row.bubbles);
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    dispatched: row.dispatched === 1,
    segments: parseSegments(row.segments),
    bubbles,
    moreComing: row.moreComing === 1,
    gatePending: gatePendingOf(bubbles, row.moreComing),
    repliedAt: row.repliedAt ? row.repliedAt.toISOString() : null,
    error: row.error,
  };
}

/** 对方本地的当前日期时间，页面打开和说话时带上。日期字段可选，缺了就按时区换算。 */
const localTimeFields = {
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  year: z.number().int().min(2000).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  day: z.number().int().min(1).max(31).optional(),
  weekday: z.number().int().min(0).max(6).optional(),
  timezone: z.string().max(64).optional(),
};

/** 距上次互动超过这么久，重新进入才由角色再先开口承接。 */
const OPENING_GAP = 30 * 60_000;

/** 粗时段编号与主动留话心跳共用一套（proactive.ts phaseOfHour）。 */
const phaseOf = phaseOfHour;

/** 某个时刻在对方时区下的本地日期与时分；时区无效时返回 null。 */
function localParts(
  at: Date,
  timezone?: string,
): { dateKey: string; hour: number; minute: number } | null {
  if (!timezone) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const hour = Number(get("hour")) % 24;
    const minute = Number(get("minute"));
    if (!get("year") || Number.isNaN(hour) || Number.isNaN(minute)) return null;
    return { dateKey: `${get("year")}-${get("month")}-${get("day")}`, hour, minute };
  } catch {
    return null;
  }
}

/**
 * 30 分钟内但时段已经明显变了（跨了本地日期，或粗时段跳了两档以上，
 * 如白天变深夜）：也值得角色重新开口。相邻时段的自然过渡不算。
 */
function periodJumped(lastActivity: Date, args: { hour: number; timezone?: string }): boolean {
  const before = localParts(lastActivity, args.timezone);
  const now = localParts(new Date(), args.timezone);
  if (!before || !now) return false;
  if (before.dateKey !== now.dateKey) return true;
  const steps = (phaseOf(args.hour) - phaseOf(before.hour) + 5) % 5;
  return steps >= 2;
}

/** 页面要显示的句子：表情必须是已知的，空句子去掉。 */
function normalize(segments: { emotion: string; text: string }[]): Segment[] {
  return segments
    .map((s) => ({ emotion: isEmotion(s.emotion) ? s.emotion : "neutral", text: s.text.trim() }))
    .filter((s) => s.text.length > 0) as Segment[];
}

/**
 * <我在听> 标记：她判断对方还没说完、想继续听时在简短应答里
 * 带的标记。落存时从文字里摘掉（页面和历史都不显示标记，
 * 语音也不念），只在气泡上记 listening，页面据此知道用户那
 * 几行还没被正式响应。标记单独成一句时那句整句去掉。
 */
const LISTENING_MARKER = /<\s*我在听\s*>/g;

function normalizeReply(segments: { emotion: string; text: string }[]): {
  segments: Segment[];
  listening: boolean;
} {
  let listening = false;
  const cleaned = segments.map((s) => {
    if (LISTENING_MARKER.test(s.text)) listening = true;
    LISTENING_MARKER.lastIndex = 0;
    return { emotion: s.emotion, text: s.text.replace(LISTENING_MARKER, "").trim() };
  });
  return { segments: normalize(cleaned), listening };
}

/**
 * 一条记忆/近况是不是逐字引用了被删的那轮：原文里出现用户某
 * 一段或她某一句的完整文字（至少 4 字，免得常用短词误伤），
 * 或它本身整段出现在被删原文里。源自那轮的记忆有 turnId 直接
 * 对应；旧记忆没有来源记录，靠逐字引用清理，不凭语义猜。
 */
function referencesDeleted(text: string, needles: string[], haystack: string): boolean {
  const compact = (value: string) => value.replace(/\s+/g, "");
  const body = compact(text);
  if (!body) return false;
  if (needles.some((needle) => needle.length >= 4 && body.includes(compact(needle)))) return true;
  return body.length >= 8 && compact(haystack).includes(body);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const archiveSectionSchema = z.object({
  id: z.string(),
  title: z.string(),
  fields: z.array(z.object({ id: z.string(), label: z.string(), text: z.string() })),
});
const archiveResponse = z.object({
  sections: z.array(archiveSectionSchema),
  isDefault: z.boolean(),
  name: z.string(),
  greeting: z.string(),
});

function toArchiveResponse(sections: ArchiveSection[], isDefault: boolean) {
  return { sections, isDefault, name: archiveName(sections), greeting: archiveGreeting(sections) };
}

/** 当前生效的角色档案：保存过的版本盖在默认档案上。 */
async function loadArchive(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const saved = await db.select().from(schema.settings).where(eq(schema.settings.key, "archive")).limit(1);
  const values = parseArchiveValues(saved[0]?.value);
  return { sections: mergeArchive(values), isDefault: values === null };
}

/** 一份近况最多带几件，同步和提示都按这个上限。 */
const SHARED_LIMIT = 12;
/**
 * 同步请求发出后多久内算「正在更新」；超过就当这次没成，可以重试。
 * 一趟同步实测约 16 分钟，窗口要盖住它（旧的 15 分钟盖不住，理论
 * 上能叠派第二趟），又要短于半小时的同步节奏。
 */
const SHARED_SYNC_WINDOW = 25 * 60_000;
/**
 * 新鲜度门：上一趟同步派发后这么久内、且已经落地，非强制刷新不
 * 再派 agent（定时、调度脚本直送和手动撞上时只跑一趟）。按派发
 * 时刻算而不是落地时刻：半小时节奏下下一趟派发时上一趟已是
 * 30 分钟前，不会被门挡掉变成一小时一趟。手动触发带 force 越过。
 */
const SHARED_SYNC_FRESH = 25 * 60_000;
/**
 * 调度脚本直送（没走 refresh 派发）刚落地这么久内，非强制刷新也
 * 不派 agent——内容刚更新过，再派一趟只是重复提炼。
 */
const SHARED_SYNC_DIRECT_FRESH = 10 * 60_000;

type SharedRow = typeof schema.sharedMemories.$inferSelect;

const sharedItemSchema = z.object({
  id: z.number(),
  topic: z.string(),
  text: z.string(),
  updatedAt: z.string(),
});

const sharedStatusSchema = z.object({
  items: z.array(sharedItemSchema),
  lastSyncedAt: z.string().nullable(),
  syncing: z.boolean(),
  /** 背景文件（同步拼好的一份，长期记忆全文也在里面）上次同步的时刻、节名与总字数；还没同步过为 null / 空 / 0。 */
  backgroundSyncedAt: z.string().nullable(),
  backgroundSections: z.array(z.string()),
  backgroundChars: z.number(),
  /** 背景文件全文的 SHA-256（十六进制）；调度脚本拼好文件先比哈希，一样就不必整份送进来。还没同步过为 null。 */
  backgroundHash: z.string().nullable(),
  /** 常驻精简核心与背景目录索引的字数（双系统聊天，同步时预生成）；还没有为 0。 */
  backgroundCoreChars: z.number(),
  backgroundIndexChars: z.number(),
});

function toSharedItem(row: SharedRow) {
  return { id: row.id, topic: row.topic, text: row.text, updatedAt: row.updatedAt.toISOString() };
}

/** 当前的共享近况，按同步时的顺序（角色带出来时的优先顺序）。 */
async function loadShared(ctx: Ctx): Promise<SharedRow[]> {
  const db = ctx.db<typeof schema>();
  return db
    .select()
    .from(schema.sharedMemories)
    .orderBy(asc(schema.sharedMemories.sortOrder), asc(schema.sharedMemories.id))
    .limit(SHARED_LIMIT);
}

async function loadSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const [row] = await db.select().from(schema.settings).where(eq(schema.settings.key, key)).limit(1);
  return row?.value ?? null;
}

async function saveSetting(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

/**
 * 欲望张力事件账（机制见 desire.ts）：每轮正式回复/开场结算
 * 落一笔流水在该轮记录的 desire_event 上（开场在 openings 与
 * turns 开场轮各一份镜像，key 同为 opening:<id>），主人手动
 * 调整落一笔条目在 desire_adjustments 表，两者同一时间线重
 * 放。settings 键 desire_state 是最后一笔快照的缓存、提示词
 * 读缓存，键 desire_opening_balance 是期初快照。只在空间数
 * 据库里，不进背景同步、共享记忆；设置面板可查看与编辑，
 * 「聊过的话」里调整条目以安静标记出现、可删回退。默认开
 * 启、无需配置。
 */
type DesireLedgerEntry = {
  event: DesireEvent;
  /** 这笔流水存着的记录位置（开场两处镜像）。 */
  turnIds: number[];
  openingIds: number[];
  /** 不在场结算条目：存 settings 的 absence_events，不在轮次记录上。 */
  absence: boolean;
};

/** 不在场结算条目（settings 的 absence_events JSON 数组）。 */
async function loadAbsenceEvents(ctx: Ctx): Promise<DesireEvent[]> {
  const raw = await loadSetting(ctx, "absence_events");
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      const event = parseDesireEvent(JSON.stringify(item));
      return event && event.kind === "absence" ? [event] : [];
    });
  } catch {
    return [];
  }
}

async function saveAbsenceEvents(ctx: Ctx, events: DesireEvent[]) {
  await saveSetting(ctx, "absence_events", JSON.stringify(events));
}

type DesireLedger = {
  opening: DesireOpeningBalance;
  entries: DesireLedgerEntry[];
  adjustments: DesireAdjustment[];
  /** 当前缓存状态（最后一笔快照派生）。 */
  state: DesireState;
};

/** 全部手动调整条目，按调整时刻升序。 */
async function loadDesireAdjustments(ctx: Ctx): Promise<DesireAdjustment[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.desireAdjustments)
    .orderBy(asc(schema.desireAdjustments.createdAt), asc(schema.desireAdjustments.id));
  return rows.flatMap((row) => {
    const adjustment = parseDesireAdjustment(
      row.id,
      row.createdAt.getTime(),
      row.changes,
      row.snapshot,
    );
    return adjustment ? [adjustment] : [];
  });
}

/**
 * 收集全部流水：turns 与 openings 两处按 key 去重、位置都记
 * 下，再并上不在场结算条目（absence_events，主动留话心跳结
 * 算的内在变化，同一本账同一时间线）。
 */
async function loadDesireEntries(ctx: Ctx): Promise<DesireLedgerEntry[]> {
  const db = ctx.db<typeof schema>();
  const [turnRows, openingRows, absenceEvents] = await Promise.all([
    db
      .select({ id: schema.turns.id, desireEvent: schema.turns.desireEvent })
      .from(schema.turns)
      .where(isNotNull(schema.turns.desireEvent)),
    db
      .select({ id: schema.openings.id, desireEvent: schema.openings.desireEvent })
      .from(schema.openings)
      .where(isNotNull(schema.openings.desireEvent)),
    loadAbsenceEvents(ctx),
  ]);
  const byKey = new Map<string, DesireLedgerEntry>();
  const add = (json: string | null, turnId: number | null, openingId: number | null) => {
    const event = parseDesireEvent(json);
    if (!event) return;
    const entry = byKey.get(event.key) ?? { event, turnIds: [], openingIds: [], absence: false };
    if (turnId !== null) entry.turnIds.push(turnId);
    if (openingId !== null) entry.openingIds.push(openingId);
    byKey.set(event.key, entry);
  };
  for (const row of turnRows) add(row.desireEvent, row.id, null);
  for (const row of openingRows) add(row.desireEvent, null, row.id);
  for (const event of absenceEvents) {
    if (!byKey.has(event.key))
      byKey.set(event.key, { event, turnIds: [], openingIds: [], absence: true });
  }
  return [...byKey.values()];
}

async function loadDesireState(ctx: Ctx): Promise<DesireState | null> {
  return parseDesireState(await loadSetting(ctx, "desire_state"));
}

async function saveDesireState(ctx: Ctx, state: DesireState) {
  await saveSetting(ctx, "desire_state", JSON.stringify(state));
}

async function saveOpeningBalance(ctx: Ctx, opening: DesireOpeningBalance) {
  await saveSetting(ctx, "desire_opening_balance", JSON.stringify(opening));
}

/**
 * 装载事件账，缺哪块补哪块：
 * - 期初还没落、也没有流水：存量状态整份作期初（六属性、
 *   感受、簿记不丢，删存量轮次不影响它）；连存量状态都没有
 *   就建初始账，期初即初始值。
 * - 期初还没落、却已有流水（不该发生，结算前必先落期初）：
 *   以初始值加首笔快照的忍耐极限兜底，不把当前缓存误作期初
 *   重复计账。
 * - 缓存丢了：从期初重放流水重建。
 * - 四属性时代的旧账（期初/缓存没有压力、防御）：解析时按
 *   初始值 20/85 起账、衰减锚点取迁移时刻，在此把六属性
 *   形态写回一次固定锚点；旧流水/旧条目重放时这两项钉住
 *   不动（见 desire.ts legacy），现有状态与历史不丢。
 */
async function loadDesireLedger(ctx: Ctx, timezone?: string): Promise<DesireLedger> {
  const [openingRaw, cachedRaw, entries, adjustments] = await Promise.all([
    loadSetting(ctx, "desire_opening_balance"),
    loadSetting(ctx, "desire_state"),
    loadDesireEntries(ctx),
    loadDesireAdjustments(ctx),
  ]);
  const cached = parseDesireState(cachedRaw);
  let opening = parseOpeningBalance(openingRaw);
  if (!opening) {
    if (!entries.length && !adjustments.length) {
      opening = openingBalanceOf(cached ?? initialDesireState(Date.now(), timezone));
    } else {
      const firstEvent = [...entries].sort((a, b) => a.event.settledAt - b.event.settledAt)[0];
      const firstAdjustment = adjustments[0];
      const firstAt = Math.min(
        firstEvent?.event.settledAt ?? Number.POSITIVE_INFINITY,
        firstAdjustment?.adjustedAt ?? Number.POSITIVE_INFINITY,
      );
      const base = initialDesireState(
        Number.isFinite(firstAt) ? firstAt : Date.now(),
        timezone,
      );
      base.threshold =
        firstAdjustment && (!firstEvent || firstAdjustment.adjustedAt <= firstEvent.event.settledAt)
          ? firstAdjustment.snapshot.threshold
          : (firstEvent?.event.snapshot.threshold ?? base.threshold);
      opening = openingBalanceOf(base);
    }
    await saveOpeningBalance(ctx, opening);
  } else if (isLegacyDesireJson(openingRaw)) {
    await saveOpeningBalance(ctx, opening);
  }
  let state = cached;
  if (!state) {
    state = replayDesire(opening, entries.map((entry) => entry.event), adjustments).state;
    await saveDesireState(ctx, state);
  } else if (isLegacyDesireJson(cachedRaw)) {
    await saveDesireState(ctx, state);
  }
  return { opening, entries, adjustments, state };
}

/**
 * 拼提示词前读状态：装载事件账（存量迁移在此落期初），对方
 * 时区记进缓存（每日上限按它的日期切分；时区是环境不是账，
 * 不进流水，重放后下次拼提示会再记）。返回懒衰减后的视图
 * （衰减锚点不动，重复拼提示不重复衰减）。
 */
async function desireForPrompt(ctx: Ctx, timezone?: string): Promise<DesireState> {
  const now = Date.now();
  const ledger = await loadDesireLedger(ctx, timezone);
  let state = ledger.state;
  if (timezone && state.timezone !== timezone) {
    state = { ...state, timezone };
    await saveDesireState(ctx, state);
  }
  return decayedDesireState(state, now);
}

/**
 * 正式回复/开场的末条气泡结算一轮：流水落在本轮记录上
 * （开场两处镜像），缓存随之更新。一轮一笔——这轮已有流水
 * 就不再记，重复 saveReply / saveOpening 不重复入账。她没报
 * 任何结算字段也落一笔零变化流水：这轮结算过、没变化，账
 * 上看得见，删轮重放结果不变。短应答不进这里（调用方拦）。
 */
async function settleDesireFromBubble(
  ctx: Ctx,
  settlement: DesireSettlement,
  target: { kind: "turn"; turnId: number } | { kind: "opening"; openingId: number },
): Promise<void> {
  const key = target.kind === "turn" ? `turn:${target.turnId}` : `opening:${target.openingId}`;
  const ledger = await loadDesireLedger(ctx);
  if (ledger.entries.some((entry) => entry.event.key === key)) return;
  const now = Date.now();
  const result = settleDesire(ledger.state, settlement, key, now);
  if (!result.settled) return;
  const feeling = settlement.feeling?.trim();
  const event: DesireEvent = {
    key,
    kind: target.kind,
    desireShift: settlement.desireShift ?? 0,
    restraintShift: settlement.restraintShift ?? 0,
    pressureShift: settlement.pressureShift ?? 0,
    defenseShift: settlement.defenseShift ?? 0,
    appliedDesireShift: result.appliedDesireShift,
    appliedRestraintShift: result.appliedRestraintShift,
    appliedPressureShift: result.appliedPressureShift,
    appliedDefenseShift: result.appliedDefenseShift,
    released: settlement.released === true,
    feeling: feeling ? feeling : null,
    settledAt: now,
    timezone: result.state.timezone,
    snapshot: snapshotOf(result.state),
  };
  const json = JSON.stringify(event);
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.settings)
      .values({ key: "desire_state", value: JSON.stringify(result.state) })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: JSON.stringify(result.state) } }),
  ];
  if (target.kind === "turn") {
    statements.push(
      db.update(schema.turns).set({ desireEvent: json }).where(eq(schema.turns.id, target.turnId)),
    );
  } else {
    statements.push(
      db.update(schema.openings).set({ desireEvent: json }).where(eq(schema.openings.id, target.openingId)),
      db
        .update(schema.turns)
        .set({ desireEvent: json })
        .where(eq(schema.turns.openingId, target.openingId)),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/**
 * 删轮之后重放事件账：被删那笔已随记录消失，从期初起按剩余
 * 流水原始时刻重算，改写其后各笔的快照与实际入账量，感受
 * 回退到剩余流水最后一次新写的（没有则期初的），结果写回
 * 缓存。调用前先 loadDesireLedger 落好期初（存量轮次删除时
 * 期初保留、账不变）。
 */
async function replayDesireLedger(ctx: Ctx, opening: DesireOpeningBalance): Promise<void> {
  const [entries, adjustments] = await Promise.all([
    loadDesireEntries(ctx),
    loadDesireAdjustments(ctx),
  ]);
  const { state, events } = replayDesire(
    opening,
    entries.map((entry) => entry.event),
    adjustments,
  );
  const byKey = new Map(entries.map((entry) => [entry.event.key, entry]));
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.settings)
      .values({ key: "desire_state", value: JSON.stringify(state) })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: JSON.stringify(state) } }),
  ];
  const absenceEvents: DesireEvent[] = [];
  for (const event of events) {
    const entry = byKey.get(event.key);
    if (!entry) continue;
    if (entry.absence) {
      absenceEvents.push(event);
      continue;
    }
    const json = JSON.stringify(event);
    for (const turnId of entry.turnIds)
      statements.push(db.update(schema.turns).set({ desireEvent: json }).where(eq(schema.turns.id, turnId)));
    for (const openingId of entry.openingIds)
      statements.push(
        db.update(schema.openings).set({ desireEvent: json }).where(eq(schema.openings.id, openingId)),
      );
  }
  if (absenceEvents.length || entries.some((entry) => entry.absence)) {
    const value = JSON.stringify(absenceEvents);
    statements.push(
      db
        .insert(schema.settings)
        .values({ key: "absence_events", value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } }),
    );
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/**
 * 主动留话（设计 docs/PROACTIVE-CHAT.md）：心跳状态存 settings
 * 的 proactive_state，判定纯逻辑在 proactive.ts。不在场结算
 * 入同一本账（absence_events 条目，kind 为 absence），留话复
 * 用 turns 记录（kind 为 note）。留话与心跳结算不算互动。
 * 心跳的在场判定只认上次真聊天（他发话的轮次，lastChatAt
 * 现算）：开场、进门、刷新、状态读取都不算聊天，距上次聊天
 * 超过 30 分钟即不在场。lastSeenAt（进门/说话/翻留话）只供
 * 唤起后复核他回来没、与时区。
 */
async function loadProactiveState(ctx: Ctx): Promise<ProactiveState> {
  return parseProactiveState(await loadSetting(ctx, "proactive_state"));
}

async function saveProactiveState(ctx: Ctx, state: ProactiveState) {
  await saveSetting(ctx, "proactive_state", JSON.stringify(state));
}

/** 他进门/说话/翻留话：刷新 lastSeenAt 与时区（不作在场判定，判定认上次聊天）。 */
async function touchPresence(ctx: Ctx, timezone?: string) {
  const state = await loadProactiveState(ctx);
  await saveProactiveState(ctx, {
    ...state,
    lastSeenAt: Date.now(),
    timezone: timezone ?? state.timezone,
  });
}

/**
 * 他上次真聊天的时刻：他发话的轮次（kind 为 turn）最新一条
 * 的时刻。开场、进门、刷新、状态读取、留话与心跳结算都不
 * 算聊天——心跳在场判定与 absentMinutes 只认它。从没聊过
 * 为 null。
 */
async function lastChatAt(ctx: Ctx): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const [lastUser] = await db
    .select({ createdAt: schema.turns.createdAt })
    .from(schema.turns)
    .where(eq(schema.turns.kind, "turn"))
    .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
    .limit(1);
  return lastUser?.createdAt.getTime() ?? null;
}

/** 还没闭合的留话串（最新一串的全部条目，按留话先后）；没有为 null。 */
async function openNoteThread(ctx: Ctx): Promise<TurnRow[] | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.turns)
    .where(and(eq(schema.turns.kind, "note"), sql`${schema.turns.closedAt} IS NULL`))
    .orderBy(asc(schema.turns.createdAt), asc(schema.turns.id));
  if (!rows.length) return null;
  const threadId = rows.at(-1)?.threadId;
  return rows.filter((row) => row.threadId === threadId);
}

/**
 * 还没被他回应的留话串（最新一串，且他上次开口在它之前）：
 * 信件呈现认它——读完闭合了也一样，他读过没回再回来，字幕
 * 还在、她等着；他开口回话后串进历史，呈现自然结束。没有
 * 为 null。开场与留话并行（见 letterPresentation）：留话是
 * 她不在场时说的话，开场是他回来她当面说的话，两个时刻不
 * 互相压掉。
 */
async function unansweredNoteThread(ctx: Ctx): Promise<TurnRow[] | null> {
  const db = ctx.db<typeof schema>();
  const [lastUser] = await db
    .select({ createdAt: schema.turns.createdAt })
    .from(schema.turns)
    .where(eq(schema.turns.kind, "turn"))
    .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
    .limit(1);
  return latestNoteThreadSince(ctx, lastUser?.createdAt.getTime() ?? 0);
}

/** 某个时刻之后留的话里最新一串（他上次开口之后她留的）；没有为 null。 */
async function latestNoteThreadSince(ctx: Ctx, afterMs: number): Promise<TurnRow[] | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.turns)
    .where(and(eq(schema.turns.kind, "note"), gt(schema.turns.createdAt, new Date(afterMs))))
    .orderBy(asc(schema.turns.createdAt), asc(schema.turns.id));
  if (!rows.length) return null;
  const threadId = rows.at(-1)?.threadId;
  return rows.filter((row) => row.threadId === threadId);
}

/**
 * 进门呈现认什么：未回应的留话串照常信件式呈现，开场按原
 * 机制判定、满足就生成排队，留话气泡渐隐走完才播放。排队
 * 状态认 openings.played_at：这串留话之后生成、还没播的开
 * 场（刷新回来）原样交回页面继续排队，不重复生成；已经播
 * 过的开场在留话之后，说明她已经当面开口了，留话串不再信
 * 件式呈现（thread 为 null），舞台回到她的最后一句话，之
 * 后开场照常按间隔判定。排队开场只认新鲜的（生成在开场间
 * 隔内）：隔太久还没播的开场话已经对不上此刻，走正常判定
 * 重新生成。
 */
async function letterPresentation(
  ctx: Ctx,
): Promise<{ thread: TurnRow[] | null; queuedOpening: OpeningRow | null }> {
  const thread = await unansweredNoteThread(ctx);
  if (!thread) return { thread: null, queuedOpening: null };
  const lastNoteAt = Math.max(...thread.map((note) => note.createdAt.getTime()));
  const db = ctx.db<typeof schema>();
  const [played] = await db
    .select()
    .from(schema.openings)
    .where(isNotNull(schema.openings.playedAt))
    .orderBy(desc(schema.openings.id))
    .limit(1);
  if (played && played.createdAt.getTime() > lastNoteAt)
    return { thread: null, queuedOpening: null };
  const [latest] = await db
    .select()
    .from(schema.openings)
    .orderBy(desc(schema.openings.id))
    .limit(1);
  const queuedOpening =
    latest &&
    !latest.playedAt &&
    latest.segments &&
    latest.createdAt.getTime() > lastNoteAt &&
    Date.now() - latest.createdAt.getTime() < OPENING_GAP
      ? latest
      : null;
  return { thread, queuedOpening };
}

/** 闭合一串留话：每条落 closedAt，没读过的读过时刻一并补上（回话即读完）。 */
async function closeNoteThread(ctx: Ctx, notes: TurnRow[], now = new Date()) {
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"sqlite">[] = notes.map((note) =>
    db
      .update(schema.turns)
      .set({ closedAt: now, readAt: note.readAt ?? now })
      .where(eq(schema.turns.id, note.id)),
  );
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
}

/** 今天（他本地日）已经留了几条；时区未知按最近 24 小时算。 */
async function notesTodayCount(ctx: Ctx, timezone: string | null): Promise<number> {
  const db = ctx.db<typeof schema>();
  const since = new Date(Date.now() - 48 * 60 * 60_000);
  const rows = await db
    .select({ createdAt: schema.turns.createdAt })
    .from(schema.turns)
    .where(and(eq(schema.turns.kind, "note"), gte(schema.turns.createdAt, since)));
  const todayKey = timezone ? localParts(new Date(), timezone)?.dateKey : null;
  if (!todayKey || !timezone)
    return rows.filter((row) => Date.now() - row.createdAt.getTime() < 24 * 60 * 60_000).length;
  return rows.filter((row) => localParts(row.createdAt, timezone)?.dateKey === todayKey).length;
}

/** 他本地明天零点的 epoch ms（读过没回的冷却，下一串至少隔天）。 */
function nextLocalMidnight(now: number, timezone: string | null): number {
  const parts = timezone ? localParts(new Date(now), timezone) : null;
  if (!parts) return now + 12 * 60 * 60_000;
  const sinceMidnight = (parts.hour * 60 + parts.minute) * 60_000;
  return now - sinceMidnight + 24 * 60 * 60_000;
}

/** 留话串给页面的样子：信件式呈现认它（一条一条翻、默认最后一条）。 */
const letterSchema = z.object({
  threadId: z.number(),
  notes: z.array(
    z.object({
      id: z.number(),
      createdAt: z.string(),
      segments: z.array(segmentSchema),
      emotion: z.string(),
      readAt: z.string().nullable(),
    }),
  ),
});

function toLetter(notes: TurnRow[]) {
  const first = notes[0];
  if (!first) return null;
  return {
    threadId: first.threadId ?? first.id,
    notes: notes.map((note) => {
      const segments = parseSegments(note.segments) ?? [];
      return {
        id: note.id,
        createdAt: note.createdAt.toISOString(),
        segments,
        emotion: note.noteEmotion ?? segments.at(-1)?.emotion ?? "neutral",
        readAt: note.readAt ? note.readAt.toISOString() : null,
      };
    }),
  };
}

/**
 * 不在场结算一笔：小幅钳制（渴望/调节/压力 ±8、防御 ±3，
 * released 不在场不成立），条目入 absence_events 与同一本账，
 * 缓存随之更新。wakeId 幂等：同一趟唤起重试不重复入账。
 */
async function settleAbsence(
  ctx: Ctx,
  settlement: DesireSettlement,
  wakeId: string,
  noteTurnId: number | null,
): Promise<DesireEvent> {
  const key = `absence:${wakeId}`;
  const existing = (await loadAbsenceEvents(ctx)).find((event) => event.key === key);
  if (existing) return existing;
  const clampShift = (value: number | undefined, cap: number) =>
    Math.min(cap, Math.max(-cap, value ?? 0));
  const small: DesireSettlement = {
    desireShift: clampShift(settlement.desireShift, 8),
    restraintShift: clampShift(settlement.restraintShift, 8),
    pressureShift: clampShift(settlement.pressureShift, 8),
    defenseShift: clampShift(settlement.defenseShift, 3),
    released: false,
    feeling: settlement.feeling,
  };
  const ledger = await loadDesireLedger(ctx);
  const now = Date.now();
  const result = settleDesire(ledger.state, small, key, now);
  const feeling = small.feeling?.trim();
  const event: DesireEvent = {
    key,
    kind: "absence",
    noteTurnId,
    desireShift: small.desireShift ?? 0,
    restraintShift: small.restraintShift ?? 0,
    pressureShift: small.pressureShift ?? 0,
    defenseShift: small.defenseShift ?? 0,
    appliedDesireShift: result.appliedDesireShift,
    appliedRestraintShift: result.appliedRestraintShift,
    appliedPressureShift: result.appliedPressureShift,
    appliedDefenseShift: result.appliedDefenseShift,
    released: false,
    feeling: feeling ? feeling : null,
    settledAt: now,
    timezone: result.state.timezone,
    snapshot: snapshotOf(result.state),
  };
  const events = [...(await loadAbsenceEvents(ctx)), event];
  const db = ctx.db<typeof schema>();
  const stateJson = JSON.stringify(result.state);
  const eventsJson = JSON.stringify(events);
  await db.batch([
    db
      .insert(schema.settings)
      .values({ key: "desire_state", value: stateJson })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: stateJson } }),
    db
      .insert(schema.settings)
      .values({ key: "absence_events", value: eventsJson })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: eventsJson } }),
  ]);
  return event;
}

/**
 * 设置面板「她此刻的状态」的读数：懒衰减后的六属性、阶段与
 * 她写下的感受。trend 是每属性最近的变化方向（1 涨、−1 落、
 * 0 基本没动），面板在数值旁显 ←/→，从账本流水现算（见
 * desire.ts desireTrend：最近五笔结算净变化，手动调整不计）。
 */
const desireStateSchema = z.object({
  desire: z.number(),
  restraint: z.number(),
  threshold: z.number(),
  afterglow: z.number(),
  pressure: z.number(),
  defense: z.number(),
  trend: z.object({
    desire: z.number(),
    restraint: z.number(),
    threshold: z.number(),
    afterglow: z.number(),
    pressure: z.number(),
    defense: z.number(),
  }),
  stage: z.enum(["calm", "warming", "aching", "wavering", "limit"]),
  afterglowHigh: z.boolean(),
  feeling: z.string(),
  feelingAt: z.string().nullable(),
  cooldownUntil: z.string().nullable(),
});

/** 账本当前的方向箭头读数（最近五笔结算净变化，手动调整不计）。 */
function desireTrendOf(ledger: DesireLedger) {
  return desireTrend(
    ledger.opening,
    ledger.entries.map((entry) => entry.event),
    ledger.adjustments,
  );
}

function desireStateView(
  state: DesireState,
  trend: ReturnType<typeof desireTrend>,
  now = Date.now(),
) {
  const decayed = decayedDesireState(state, now);
  const { stage, afterglowHigh } = desireStageOf(snapshotOf(decayed));
  return {
    desire: decayed.desire,
    restraint: decayed.restraint,
    threshold: decayed.threshold,
    afterglow: decayed.afterglow,
    pressure: decayed.pressure,
    defense: decayed.defense,
    trend,
    stage,
    afterglowHigh,
    feeling: decayed.feeling,
    feelingAt: decayed.feelingAt ? new Date(decayed.feelingAt).toISOString() : null,
    cooldownUntil: decayed.cooldownUntil ? new Date(decayed.cooldownUntil).toISOString() : null,
  };
}

/** 「聊过的话」里手动调整的安静标记：时刻与改了哪几项（调前→调后）。 */
const adjustmentMarkerSchema = z.object({
  id: z.number(),
  createdAt: z.string(),
  changes: z.object({
    desire: z.object({ from: z.number(), to: z.number() }).optional(),
    restraint: z.object({ from: z.number(), to: z.number() }).optional(),
    threshold: z.object({ from: z.number(), to: z.number() }).optional(),
    afterglow: z.object({ from: z.number(), to: z.number() }).optional(),
    pressure: z.object({ from: z.number(), to: z.number() }).optional(),
    defense: z.object({ from: z.number(), to: z.number() }).optional(),
  }),
});

function toAdjustmentMarker(adjustment: DesireAdjustment) {
  return {
    id: adjustment.id,
    createdAt: new Date(adjustment.adjustedAt).toISOString(),
    changes: adjustment.changes,
  };
}

/**
 * 某个时刻窗口内的调整标记（历史分页与轮次同一时间线）：
 * [fromMs, beforeMs) 半开区间，fromMs 为 null 表示不限下界
 * （翻到最早时把最早轮次之前的调整也带出来）。
 */
async function loadAdjustmentMarkers(
  ctx: Ctx,
  window: { fromMs: number | null; beforeMs: number | null },
) {
  const adjustments = await loadDesireAdjustments(ctx);
  return adjustments
    .filter(
      (adjustment) =>
        (window.fromMs === null || adjustment.adjustedAt >= window.fromMs) &&
        (window.beforeMs === null || adjustment.adjustedAt < window.beforeMs),
    )
    .map(toAdjustmentMarker);
}

/**
 * 背景文件存 settings：background_file 是同步拼好的单独一份
 * Markdown 文件原文（长期记忆全文、对齐总结、性格/身份设定、
 * 角色档案、工作规矩、共识、专题笔记、目标清单都在这一份里），
 * background_file_synced_at 是上次内容变化落存的时刻，
 * background_file_hash 是全文 SHA-256（相同内容短路、调度脚本
 * 预比）。空间只存这一份，不认识里面有哪些节——以后加材料改
 * 同步多拼一节即可，这里不用改；同一份文件独立运行也成立。
 * 聊天常驻精简核心加目录索引，整份只供 fetchBackground 取段。
 *
 * 每节前面有一行节标记 <!-- section: 标题 -->（原文自己带标题
 * 层级，靠标记分节）：面板用它列节名，落地时用它兜底保住长期
 * 记忆全文一节。没有标记的文件照样整份存、整份用，只是列不出
 * 节名。
 *
 * 旧形态（sync_bundle 的多文件 JSON、更早的 memory_file 单独存
 * 记忆全文）只读不写：还没有 background_file 时，把旧存的拼成
 * 一份读出来用；下一次同步落地时写成 background_file 并清掉旧键。
 */
const BACKGROUND_HEADER = pack.sync.backgroundHeader;
const MEMORY_SECTION = "长期记忆全文";
const SECTION_MARKER = /^<!--\s*section:\s*(.+?)\s*-->\s*$/gm;

/** 把若干节拼成一份背景文件（旧形态落地、兼容动作共用同一拼法）。 */
function assembleBackground(sections: { title: string; text: string }[]): string {
  const body = sections
    .filter((section) => section.text.trim())
    .map((section) => `<!-- section: ${section.title} -->\n## ${section.title}\n\n${section.text.trim()}`)
    .join("\n\n");
  return body ? `${BACKGROUND_HEADER}\n\n${body}` : BACKGROUND_HEADER;
}

/** 背景文件里的节名，按出现顺序；没有节标记时为空。 */
function backgroundSections(text: string): string[] {
  return [...text.matchAll(SECTION_MARKER)].map((m) => m[1] ?? "").filter(Boolean);
}

/** 背景文件按节标记切开：每节标题与正文（不含节标记）。没有标记时为空。 */
function sectionBodies(text: string): { title: string; body: string }[] {
  const markers = [...text.matchAll(SECTION_MARKER)];
  return markers.flatMap((marker, i) => {
    const title = marker[1] ?? "";
    if (!title || marker.index === undefined) return [];
    const start = marker.index + marker[0].length;
    const end = markers[i + 1]?.index ?? text.length;
    return [{ title, body: text.slice(start, end).trim() }];
  });
}

/**
 * 同步没带目录索引时按节标记派生一份：每节标题、字数、开头一两句
 * 和小节名。同步 agent 送来的索引（带何时需要调取）优先，这份只兜底，
 * 保证背景在、索引就在，聊天永远有目录可查。
 */
function deriveIndex(text: string): string {
  const sections = sectionBodies(text);
  if (!sections.length) return "";
  return sections
    .map(({ title, body }) => {
      const prose = body
        .split("\n")
        .map((line) => line.replace(/^#{1,6}\s*/, "").replace(/^[-*>\s]+/, "").trim())
        .filter((line) => line && line !== title && !line.startsWith("<!--"))
        .join(" ")
        .replace(/\s+/g, " ");
      const excerpt = prose.length > 140 ? `${prose.slice(0, 140)}…` : prose;
      const subheads = [...body.matchAll(/^#{2,4}\s+(.+)$/gm)]
        .map((m) => (m[1] ?? "").trim())
        .filter((h) => h && h !== title)
        .slice(0, 6);
      const tail = subheads.length ? `小节：${subheads.join("、")}。` : "";
      return `- 《${title}》（约${body.length}字）：${excerpt}${tail}`;
    })
    .join("\n");
}

/** 档案指纹：核心生成时记下，档案改过指纹对不上，核心失效回落全档案。 */
function archiveHash(archiveText: string): string {
  let hash = 5381;
  for (let i = 0; i < archiveText.length; i++) hash = ((hash << 5) + hash + archiveText.charCodeAt(i)) | 0;
  return String(hash >>> 0);
}

/**
 * 背景文件全文的 SHA-256（UTF-8，十六进制小写），存
 * background_file_hash：送进来的内容和存着的一样就短路，不整份
 * 重写、不动同步时刻；调度脚本也能先比哈希、一样就不送。运行
 * 环境没有 crypto.subtle 时退回双路 djb 指纹（只影响脚本预比，
 * 服务端短路还另有全文比对兜底）。
 */
async function backgroundHash(text: string): Promise<string> {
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

/**
 * 把 base64 入参解回 UTF-8 文本：调度脚本拼好的背景文件以文件
 * 引用送进来，运行时转成 base64 字符串，服务端解码后走和纯文本
 * 入参完全相同的落存逻辑——模型不必把整份文件逐字生成进参数。
 * 不是合法 base64 或解出来不是 UTF-8 时抛错，不落半份。
 */
function decodeBase64Text(value: string): string {
  const compact = value.replace(/^data:[^,]*;base64,/, "").replace(/\s+/g, "");
  if (!compact || compact.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new Error("textBase64 不是有效的 base64");
  }
  let binary: string;
  try {
    binary = atob(compact);
  } catch {
    throw new Error("textBase64 不是有效的 base64");
  }
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error("textBase64 解出来不是 UTF-8 文本");
  }
}

/** 取出某一节的整段（含节标记与标题）；没有这一节时为 null。 */
function extractSection(text: string, title: string): string | null {
  const markers = [...text.matchAll(SECTION_MARKER)];
  const index = markers.findIndex((m) => m[1] === title);
  const marker = markers[index];
  if (!marker || marker.index === undefined) return null;
  const next = markers[index + 1];
  const end = next?.index ?? text.length;
  return text.slice(marker.index, end).trim();
}

/**
 * 把一节换成新正文（兼容旧通道送单份原文时用）：原来有这一节就
 * 原地换掉，没有就拼到文件末尾；还没有背景文件就新建一份。
 */
function replaceSection(text: string | null, title: string, body: string): string {
  const section = `<!-- section: ${title} -->\n## ${title}\n\n${body.trim()}`;
  if (!text?.trim()) return `${BACKGROUND_HEADER}\n\n${section}`;
  const markers = [...text.matchAll(SECTION_MARKER)];
  const index = markers.findIndex((m) => m[1] === title);
  const marker = markers[index];
  if (!marker || marker.index === undefined) return `${text.trim()}\n\n${section}`;
  const next = markers[index + 1];
  const head = text.slice(0, marker.index).trimEnd();
  const tail = next?.index !== undefined ? text.slice(next.index).trim() : "";
  return [head, section, tail].filter(Boolean).join("\n\n");
}

type Background = { text: string | null; syncedAt: number | null };

/** 当前的背景文件：新键优先；还没有时把旧形态拼成一份读出来。 */
async function loadBackground(ctx: Ctx): Promise<Background> {
  const text = await loadSetting(ctx, "background_file");
  if (text?.trim()) {
    const syncedAt = Number((await loadSetting(ctx, "background_file_synced_at")) ?? 0) || null;
    return { text, syncedAt };
  }
  const sections: { title: string; text: string }[] = [];
  const rawBundle = await loadSetting(ctx, "sync_bundle");
  if (rawBundle) {
    try {
      const parsed = JSON.parse(rawBundle) as unknown;
      if (Array.isArray(parsed)) {
        for (const f of parsed) {
          if (
            f &&
            typeof f === "object" &&
            typeof (f as { title?: unknown }).title === "string" &&
            typeof (f as { text?: unknown }).text === "string" &&
            (f as { text: string }).text.trim()
          ) {
            sections.push(f as { title: string; text: string });
          }
        }
      }
    } catch {
      // 旧包读不出来就当没有，下一次同步整份覆盖。
    }
  }
  if (!sections.some((section) => section.title === MEMORY_SECTION)) {
    const legacy = await loadSetting(ctx, "memory_file");
    if (legacy?.trim()) sections.unshift({ title: MEMORY_SECTION, text: legacy });
  }
  if (!sections.length) return { text: null, syncedAt: null };
  const syncedAt =
    Number((await loadSetting(ctx, "sync_bundle_synced_at")) ?? 0) ||
    Number((await loadSetting(ctx, "memory_file_synced_at")) ?? 0) ||
    null;
  return { text: assembleBackground(sections), syncedAt };
}

/**
 * 背景文件整份落存，并清掉旧形态的键——从此只有这一份。内容和
 * 存着的一模一样（全文比对加哈希）就短路：不整份重写、不动
 * 同步时刻，返回 changed 为 false，调度脚本每半小时拼一遍送
 * 进来也没代价。
 *
 * 双系统聊天的核心与索引同批落存：送来的优先；没送核心就保留
 * 旧核心（调度脚本直送背景时不带核心，核心是身份语气与共识
 * 要点、变得慢，档案改过有指纹守卫失效，不必每趟重生成，更
 * 不能一送背景就把核心清掉让聊天回落全档案）；没送索引时，
 * 节名没变就保留旧索引（带何时调取的说明），节变了才按节
 * 标记派生一份对得上新节的。
 */
async function saveBackground(
  ctx: Ctx,
  text: string,
  opts?: { core?: string | null; index?: string | null; coreArchiveHash?: string },
): Promise<{ changed: boolean; hash: string; coreChars: number; indexChars: number }> {
  const db = ctx.db<typeof schema>();
  const upsert = (key: string, value: string) =>
    db
      .insert(schema.settings)
      .values({ key, value })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
  const [storedFile, storedHash, storedCore, storedCoreHash, storedIndex] = await Promise.all([
    loadSetting(ctx, "background_file"),
    loadSetting(ctx, "background_file_hash"),
    loadSetting(ctx, "background_core"),
    loadSetting(ctx, "background_core_archive_hash"),
    loadSetting(ctx, "background_index"),
  ]);
  const hash = await backgroundHash(text);
  const core = opts?.core?.trim() ? opts.core.trim() : null;
  const sameSections =
    JSON.stringify(backgroundSections(text)) ===
    JSON.stringify(storedFile ? backgroundSections(storedFile) : []);
  const index = opts?.index?.trim()
    ? opts.index.trim()
    : storedIndex?.trim() && sameSections
      ? storedIndex.trim()
      : deriveIndex(text);
  const effectiveCore = core ?? (storedCore?.trim() ? storedCore.trim() : null);
  const textChanged = storedFile !== text;
  const coreChanged =
    core !== null && (core !== (storedCore?.trim() ?? null) || (opts?.coreArchiveHash ?? "") !== (storedCoreHash ?? ""));
  const indexChanged = index !== (storedIndex?.trim() ?? "");
  if (!textChanged && !coreChanged && !indexChanged) {
    // 内容没变，只在哈希还没存过时补存一次（存量背景第一次走新路）。
    if (storedHash !== hash) await saveSetting(ctx, "background_file_hash", hash);
    return { changed: false, hash, coreChars: effectiveCore?.length ?? 0, indexChars: index.length };
  }
  const now = String(Date.now());
  const statements: BatchItem<"sqlite">[] = [
    upsert("background_file", text),
    upsert("background_file_synced_at", now),
    upsert("background_file_hash", hash),
    db.delete(schema.settings).where(eq(schema.settings.key, "sync_bundle")),
    db.delete(schema.settings).where(eq(schema.settings.key, "sync_bundle_synced_at")),
    db.delete(schema.settings).where(eq(schema.settings.key, "memory_file")),
    db.delete(schema.settings).where(eq(schema.settings.key, "memory_file_synced_at")),
  ];
  if (index) statements.push(upsert("background_index", index));
  else statements.push(db.delete(schema.settings).where(eq(schema.settings.key, "background_index")));
  if (core) {
    statements.push(upsert("background_core", core));
    statements.push(upsert("background_core_archive_hash", opts?.coreArchiveHash ?? ""));
  }
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
  return { changed: true, hash, coreChars: effectiveCore?.length ?? 0, indexChars: index.length };
}

/**
 * 开场/聊天提示的常驻部分：精简核心（档案改过则失效）、背景目录
 * 索引（还没有就按现有背景派生并缓存，存量背景不用等下一次同步）、
 * 近况提要、聊天历史概要索引（背景目录之后，见 episodes.ts）。
 * 整份背景不进提示，只供 fetchBackground 按需取段；概要卡片的
 * 原文同样按需调取，索引只给一行标题与一句提要。
 */
async function loadPromptContext(
  ctx: Ctx,
  sections: ArchiveSection[],
  timezone?: string,
): Promise<PromptContext> {
  const background = await loadBackground(ctx);
  let index = await loadSetting(ctx, "background_index");
  if (!index?.trim() && background.text) {
    index = deriveIndex(background.text) || null;
    if (index) await saveSetting(ctx, "background_index", index);
  }
  const core = await loadSetting(ctx, "background_core");
  const coreHash = await loadSetting(ctx, "background_core_archive_hash");
  const coreFresh = core?.trim() && coreHash === archiveHash(renderArchive(sections)) ? core : null;
  const shared = await loadShared(ctx);
  // 最后同步时间：近况快照的同步时刻与背景文件落存时刻取
  // 晚者（同心跳的 backgroundSyncedAt 口径），作为事实进常
  // 驻上下文，她自己判断近况新不新鲜。
  const sharedSyncedAt = Number((await loadSetting(ctx, "shared_synced_at")) ?? 0) || null;
  const syncedAtMs = Math.max(sharedSyncedAt ?? 0, background.syncedAt ?? 0) || null;
  return {
    core: coreFresh,
    index: index?.trim() ? index : null,
    shared: shared.map((row) => ({ topic: row.topic, text: row.text })),
    syncedAt: syncedAtMs ? new Date(syncedAtMs) : null,
    episodes: await renderEpisodeIndex(ctx, timezone),
  };
}

/**
 * 决策门（双系统聊天的第二道触发，判定提示与核验提示在
 * talk.ts）：快段正式回复/开场末条气泡落下后，若快系统没有自判
 * 调取（没有先发 moreComing 气泡再补条），服务端用同一个 LLM
 * 独立判断这段已出口的话是否含历史断言；含则唤起现有慢系统
 * ——同一套 fetchBackground 调取与补条落库/播放，决策门只新增
 * 触发判断这一格。两道触发取并集：自判唤起 ∪ 决策门唤起。
 * 快段照常先落、先播，落下即本轮界面完成：判定与核验是后台
 * 事，不占思考态、不锁输入（状态字段 gatePending 标明在途，
 * 页面静默轮询、补条到了自然追加，核对无误全程无感）；判无
 * 断言或判定失败就清掉，行为退回自判版，不阻塞不报错。用户
 * 在核验完成前发了新一轮，过期决策门作废（outcome 记
 * expired、断言要点留痕），补条迟到直接丢弃、不串到新一轮
 * 后面——订正错过窗口比迟到订正更不打扰。快系统自判补条的
 * 等待（气泡 moreComing）保持思考态不变，只有决策门这条后
 * 台线不显示。补条本身带 gate 标记不再过门，防递归；同一气
 * 泡重试按判定记录去重。判定与核验结果记在该轮 gate_checks，
 * 供日后统计，界面不显示。
 */
type GateTarget =
  | { kind: "turn"; turnId: number; userText: string }
  | { kind: "opening"; openingId: number; userText: string };

function parseGateChecks(json: string | null): GateCheck[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as GateCheck[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * 这条末条气泡怎么过门：self 是快系统已自判调取（紧挨着的上一
 * 条是 moreComing 的正式气泡，这条是核完的补条），judge 是没
 * 自判、要决策门独立判断，skip 是已判过（重试）或后面已有更
 * 新的气泡（旧气泡重试，不再补判串轮）。
 */
function gatePlan(bubbles: Bubble[], seq: number, checks: GateCheck[]): "self" | "judge" | "skip" {
  if (checks.some((check) => check.seq === seq)) return "skip";
  if (bubbles.some((bubble) => bubble.seq > seq)) return "skip";
  const prev = bubbles.find((bubble) => bubble.seq === seq - 1);
  if (prev && prev.moreComing && !prev.listening && !prev.gate) return "self";
  return "judge";
}

async function writeGateChecks(ctx: Ctx, target: GateTarget, checks: GateCheck[]) {
  const db = ctx.db<typeof schema>();
  const json = JSON.stringify(checks);
  if (target.kind === "turn") {
    await db.update(schema.turns).set({ gateChecks: json }).where(eq(schema.turns.id, target.turnId));
  } else {
    await db
      .update(schema.openings)
      .set({ gateChecks: json })
      .where(eq(schema.openings.id, target.openingId));
  }
}

async function readGateChecks(ctx: Ctx, target: GateTarget): Promise<GateCheck[] | null> {
  const db = ctx.db<typeof schema>();
  if (target.kind === "turn") {
    const [row] = await db
      .select({ gateChecks: schema.turns.gateChecks })
      .from(schema.turns)
      .where(eq(schema.turns.id, target.turnId))
      .limit(1);
    return row ? parseGateChecks(row.gateChecks) : null;
  }
  const [row] = await db
    .select({ gateChecks: schema.openings.gateChecks })
    .from(schema.openings)
    .where(eq(schema.openings.id, target.openingId))
    .limit(1);
  return row ? parseGateChecks(row.gateChecks) : null;
}

/** 落一笔判定记录（同 seq 替换，判定与结果更新都走这里）。 */
async function recordGateCheck(ctx: Ctx, target: GateTarget, check: GateCheck) {
  const checks = (await readGateChecks(ctx, target)) ?? [];
  const next = [...checks.filter((c) => c.seq !== check.seq), check].sort((a, b) => a.seq - b.seq);
  await writeGateChecks(ctx, target, next);
}

/** 更新某笔判定的核验结果；记录不在了（轮次已删）静默放弃。
 *  已作废（expired）的记录不被迟到的核验收尾复活。 */
async function updateGateOutcome(
  ctx: Ctx,
  target: GateTarget,
  seq: number,
  patch: Partial<GateCheck>,
): Promise<boolean> {
  const checks = await readGateChecks(ctx, target);
  if (!checks) return false;
  const existing = checks.find((check) => check.seq === seq);
  if (!existing) return false;
  if (existing.outcome === "expired" && patch.outcome && patch.outcome !== "expired") return false;
  await recordGateCheck(ctx, target, { ...existing, ...patch, outcomeAt: new Date().toISOString() });
  return true;
}

/**
 * 行级 moreComing：判定/核验在途暂留 1，页面据 gatePending
 * 静默轮询等可能的补条，不显示思考（气泡本身的 moreComing
 * 照实为 false，快段照常先播、本轮界面已完成）；开场镜像轮
 * 同步。清掉时只清行级标志，不动气泡。
 */
async function setGateMoreComing(ctx: Ctx, target: GateTarget, more: boolean) {
  const db = ctx.db<typeof schema>();
  if (target.kind === "turn") {
    await db
      .update(schema.turns)
      .set({ moreComing: more ? 1 : 0 })
      .where(eq(schema.turns.id, target.turnId));
  } else {
    await db
      .update(schema.openings)
      .set({ moreComing: more ? 1 : 0 })
      .where(eq(schema.openings.id, target.openingId));
    await db
      .update(schema.turns)
      .set({ moreComing: more ? 1 : 0 })
      .where(eq(schema.turns.openingId, target.openingId));
  }
}

/**
 * 作废一处在途的决策门：判定还没落记录（判定调用在飞）就先
 * 留一笔 expired 墓碑，判定回来时认它、不再唤起核验；已记
 * pending 的改记 expired，断言要点留痕。末条是自判补条在途
 * （气泡 moreComing）或短应答/决策门补条本身的不动——自判等
 * 待保持思考态，不归决策门作废。
 */
async function expireGateTarget(ctx: Ctx, target: GateTarget, bubbles: Bubble[]) {
  const last = bubbles.at(-1);
  if (!last || last.moreComing) return;
  if (last.gate || last.listening) {
    await setGateMoreComing(ctx, target, false).catch(() => {});
    return;
  }
  const checks = (await readGateChecks(ctx, target)) ?? [];
  const existing = checks.find((check) => check.seq === last.seq);
  const now = new Date().toISOString();
  if (!existing) {
    await recordGateCheck(ctx, target, {
      seq: last.seq,
      at: now,
      trigger: "gate",
      assertions: [],
      strictness: gateStrictness(),
      outcome: "expired",
      outcomeAt: now,
    }).catch(() => {});
  } else if (existing.outcome === "pending") {
    await recordGateCheck(ctx, target, { ...existing, outcome: "expired", outcomeAt: now }).catch(
      () => {},
    );
  }
  await setGateMoreComing(ctx, target, false).catch(() => {});
}

/**
 * 用户发了新一轮（或新开场生成）：此前所有在途的决策门判定/
 * 核验一律作废，补条不得串到新一轮后面冒充新回复。只扫行级
 * moreComing 暂留的行；自判补条在途的行末条气泡 moreComing
 * 为 true，expireGateTarget 会放过。
 */
async function expirePendingGateChecks(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const turnRows = await db.select().from(schema.turns).where(eq(schema.turns.moreComing, 1));
  for (const row of turnRows) {
    if (row.kind === "opening") continue; // 开场镜像随 openings 一起处理
    const bubbles = parseBubbles(row.bubbles) ?? [];
    if (gatePendingOf(bubbles, row.moreComing))
      await expireGateTarget(ctx, { kind: "turn", turnId: row.id, userText: row.userText }, bubbles);
  }
  const openingRows = await db
    .select()
    .from(schema.openings)
    .where(eq(schema.openings.moreComing, 1));
  for (const row of openingRows) {
    const bubbles = parseBubbles(row.bubbles) ?? [];
    if (gatePendingOf(bubbles, row.moreComing))
      await expireGateTarget(ctx, { kind: "opening", openingId: row.id, userText: "" }, bubbles);
  }
}

/**
 * 这处决策门是否已被新对话 supersede：用户已发更新的一轮、
 * 同轮已有更新的正式气泡（合并派发的响应），或开场之后用户
 * 已开口。作废的兜底检查——talk 派发时已主动 expire，这里
 * 挡判定/核验与新一轮并发的竞态。
 */
async function gateSuperseded(ctx: Ctx, target: GateTarget, seq: number): Promise<boolean> {
  const db = ctx.db<typeof schema>();
  if (target.kind === "turn") {
    const [newer] = await db
      .select({ id: schema.turns.id })
      .from(schema.turns)
      .where(
        and(
          gt(schema.turns.id, target.turnId),
          ne(schema.turns.kind, "opening"),
          ne(schema.turns.kind, "note"),
        ),
      )
      .limit(1);
    if (newer) return true;
    const [row] = await db
      .select({ bubbles: schema.turns.bubbles })
      .from(schema.turns)
      .where(eq(schema.turns.id, target.turnId))
      .limit(1);
    const bubbles = parseBubbles(row?.bubbles ?? null) ?? [];
    return bubbles.some((bubble) => bubble.seq > seq && !bubble.gate);
  }
  const [opening] = await db
    .select()
    .from(schema.openings)
    .where(eq(schema.openings.id, target.openingId))
    .limit(1);
  if (!opening) return true;
  const [spoken] = await db
    .select({ id: schema.turns.id })
    .from(schema.turns)
    .where(
      and(
        ne(schema.turns.kind, "opening"),
        ne(schema.turns.kind, "note"),
        gt(schema.turns.createdAt, opening.createdAt),
      ),
    )
    .limit(1);
  if (spoken) return true;
  const bubbles = parseBubbles(opening.bubbles) ?? [];
  return bubbles.some((bubble) => bubble.seq > seq && !bubble.gate);
}

const gateJudgmentSchema = z.object({
  hasHistoricalAssertion: z.boolean(),
  assertions: z.array(z.string().trim().min(1).max(300)).max(6),
});

/**
 * 跑决策门，返回行级 moreComing 最终是否还留着（核验在后台
 * 跑为 true，页面据 gatePending 静默轮询、不显示思考；其余
 * false）。调用前调用方已把气泡落存，judge 时行级 moreComing
 * 已暂留 1。判定期间用户已发新一轮的，记 expired 作废、不唤
 * 起核验。任何失败都静默降级：记一笔、清标志、照常回复。
 */
async function runDecisionGate(
  ctx: Ctx,
  target: GateTarget,
  plan: "self" | "judge",
  seq: number,
  fastText: string,
): Promise<boolean> {
  const at = new Date().toISOString();
  if (plan === "self") {
    await recordGateCheck(ctx, target, {
      seq,
      at,
      trigger: "self",
      assertions: [],
      outcome: "selfVerified",
      outcomeAt: at,
    }).catch(() => {});
    return false;
  }
  const startedAt = Date.now();
  let judgment: z.infer<typeof gateJudgmentSchema>;
  try {
    const { sections } = await loadArchive(ctx);
    if (!ctx.inference?.complete) throw new Error("inference unavailable");
    judgment = await ctx.inference.complete(
      gateJudgmentPrompt({ name: archiveName(sections), userText: target.userText, fastText }),
      { schema: gateJudgmentSchema, timeout_secs: 20 },
    );
  } catch {
    // 判定期间已被新一轮作废：保留 expired 留痕，不改记失败。
    const existing = ((await readGateChecks(ctx, target)) ?? []).find((c) => c.seq === seq);
    if (existing?.outcome !== "expired") {
      await recordGateCheck(ctx, target, {
        seq,
        at,
        trigger: "error",
        assertions: [],
        strictness: gateStrictness(),
        judgedMs: Date.now() - startedAt,
        outcome: "failed",
        outcomeAt: new Date().toISOString(),
      }).catch(() => {});
    }
    await setGateMoreComing(ctx, target, false).catch(() => {});
    return false;
  }
  const judgedMs = Date.now() - startedAt;
  const assertions = judgment.assertions.map((a) => a.trim()).filter(Boolean);
  const hasAssertion = judgment.hasHistoricalAssertion || assertions.length > 0;
  if (!hasAssertion) {
    await recordGateCheck(ctx, target, {
      seq,
      at,
      trigger: "none",
      assertions: [],
      strictness: gateStrictness(),
      judgedMs,
      outcome: "none",
      outcomeAt: new Date().toISOString(),
    }).catch(() => {});
    await setGateMoreComing(ctx, target, false).catch(() => {});
    return false;
  }
  const check: GateCheck = {
    seq,
    at,
    trigger: "gate",
    assertions: assertions.length ? assertions : [fastText.slice(0, 300)],
    strictness: gateStrictness(),
    judgedMs,
    outcome: "pending",
  };
  // 判定期间用户已发新一轮（作废墓碑已落或新轮次已在）：记
  // expired、断言要点留痕，不唤起核验，补条不串轮。
  const prior = ((await readGateChecks(ctx, target)) ?? []).find((c) => c.seq === seq);
  if (prior?.outcome === "expired" || (await gateSuperseded(ctx, target, seq))) {
    await recordGateCheck(ctx, target, {
      ...check,
      outcome: "expired",
      outcomeAt: new Date().toISOString(),
    }).catch(() => {});
    await setGateMoreComing(ctx, target, false).catch(() => {});
    return false;
  }
  await recordGateCheck(ctx, target, check).catch(() => {});
  // 判定期间这一轮可能已被删掉：不唤起核验，不串轮。
  if ((await readGateChecks(ctx, target)) === null) return false;
  let dispatched = false;
  try {
    const db = ctx.db<typeof schema>();
    const [memories, { sections }] = await Promise.all([
      db.select().from(schema.memories).orderBy(asc(schema.memories.id)).limit(MEMORY_LIMIT),
      loadArchive(ctx),
    ]);
    const prompt = gateVerificationPrompt({
      name: archiveName(sections),
      turnId: target.kind === "turn" ? target.turnId : undefined,
      openingId: target.kind === "opening" ? target.openingId : undefined,
      seq,
      userText: target.userText,
      fastText,
      assertions: check.assertions,
      context: await loadPromptContext(ctx, sections),
      archive: renderArchive(sections),
      memories: memories.map((m) => m.text),
    });
    // 拼提示期间用户发了新一轮：作废，不唤起核验。
    const current = ((await readGateChecks(ctx, target)) ?? []).find((c) => c.seq === seq);
    if (current?.outcome === "expired" || (await gateSuperseded(ctx, target, seq))) {
      await updateGateOutcome(ctx, target, seq, { outcome: "expired" }).catch(() => {});
      await setGateMoreComing(ctx, target, false).catch(() => {});
      return false;
    }
    const result = await ctx.agent.spawnTask(prompt, {
      expectsAction: "finishGateCheck",
      allowParallel: true,
    });
    dispatched = result.ok;
  } catch {
    dispatched = false;
  }
  if (!dispatched) {
    await updateGateOutcome(ctx, target, seq, { outcome: "failed" }).catch(() => {});
    await setGateMoreComing(ctx, target, false).catch(() => {});
    return false;
  }
  return true;
}

/** 常驻选段（episodes.ts）转提示历史条目：原文轮次加省略范围标记。 */
function toHistoryEntries(resident: ResidentEntry[]): HistoryEntry[] {
  return resident.map((entry) =>
    entry.kind === "omitted"
      ? { omitted: { fromTurnId: entry.fromTurnId, toTurnId: entry.toTurnId, count: entry.count } }
      : {
          userText: entry.row.userText,
          segments: parseSegments(entry.row.segments),
          kind: entry.row.kind,
          at: entry.row.createdAt,
        },
  );
}

/** 提炼任务派发后这么久内算正在跑；超过当它已经死了，日期门放行后可再派。 */
const EPISODE_JOB_RUNNING_WINDOW = 2 * 60 * 60_000;

/**
 * 聊天历史提炼的触发检查（设计：docs/CHAT-HISTORY-INDEX.md）：
 * 只在 startOpening 决定生成新开场之后调用——不重新生成开场
 * 说明对话还在延续，不检查不触发；回复派发不查。日期门：
 * 今天本地日期晚于 episode_last_job_date、且规划里有活
 * （昨天以前未提炼轮次攒够成段、stale 卡待重建、或滚动合并
 * 到期）、且无正在跑的提炼，才派一趟后台任务。派发前先写
 * 日期标记，同一天后续新开场不再派；派发没接下清标记可重试，
 * 任务接下后失败等明天。每天至多一趟，一趟处理全部积压
 * （上限内分批）。拿不到时区算不了本地日期，不派——未提炼
 * 轮次继续常驻原文，记忆不断档。
 */
async function maybeDispatchDistillation(
  ctx: Ctx,
  args: { timezone?: string; todayKey: string | null },
): Promise<boolean> {
  if (!args.timezone || !args.todayKey) return false;
  const lastJobDate = await loadEpisodeSetting(ctx, EPISODE_LAST_JOB_DATE_KEY);
  if (lastJobDate && lastJobDate >= args.todayKey) return false;
  const runningAt = Number((await loadEpisodeSetting(ctx, EPISODE_JOB_RUNNING_KEY)) ?? 0) || 0;
  if (runningAt && Date.now() - runningAt < EPISODE_JOB_RUNNING_WINDOW) return false;
  const plan = await planDistillation(ctx, { todayKey: args.todayKey, timezone: args.timezone });
  if (plan.emptyStaleIds.length) await deleteEmptyStaleEpisodes(ctx, plan.emptyStaleIds);
  if (!plan.hasWork) return false;
  await saveEpisodeSetting(ctx, EPISODE_LAST_JOB_DATE_KEY, args.todayKey);
  await saveEpisodeSetting(ctx, EPISODE_JOB_RUNNING_KEY, String(Date.now()));
  await saveEpisodeSetting(ctx, EPISODE_TIMEZONE_KEY, args.timezone);
  const { sections } = await loadArchive(ctx);
  const context = await loadPromptContext(ctx, sections, args.timezone);
  const prompt = distillationPrompt({
    name: archiveName(sections),
    core: context.core,
    archive: renderArchive(sections),
    timezone: args.timezone,
    segments: plan.segments.map((segment) => ({
      fromTurnId: segment.fromTurnId,
      toTurnId: segment.toTurnId,
      rebuild: segment.rebuildOfEpisodeId !== null,
      turns: segment.turns.map((row) => ({
        id: row.id,
        userText: row.userText,
        segments: parseSegments(row.segments),
        at: row.createdAt,
      })),
    })),
    rollups: plan.rollups.map((rollup) => ({
      level: rollup.level,
      periodLabel: rollup.periodLabel,
      rebuild: rollup.rebuildOfEpisodeId !== null,
      children: rollup.children.map((child) => ({
        id: child.id,
        title: child.title,
        summary: child.summary,
        keywords: parseStringArray(child.keywords),
        openThreads: parseStringArray(child.openThreads),
      })),
    })),
  });
  let dispatched = false;
  try {
    const result = await ctx.agent.spawnTask(prompt, {
      expectsAction: "saveChatEpisodes",
      allowParallel: true,
    });
    dispatched = result.ok;
  } catch {
    dispatched = false;
  }
  if (!dispatched) {
    if (lastJobDate) await saveEpisodeSetting(ctx, EPISODE_LAST_JOB_DATE_KEY, lastJobDate);
    else await deleteEpisodeSetting(ctx, EPISODE_LAST_JOB_DATE_KEY);
    await deleteEpisodeSetting(ctx, EPISODE_JOB_RUNNING_KEY);
  }
  return dispatched;
}

/**
 * 新送来的背景文件若缺了长期记忆全文一节（那份读不到被跳过、或
 * 同步指令还没更新），把上一份的那一节带过来，不让角色的长期底子
 * 因为一次跳过就消失。
 */
async function withMemorySection(ctx: Ctx, text: string): Promise<string> {
  if (extractSection(text, MEMORY_SECTION)) return text;
  const previous = (await loadBackground(ctx)).text;
  const memory = previous ? extractSection(previous, MEMORY_SECTION) : null;
  if (!memory) return text;
  const [head, ...rest] = text.split("\n\n");
  return [head, memory, ...rest].filter(Boolean).join("\n\n");
}

/** 近况现状：条目、上次同步时刻、是否正在更新（请求已发、快照未到），加上背景文件的同步状态。 */
async function sharedStatus(ctx: Ctx) {
  const rows = await loadShared(ctx);
  const syncedAt = Number((await loadSetting(ctx, "shared_synced_at")) ?? 0) || null;
  const requestedAt = Number((await loadSetting(ctx, "shared_sync_requested_at")) ?? 0) || null;
  const background = await loadBackground(ctx);
  const syncing =
    requestedAt !== null &&
    (syncedAt === null || requestedAt > syncedAt) &&
    Date.now() - requestedAt < SHARED_SYNC_WINDOW;
  return {
    items: rows.map(toSharedItem),
    lastSyncedAt: syncedAt ? new Date(syncedAt).toISOString() : null,
    syncing,
    requestedAt,
    backgroundSyncedAt: background.text && background.syncedAt ? new Date(background.syncedAt).toISOString() : null,
    backgroundSections: background.text ? backgroundSections(background.text) : [],
    backgroundChars: background.text?.length ?? 0,
    // 存量背景还没有哈希键时现算，调度脚本第一趟就能预比。
    backgroundHash: background.text
      ? ((await loadSetting(ctx, "background_file_hash")) ?? (await backgroundHash(background.text)))
      : null,
    backgroundCoreChars: (await loadSetting(ctx, "background_core"))?.length ?? 0,
    backgroundIndexChars: (await loadSetting(ctx, "background_index"))?.length ?? 0,
  };
}

/**
 * 声音偏好存 settings：sound_enabled 为 "1"/"0"，没存过为 null，
 * 页面用本地记录或默认开，并把选择存回来——下次进入默认上次的
 * 选择，换设备也一样。
 */
async function loadSoundEnabled(ctx: Ctx): Promise<boolean | null> {
  const value = await loadSetting(ctx, "sound_enabled");
  return value === null ? null : value === "1";
}

/** 一句语音的缓存指纹：音色+语言+文本，换音色自然不串缓存。 */
async function voiceHash(voice: { id: string; language: string }, text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${voice.id}\n${voice.language}\n${text}`),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * 只合成角色真说过的话：文本必须出现在最近的回复/开场句子里
 * （或档案开场白、兜底句），不把这个动作变成通用朗读器。
 */
async function knownSpeechTexts(ctx: Ctx): Promise<Set<string>> {
  const db = ctx.db<typeof schema>();
  const [turnRows, openingRows, { sections }] = await Promise.all([
    db.select().from(schema.turns).orderBy(desc(schema.turns.id)).limit(160),
    db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(40),
    loadArchive(ctx),
  ]);
  const texts = new Set<string>([pack.fallbackGreeting, archiveGreeting(sections)]);
  for (const row of [...turnRows, ...openingRows]) {
    for (const seg of parseSegments(row.segments) ?? []) texts.add(seg.text);
  }
  return texts;
}

/**
 * 这段文本是不是角色真说过的话：整句命中，或是某句按标点切出的
 * 一片（页面长句分片合成，片是原句的子串）。太短的碎片不认，
 * 免得拼出通用朗读器。
 */
function isKnownSpeech(known: Set<string>, text: string): boolean {
  if (known.has(text)) return true;
  if (text.length < 4) return false;
  for (const sentence of known) if (sentence.includes(text)) return true;
  return false;
}

type SpeechClip = {
  url: string | null;
  /** 是否命中缓存（没真合成）。 */
  cached: boolean;
  /** 真合成（特权通道）花了多久；命中缓存为 0。语音耗时打点用。 */
  synthMs: number;
  /** 这一片在服务端总共花了多久（查缓存+合成+存）。 */
  totalMs: number;
};

/** 一片的语音地址：缓存有就直接给，没有就合成、存 blobs、记缓存。 */
async function speechUrl(ctx: Ctx, text: string): Promise<SpeechClip> {
  const startedAt = Date.now();
  const voice = pack.voice;
  if (!voice) return { url: null, cached: false, synthMs: 0, totalMs: 0 };
  const db = ctx.db<typeof schema>();
  const hash = await voiceHash(voice, text);
  const [cached] = await db
    .select()
    .from(schema.voiceCache)
    .where(eq(schema.voiceCache.textHash, hash))
    .limit(1);
  if (cached)
    return {
      url: await ctx.blobs.getUrl(cached.blobKey),
      cached: true,
      synthMs: 0,
      totalMs: Date.now() - startedAt,
    };
  const synthStartedAt = Date.now();
  const { audioBase64, contentType } = await ctx.executePrivileged(privileged.synthesizeSpeech, {
    text,
    voiceId: voice.id,
    language: voice.language,
  });
  const synthMs = Date.now() - synthStartedAt;
  const bytes = Uint8Array.from(atob(audioBase64), (ch) => ch.charCodeAt(0));
  const blobKey = `voice/${hash}.mp3`;
  await ctx.blobs.put(blobKey, bytes, { contentType });
  await db
    .insert(schema.voiceCache)
    .values({ textHash: hash, text, blobKey, createdAt: new Date() })
    .onConflictDoNothing();
  return {
    url: await ctx.blobs.getUrl(blobKey),
    cached: false,
    synthMs,
    totalMs: Date.now() - startedAt,
  };
}

export const Actions = {
  getState: defineAction({
    description: "返回最近的对话记录，供页面打开时显示。",
    request: z.object({}),
    response: z.object({
      turns: z.array(turnSchema),
      /** 最近这批之前还有没有更早的轮次或调整标记（「聊过的话」顶部往前翻页的入口显不显示）。 */
      hasOlderTurns: z.boolean(),
      /** 这批轮次时间窗口内的手动调整标记，与轮次同一时间线显示。 */
      adjustments: z.array(adjustmentMarkerSchema),
      character: z.object({ name: z.string(), greeting: z.string() }),
      latestOpening: openingSchema.nullable(),
      /** 上次的声音选择；还没选过为 null，页面用本地记录或默认开。 */
      soundEnabled: z.boolean().nullable(),
      /** 还没闭合的留话串（信件式呈现）；没有为 null。 */
      letter: letterSchema.nullable(),
      /** 比较线读数（懒衰减后）：在场档本地检查认它，不另发请求。 */
      desireLine: z.object({ desire: z.number(), restraint: z.number() }),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.turns).orderBy(desc(schema.turns.createdAt), desc(schema.turns.id)).limit(40);
      const openings = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(5);
      const { sections } = await loadArchive(ctx);
      const latestOpening = openings.find((o) => o.segments);
      const oldestShown = rows.reduce<number | null>(
        (min, row) => (min === null || row.id < min ? row.id : min),
        null,
      );
      const oldestAt = rows.reduce<number | null>(
        (min, row) => (min === null || row.createdAt.getTime() < min ? row.createdAt.getTime() : min),
        null,
      );
      const [older] =
        oldestShown === null
          ? []
          : await db
              .select({ id: schema.turns.id })
              .from(schema.turns)
              .where(lt(schema.turns.id, oldestShown))
              .limit(1);
      const adjustments = await loadAdjustmentMarkers(ctx, { fromMs: oldestAt, beforeMs: null });
      const olderAdjustment =
        oldestAt === null
          ? false
          : (await loadDesireAdjustments(ctx)).some((a) => a.adjustedAt < oldestAt);
      const desire = await desireForPrompt(ctx);
      const { thread } = await letterPresentation(ctx);
      return {
        turns: rows.reverse().map(toTurn),
        hasOlderTurns: older !== undefined || olderAdjustment,
        adjustments,
        character: { name: archiveName(sections), greeting: archiveGreeting(sections) },
        latestOpening: latestOpening ? toOpening(latestOpening) : null,
        soundEnabled: await loadSoundEnabled(ctx),
        letter: thread ? toLetter(thread) : null,
        desireLine: { desire: desire.desire, restraint: desire.restraint },
      };
    },
  }),

  getOlderTurns: defineAction({
    description:
      "「聊过的话」往前翻页：按轮次 id 游标取 beforeTurnId 之前的一页更早轮次（开场轮同样在内），hasMore 表示这一页之前还有更早的；这一页时间窗口内的手动调整标记一并返回、与轮次同一时间线，翻到最早时最早轮次之前的标记也带出来。翻出来的轮次与最近轮次同待遇，重播、删除走同一通路。",
    request: z.object({
      beforeTurnId: z.number().int().min(1),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    response: z.object({
      turns: z.array(turnSchema),
      adjustments: z.array(adjustmentMarkerSchema),
      hasMore: z.boolean(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const limit = args.limit ?? 40;
      // 多取一轮探 hasMore，游标只认 id：删掉已加载范围里的
      // 轮次不影响下一页的起点，不重不漏。调整标记按时刻切
      // 窗口：[本页最早轮次时刻, 游标轮次时刻)，与 getState
      // 的窗口半开衔接；翻到最早（hasMore 为假）下界放开，
      // 最早轮次之前的标记一并带出，不漏在时间线外。
      const [cursor] = await db
        .select({ createdAt: schema.turns.createdAt })
        .from(schema.turns)
        .where(eq(schema.turns.id, args.beforeTurnId))
        .limit(1);
      const rows = await db
        .select()
        .from(schema.turns)
        .where(lt(schema.turns.id, args.beforeTurnId))
        .orderBy(desc(schema.turns.id))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const hasMore = rows.length > limit;
      const pageOldestAt = page.reduce<number | null>(
        (min, row) => (min === null || row.createdAt.getTime() < min ? row.createdAt.getTime() : min),
        null,
      );
      const adjustments = await loadAdjustmentMarkers(ctx, {
        fromMs: hasMore ? pageOldestAt : null,
        beforeMs: cursor ? cursor.createdAt.getTime() : null,
      });
      return {
        turns: page.reverse().map(toTurn),
        adjustments,
        hasMore,
      };
    },
  }),

  talk: defineAction({
    description: `保存用户对${character.name}说的话，并请 Muse 的 agent 以${character.name}的身份回复；文字回复通过 saveReply 送回。连续对话：第一段立刻派（dispatchKind 为 first，texts 是这一轮到目前为止的全部段落，text 为第一段）；她响应播放时把原请求与积压合并重发（merge，带 turnId 与她已说出口的 priorResponses，同一轮记录更新、气泡编号从 seqStart 接着排）；正式回复播放时用户开口打断也立刻合并派发，被打断的回复只有实际呈现的部分进 priorResponses，没播的尾巴走 interrupted 标明他没听见，短应答播放时不打断；短应答播完用户没再输入时发 stopped（用户停下来了）。每次派发提示都带「如果用户的句子不全，可能话还没说完。如果你认为他还没说完想继续听，可以简短应答并带<我在听>标记」，由她自己判断。`,
    request: z.object({
      text: z.string().trim().min(1).max(500),
      texts: z.array(z.string().trim().min(1).max(500)).min(1).max(32).optional(),
      /** 连续对话同一轮的记录 id；合并重发/停下来了时带上，更新同一轮而不是新记一轮。 */
      turnId: z.number().int().optional(),
      dispatchKind: z.enum(["first", "merge", "stopped"]).optional(),
      /** 她这一轮已经说出口的应答（短应答在内），合并重发时带上，承接不重复。被打断的只含实际呈现的部分。 */
      priorResponses: z.array(z.string().max(2000)).max(16).optional(),
      /** 被用户开口打断的回复：spoken 是实际呈现过、他听见的部分，unheard 是没播到的尾巴、他没听见，提示里标明边界。 */
      interrupted: z
        .array(z.object({ spoken: z.string().max(2000), unheard: z.string().max(2000) }))
        .max(8)
        .optional(),
      /** 这次响应气泡的起始编号（一轮里接着之前的应答排）。 */
      seqStart: z.number().int().min(1).max(60).optional(),
      /** 已经发过一次「用户停下来了」她还带标记应答，这次请她正式回复。 */
      stoppedAgain: z.boolean().optional(),
      hour: localTimeFields.hour.optional(),
      minute: localTimeFields.minute.optional(),
      year: localTimeFields.year,
      month: localTimeFields.month,
      day: localTimeFields.day,
      weekday: localTimeFields.weekday,
      timezone: localTimeFields.timezone,
    }),
    response: z.object({ turn: turnSchema }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const memories = await db.select().from(schema.memories).orderBy(asc(schema.memories.id)).limit(MEMORY_LIMIT);
      const texts = args.texts?.length ? args.texts : [args.text];
      const dispatchKind = args.dispatchKind ?? "first";
      // 他开口了：lastSeenAt 刷新，读过没回的冷却清掉。留话串
      // （他上次开口之后她留的）带进提示——她知道话悬了多久、
      // 他读到哪条；还没闭合的串随这次回话闭合进历史，提炼
      // 检查点在闭合时查一次（未读串挡住开场的日子不断档）。
      await touchPresence(ctx, args.timezone);
      const proactive = await loadProactiveState(ctx);
      if (proactive.cooldownUntil !== null)
        await saveProactiveState(ctx, { ...proactive, cooldownUntil: null });
      const [lastUserBefore] = await db
        .select({ createdAt: schema.turns.createdAt })
        .from(schema.turns)
        .where(eq(schema.turns.kind, "turn"))
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(1);
      const threadNotes = await latestNoteThreadSince(
        ctx,
        lastUserBefore?.createdAt.getTime() ?? 0,
      );
      const noteThread: NoteThreadContext | null = threadNotes?.length
        ? {
            notes: threadNotes.map((note) => ({
              text: (parseSegments(note.segments) ?? []).map((seg) => seg.text).join(""),
              atLabel: noteAtLabel(note.createdAt, args.timezone),
              read: note.readAt !== null,
            })),
            suspendedLabel: durationLabel(threadNotes[0]?.createdAt.getTime() ?? Date.now()),
          }
        : null;
      const openThread = threadNotes?.some((note) => note.closedAt === null)
        ? threadNotes
        : null;
      if (openThread) await closeNoteThread(ctx, openThread);
      // 连续对话同一轮：合并重发/停下来了更新同一条记录（用户
      // 段落累积、她的短应答与正式回复都在这一轮里），历史上下文
      // 不重复带这一轮本身——这次的话和她已说出口的应答在提示的
      // 「这次对方说的话」里完整呈现。这一轮已被删掉就不再派。
      let row: TurnRow | undefined;
      if (args.turnId !== undefined && dispatchKind !== "first") {
        const [existing] = await db.select().from(schema.turns).where(eq(schema.turns.id, args.turnId)).limit(1);
        if (!existing || existing.kind === "opening") throw new Error("这一轮已经不在了");
        const [updated] = await db
          .update(schema.turns)
          .set({ userText: texts.join("\n"), error: null })
          .where(eq(schema.turns.id, existing.id))
          .returning();
        row = updated ?? existing;
      } else {
        const [inserted] = await db
          .insert(schema.turns)
          .values({ userText: texts.join("\n"), createdAt: new Date() })
          .returning();
        row = inserted;
      }
      if (!row) throw new Error("这句话没能保存下来");
      const turnRow = row;
      // 用户已往下聊：此前在途的决策门判定/核验作废（记
      // expired 留痕），过期补条不串到这一轮后面。
      await expirePendingGateChecks(ctx).catch(() => {});
      // 常驻历史：还没提炼成概要的全部轮次原文（通常是今天聊的，
      // 上午聊的到下午还在），不足 10 轮补已提炼尾巴，超预算
      // 中间省略标明；这一轮本身在「这次对方说的话」里，不进历史。
      const resident = await residentHistory(ctx, { timezone: args.timezone, excludeTurnId: turnRow.id });
      const [previousTurn] = await db
        .select()
        .from(schema.turns)
        .where(and(ne(schema.turns.id, turnRow.id), ne(schema.turns.kind, "note")))
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(1);
      const { sections } = await loadArchive(ctx);
      // 开场白本身就是历史里的一轮（kind 为 opening），已经在 history
      // 里，角色记得自己开场说了什么，回复自然接得上。
      const time: LocalTime | null =
        args.hour !== undefined && args.minute !== undefined
          ? {
              hour: args.hour,
              minute: args.minute,
              year: args.year,
              month: args.month,
              day: args.day,
              weekday: args.weekday,
              timezone: args.timezone,
            }
          : null;
      // 间隔从上一轮算：角色上一句说完（或对方上一句发出）的时刻。
      const previousAt = previousTurn?.repliedAt ?? previousTurn?.createdAt;
      const prompt = replyPrompt({
        turnId: turnRow.id,
        userText: texts.join("\n"),
        userTexts: texts,
        dispatch: {
          kind: dispatchKind,
          priorResponses: args.priorResponses ?? [],
          seqStart: args.seqStart ?? 1,
          stoppedAgain: args.stoppedAgain ?? false,
          interrupted: args.interrupted ?? [],
        },
        history: toHistoryEntries(resident),
        memories: memories.map((m) => m.text),
        context: await loadPromptContext(ctx, sections, args.timezone),
        archive: renderArchive(sections),
        name: archiveName(sections),
        time,
        timezone: args.timezone,
        lastInteraction: previousAt ? lastInteractionLabel(previousAt, args.timezone) : null,
        desire: await desireForPrompt(ctx, args.timezone),
        noteThread,
      });
      let dispatched = false;
      let error: string | null = null;
      try {
        const result = await ctx.agent.spawnTask(prompt, { expectsAction: "saveReply", allowParallel: true });
        dispatched = result.ok;
        if (!result.ok) error = pack.dispatchFailed;
      } catch (e) {
        error = errorText(e);
      }
      const [updated] = await db
        .update(schema.turns)
        .set({ dispatched: dispatched ? 1 : 0, error })
        .where(eq(schema.turns.id, turnRow.id))
        .returning();
      // 留话串刚随回话闭合：提炼检查点查一次（日期门在
      // maybeDispatchDistillation，失败不挡回复）。
      if (openThread) {
        const todayKey =
          args.year && args.month && args.day
            ? `${args.year}-${String(args.month).padStart(2, "0")}-${String(args.day).padStart(2, "0")}`
            : localDateKey(new Date(), args.timezone);
        await maybeDispatchDistillation(ctx, { timezone: args.timezone, todayKey }).catch(
          () => false,
        );
      }
      return { turn: toTurn(updated ?? turnRow) };
    },
  }),

  saveReply: defineAction({
    description: `Muse 的 agent 用这个动作送回${character.name}的文字回复，多条气泡协议：同一轮每条带 turnId 与 seq（一轮连说里短应答与正式回复接着编号，起始 seq 见派发提示），后面还有补条时 moreComing 为 true、末条为 false；segments 是一句一个 { emotion, text }，emotion 取 ${EMOTIONS.join("、")} 之一，text 为简体中文。简短应答带 <我在听> 标记时把标记写在句子里，服务端摘掉标记、只记在听标志，文字与语音都不带标记。同 turnId+seq 重试去重。正式回复末条气泡落下后服务端过决策门：没自判调取的，独立判断是否含历史断言，含则唤起慢系统后台核验补条（补条走同一动作带 gateSupplement，gateOutcome 记改口/补细节/没核到，补条不再过门；核验不占界面思考态，用户已发新一轮时过期补条被作废丢弃）。`,
    request: z.object({
      turnId: z.number().int(),
      seq: z.number().int().min(1).max(60).default(1),
      moreComing: z.boolean().default(false),
      segments: z.array(segmentSchema).min(1).max(8),
      /** 决策门核验任务补的气泡为 true（只有核验任务带，普通回复不带）。 */
      gateSupplement: z.boolean().optional(),
      gateOutcome: z.enum(["corrected", "detail", "notFound"]).optional(),
      ...desireSettlementFields,
    }),
    response: z.object({ ok: z.boolean(), seq: z.number(), moreComing: z.boolean(), bubbles: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const { segments, listening } = normalizeReply(args.segments);
      if (segments.length === 0) throw new Error("segments 里没有句子");
      const [turn] = await db.select().from(schema.turns).where(eq(schema.turns.id, args.turnId)).limit(1);
      if (!turn) throw new Error("这一轮不存在");
      const existing = parseBubbles(turn.bubbles) ?? [];
      const target: GateTarget = { kind: "turn", turnId: args.turnId, userText: turn.userText };
      // 决策门补条迟到：用户已发新一轮（判定已作废或已有更新
      // 轮次/气泡）就丢弃补条、记 expired 留痕，不串到新一轮
      // 后面冒充新回复。补条已落过的重试照常替换去重。
      if (
        args.gateSupplement &&
        !existing.some((bubble) => bubble.seq === args.seq && bubble.gate)
      ) {
        const check = parseGateChecks(turn.gateChecks).find((c) => c.seq === args.seq - 1);
        if (check?.outcome === "expired" || (await gateSuperseded(ctx, target, args.seq - 1))) {
          await updateGateOutcome(ctx, target, args.seq - 1, { outcome: "expired" }).catch(
            () => {},
          );
          if (!existing.at(-1)?.moreComing) await setGateMoreComing(ctx, target, false);
          return { ok: true, seq: args.seq, moreComing: false, bubbles: existing.length };
        }
      }
      const seq = args.seq;
      const bubbles = mergeBubble(turn.bubbles, turn.segments, {
        seq,
        moreComing: args.moreComing,
        ...(listening ? { listening: true } : {}),
        ...(args.gateSupplement ? { gate: true } : {}),
        segments,
      });
      // 决策门：正式回复末条气泡（非短应答、非决策门补条）才
      // 过门。judge 时行级 moreComing 先暂留 1（gatePending），
      // 快段照常先播、本轮界面完成，判定与核验后台跑。
      const plan =
        !args.moreComing && !listening && !args.gateSupplement
          ? gatePlan(bubbles, seq, parseGateChecks(turn.gateChecks))
          : "skip";
      let moreComing = plan === "judge" ? true : (bubbles.at(-1)?.moreComing ?? false);
      await db
        .update(schema.turns)
        .set({
          segments: JSON.stringify(bubbles.flatMap((b) => b.segments)),
          bubbles: JSON.stringify(bubbles),
          moreComing: moreComing ? 1 : 0,
          repliedAt: new Date(),
          error: null,
        })
        .where(eq(schema.turns.id, args.turnId));
      // 欲望张力结算只认正式回复的末条气泡：短应答（在听标记）和
      // 后面还有补条的气泡不记账，一轮一次、重试幂等。决策门补
      // 条不重复结算（key 去重，快段末条已记过）。
      if (!args.moreComing && !listening) {
        await settleDesireFromBubble(ctx, args, { kind: "turn", turnId: args.turnId });
      }
      if (args.gateSupplement) {
        await updateGateOutcome(ctx, target, args.seq - 1, {
          outcome: "supplemented",
          supplementSeq: seq,
          supplementKind: args.gateOutcome ?? "corrected",
        }).catch(() => {});
      } else if (plan !== "skip") {
        moreComing = await runDecisionGate(
          ctx,
          target,
          plan,
          seq,
          segments.map((s) => s.text).join(""),
        );
      }
      return { ok: true, seq, moreComing, bubbles: bubbles.length };
    },
  }),

  getTurn: defineAction({
    description: "返回某一轮对话的当前状态，页面等回复时轮询它。",
    request: z.object({ turnId: z.number().int() }),
    response: z.object({ turn: turnSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.turns).where(eq(schema.turns.id, args.turnId)).limit(1);
      return { turn: row ? toTurn(row) : null };
    },
  }),

  startOpening: defineAction({
    description: pack.startOpeningDescription,
    request: z.object(localTimeFields),
    response: z.object({
      opening: openingSchema.nullable(),
      /** 信件式呈现的留话串；与开场并行，有留话不压开场。 */
      letter: letterSchema.nullable(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // 他进来了：进门时刻与时区记下（唤起后回来复核认它；
      // 心跳在场判定认上次聊天，进门不算聊天）。
      await touchPresence(ctx, args.timezone);
      // 留话与开场两条线并行：留话串信件式呈现，开场照原机
      // 制判定（间隔/时段），满足就生成、排队等留话气泡渐隐
      // 走完才播放。已生成还没播的排队开场（刷新回来）原样
      // 交回继续排队，不重复生成；她已经当面开过口（开场播
      // 过在留话之后）留话串不再呈现，见 letterPresentation。
      const { thread, queuedOpening } = await letterPresentation(ctx);
      const letter = thread ? toLetter(thread) : null;
      const [latest] = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(1);
      // 上一次开场还在生成中就接着等它，不重复派任务（页面重载、双开时）。
      if (latest && !latest.segments && latest.dispatched === 1 && Date.now() - latest.createdAt.getTime() < 180_000) {
        return { opening: toOpening(latest), letter };
      }
      if (queuedOpening) return { opening: toOpening(queuedOpening), letter };
      const history = await db.select().from(schema.turns).orderBy(desc(schema.turns.createdAt), desc(schema.turns.id)).limit(HISTORY_TURNS);
      const memories = await db.select().from(schema.memories).orderBy(asc(schema.memories.id)).limit(MEMORY_LIMIT);
      const openingRows = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(6);
      const previousOpenings = openingRows
        .filter((o) => o.segments)
        .slice(0, 3)
        .map((o) => (parseSegments(o.segments) ?? []).map((seg) => seg.text).join(""));
      // 活动时间分开记：留话与心跳结算不算互动，开场间隔只认
      // 他真正在场的时间（用户轮次与开场）。
      const lastTurn = history.find((row) => row.kind !== "note");
      const lastActivity = [
        lastTurn?.repliedAt,
        lastTurn?.createdAt,
        openingRows[0]?.repliedAt,
        openingRows[0]?.createdAt,
      ]
        .filter((d): d is Date => !!d)
        .sort((a, b) => b.getTime() - a.getTime())[0];

      // 不是每次进入都重新开口：距上次互动不到 30 分钟（包括上次
      // 开场还没被回应的这段时间）直接回到上次对话状态，重播角色
      // 最后一轮。首次进入、间隔超过 30 分钟、或跨日期/时段明显
      // 变化时现生成新开场——上次开场没被回应也一样，久别重逢
      // 角色会重新开口，而不是把旧开场一直留着。
      const [lastSpokenOpening] = await db
        .select()
        .from(schema.openings)
        .where(isNotNull(schema.openings.segments))
        .orderBy(desc(schema.openings.id))
        .limit(1);
      const [lastUserTurn] = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.kind, "turn"))
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(1);
      const awaitingReply =
        lastSpokenOpening &&
        (!lastUserTurn || lastUserTurn.createdAt.getTime() <= lastSpokenOpening.createdAt.getTime());
      // 30 分钟内不另生成：刚聊过不久，或角色刚开口在等回应
      // （哪怕这期间跨了时段，也不叠加第二段）。超过 30 分钟
      // 后未回应不再拦截，久别重逢角色重新开口。
      if (
        lastActivity &&
        Date.now() - lastActivity.getTime() < OPENING_GAP &&
        (awaitingReply || !periodJumped(lastActivity, args))
      ) {
        return { opening: null, letter };
      }
      // 新开场生成：此前在途的决策门核验过期作废，不串到开场后面。
      await expirePendingGateChecks(ctx).catch(() => {});
      const [row] = await db
        .insert(schema.openings)
        .values({
          createdAt: new Date(),
          localHour: args.hour,
          localMinute: args.minute,
          timezone: args.timezone ?? null,
        })
        .returning();
      if (!row) throw new Error("开场没能开始");
      const { sections } = await loadArchive(ctx);
      // 常驻历史同回复：未提炼轮次全部原文。这次开场先靠常驻
      // 原文接话（昨天的还没提炼成卡），提炼在开场派发后触发，
      // 卡片落地后后续回复带上索引。
      const resident = await residentHistory(ctx, { timezone: args.timezone });
      const prompt = openingPrompt({
        openingId: row.id,
        history: toHistoryEntries(resident),
        memories: memories.map((m) => m.text),
        context: await loadPromptContext(ctx, sections, args.timezone),
        archive: renderArchive(sections),
        name: archiveName(sections),
        time: {
          hour: args.hour,
          minute: args.minute,
          year: args.year,
          month: args.month,
          day: args.day,
          weekday: args.weekday,
          timezone: args.timezone,
        },
        lastInteraction:
          (history.length || memories.length) && lastActivity
            ? lastInteractionLabel(lastActivity, args.timezone)
            : null,
        previousOpenings,
        // 等待期间心跳已结算过：开场只报重逢，不重复报等待。
        absenceSettled: lastActivity
          ? (await loadAbsenceEvents(ctx)).some(
              (event) => event.settledAt > lastActivity.getTime(),
            )
          : false,
        desire: await desireForPrompt(ctx, args.timezone),
      });
      let dispatched = false;
      let error: string | null = null;
      try {
        const result = await ctx.agent.spawnTask(prompt, { expectsAction: "saveOpening", allowParallel: true });
        dispatched = result.ok;
        if (!result.ok) error = pack.dispatchFailed;
      } catch (e) {
        error = errorText(e);
      }
      const [updated] = await db
        .update(schema.openings)
        .set({ dispatched: dispatched ? 1 : 0, error })
        .where(eq(schema.openings.id, row.id))
        .returning();
      // 聊天历史提炼只在这里检查：已经越过 30 分钟早退、决定
      // 生成新开场了，才判断要不要派每日那一趟（日期门在
      // maybeDispatchDistillation）。提炼失败不挡开场。
      const todayKey =
        args.year && args.month && args.day
          ? `${args.year}-${String(args.month).padStart(2, "0")}-${String(args.day).padStart(2, "0")}`
          : localDateKey(new Date(), args.timezone);
      await maybeDispatchDistillation(ctx, { timezone: args.timezone, todayKey }).catch(() => false);
      return { opening: toOpening(updated ?? row), letter };
    },
  }),

  saveOpening: defineAction({
    description: `Muse 的 agent 用这个动作送回${character.name}这次进入时先说的开场，多条气泡协议同 saveReply：每条带 openingId 与 seq，后面还有补条时 moreComing 为 true、末条为 false；segments 是一句一个 { emotion, text }，emotion 取 ${EMOTIONS.join("、")} 之一，text 为简体中文。开场末条气泡同样过决策门：没自判调取的，独立判断是否含历史断言，含则唤起慢系统后台核验补条（补条带 gateSupplement，不再过门；核验不占界面思考态，用户已开口时过期补条被作废丢弃）。`,
    request: z.object({
      openingId: z.number().int(),
      seq: z.number().int().min(1).max(6).default(1),
      moreComing: z.boolean().default(false),
      segments: z.array(segmentSchema).min(1).max(8),
      /** 决策门核验任务补的气泡为 true（只有核验任务带，普通开场不带）。 */
      gateSupplement: z.boolean().optional(),
      gateOutcome: z.enum(["corrected", "detail", "notFound"]).optional(),
      ...desireSettlementFields,
    }),
    response: z.object({ ok: z.boolean(), seq: z.number(), moreComing: z.boolean(), bubbles: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      // 开场不带在听标记；万一带了也摘掉，不显示、不念。
      const { segments } = normalizeReply(args.segments);
      if (segments.length === 0) throw new Error("segments 里没有句子");
      const [opening] = await db
        .select()
        .from(schema.openings)
        .where(eq(schema.openings.id, args.openingId))
        .limit(1);
      if (!opening) throw new Error("这次开场不存在");
      const existing = parseBubbles(opening.bubbles) ?? [];
      const target: GateTarget = { kind: "opening", openingId: args.openingId, userText: "" };
      // 开场决策门补条迟到同 saveReply：用户已开口就丢弃、记
      // expired，不串到新一轮后面；已落过的重试照常去重。
      if (
        args.gateSupplement &&
        !existing.some((bubble) => bubble.seq === args.seq && bubble.gate)
      ) {
        const check = parseGateChecks(opening.gateChecks).find((c) => c.seq === args.seq - 1);
        if (check?.outcome === "expired" || (await gateSuperseded(ctx, target, args.seq - 1))) {
          await updateGateOutcome(ctx, target, args.seq - 1, { outcome: "expired" }).catch(
            () => {},
          );
          if (!existing.at(-1)?.moreComing) await setGateMoreComing(ctx, target, false);
          return { ok: true, seq: args.seq, moreComing: false, bubbles: existing.length };
        }
      }
      const seq = args.seq;
      const bubbles = mergeBubble(opening.bubbles, opening.segments, {
        seq,
        moreComing: args.moreComing,
        ...(args.gateSupplement ? { gate: true } : {}),
        segments,
      });
      const flat = bubbles.flatMap((b) => b.segments);
      // 决策门同 saveReply：开场末条气泡没自判调取就独立判断，
      // judge 时行级 moreComing 暂留 1（gatePending），判定与
      // 核验后台跑、不占思考态。
      const plan =
        !args.moreComing && !args.gateSupplement
          ? gatePlan(bubbles, seq, parseGateChecks(opening.gateChecks))
          : "skip";
      let moreComing = plan === "judge" ? true : (bubbles.at(-1)?.moreComing ?? false);
      const repliedAt = new Date();
      await db
        .update(schema.openings)
        .set({
          segments: JSON.stringify(flat),
          bubbles: JSON.stringify(bubbles),
          moreComing: moreComing ? 1 : 0,
          repliedAt,
          error: null,
        })
        .where(eq(schema.openings.id, args.openingId));
      // 开场白是角色说的话，记成正式一轮进对话历史：历史面板能看能
      // 重播，后续回复的上下文也包含它。openingId 唯一，同一开场
      // 多条气泡逐条更新同一轮，不重记。createdAt 用开场开始的
      // 时刻，排在用户随后说的话前面。
      await db
        .insert(schema.turns)
        .values({
          kind: "opening",
          openingId: opening.id,
          userText: "",
          createdAt: opening.createdAt,
          dispatched: 1,
          segments: JSON.stringify(flat),
          bubbles: JSON.stringify(bubbles),
          moreComing: moreComing ? 1 : 0,
          repliedAt,
        })
        .onConflictDoUpdate({
          target: schema.turns.openingId,
          set: {
            segments: JSON.stringify(flat),
            bubbles: JSON.stringify(bubbles),
            moreComing: moreComing ? 1 : 0,
            repliedAt,
            error: null,
          },
        });
      // 欲望张力结算只认开场的末条气泡，一次开场一次、重试幂等。
      // 决策门补条不重复结算（key 去重）。
      if (!args.moreComing) {
        await settleDesireFromBubble(ctx, args, { kind: "opening", openingId: args.openingId });
      }
      if (args.gateSupplement) {
        await updateGateOutcome(ctx, target, args.seq - 1, {
          outcome: "supplemented",
          supplementSeq: seq,
          supplementKind: args.gateOutcome ?? "corrected",
        }).catch(() => {});
      } else if (plan !== "skip") {
        moreComing = await runDecisionGate(
          ctx,
          target,
          plan,
          seq,
          segments.map((s) => s.text).join(""),
        );
      }
      return { ok: true, seq, moreComing, bubbles: bubbles.length };
    },
  }),

  finishGateCheck: defineAction({
    description: `决策门核验任务的收尾动作：核完${character.name}刚出口那段话里的历史断言后调用，turnId（回复）与 openingId（开场）二选一，seq 是被核的那条气泡编号，outcome 记核验结果——confirmed 核对无误不补条，notFound 没核到也不补条，supplemented 已补条（补条本身走 saveReply/saveOpening 带 gateSupplement）。核验是后台事、界面不显示等待；用户已发新一轮作废的记录不被收尾复活。普通回复不要调用这个动作。`,
    request: z.object({
      turnId: z.number().int().optional(),
      openingId: z.number().int().optional(),
      seq: z.number().int().min(1).max(60),
      outcome: z.enum(["confirmed", "notFound", "supplemented"]),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      if ((args.turnId === undefined) === (args.openingId === undefined)) {
        throw new Error("turnId 与 openingId 二选一");
      }
      const target: GateTarget =
        args.turnId !== undefined
          ? { kind: "turn", turnId: args.turnId, userText: "" }
          : { kind: "opening", openingId: args.openingId as number, userText: "" };
      const recorded = await updateGateOutcome(ctx, target, args.seq, { outcome: args.outcome });
      // 清行级等待标志：末条气泡本身还标着后面有补条（更新的
      // 自判补条在途）时不清，免得截断那条通路的等待。
      const db = ctx.db<typeof schema>();
      let bubbles: Bubble[] = [];
      if (target.kind === "turn") {
        const [row] = await db
          .select({ bubbles: schema.turns.bubbles })
          .from(schema.turns)
          .where(eq(schema.turns.id, target.turnId))
          .limit(1);
        bubbles = parseBubbles(row?.bubbles ?? null) ?? [];
      } else {
        const [row] = await db
          .select({ bubbles: schema.openings.bubbles })
          .from(schema.openings)
          .where(eq(schema.openings.id, target.openingId))
          .limit(1);
        bubbles = parseBubbles(row?.bubbles ?? null) ?? [];
      }
      if (!bubbles.at(-1)?.moreComing) await setGateMoreComing(ctx, target, false);
      return { ok: recorded };
    },
  }),

  getOpening: defineAction({
    description: `返回某次开场的当前状态，页面等${character.pronoun}开口时轮询它。`,
    request: z.object({ openingId: z.number().int() }),
    response: z.object({ opening: openingSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.select().from(schema.openings).where(eq(schema.openings.id, args.openingId)).limit(1);
      return { opening: row ? toOpening(row) : null };
    },
  }),

  markOpeningPlayed: defineAction({
    description: `开场真正开始呈现时页面调用，落 played_at：有未读留话时开场排队等留话气泡渐隐完才播放，播过之后留话串不再信件式呈现、刷新不重播开场；还没播的排队开场刷新回来继续排队、不重复生成。重复调用只认第一次。`,
    request: z.object({ openingId: z.number().int().min(1) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db
        .update(schema.openings)
        .set({ playedAt: new Date() })
        .where(
          and(
            eq(schema.openings.id, args.openingId),
            sql`${schema.openings.playedAt} IS NULL`,
          ),
        );
      return { ok: true };
    },
  }),

  proactiveHeartbeat: defineAction({
    description: `主动留话的服务端心跳（不在场档，平台定时每 30 分钟触发）：纯代码检查、零模型调用，便宜闸门先行——距上次真聊天（他发话的轮次，进门/刷新/开场不算）不到 30 分钟算在场、夜里静默、当日留话已满、冷却中、唤起间隔或每日唤起上限，任一成立直接结束；渴望离自我调节还远、背景无新信息、时段未变时也不唤起。只有可能开口时才唤起 Muse 的 agent 一趟（内在结算＋留言判断＋生成，saveProactiveNote 落库），不调背景原文、不跑决策门。返回判定与原因供验收，absentMinutes 按距上次聊天算，不带对话内容。`,
    request: z.object({}),
    response: z.object({
      decision: z.enum(["gated", "woke"]),
      reason: z.string(),
      absentMinutes: z.number().nullable(),
      desire: z.number(),
      restraint: z.number(),
      notesToday: z.number(),
      wakesToday: z.number(),
    }),
    async handler(ctx) {
      const now = Date.now();
      const state = await loadProactiveState(ctx);
      const desire = await desireForPrompt(ctx);
      const timezone = state.timezone ?? desire.timezone ?? undefined;
      const local = timezone ? localParts(new Date(now), timezone) : null;
      const chatAt = await lastChatAt(ctx);
      const notesToday = await notesTodayCount(ctx, timezone ?? null);
      const background = await loadBackground(ctx);
      const sharedSyncedAt = Number((await loadSetting(ctx, "shared_synced_at")) ?? 0) || null;
      const backgroundSyncedAt =
        Math.max(background.syncedAt ?? 0, sharedSyncedAt ?? 0) || null;
      const decision = decideHeartbeat({
        now,
        lastChatAt: chatAt,
        localHour: local?.hour ?? null,
        localDateKey: local?.dateKey ?? null,
        desire: desire.desire,
        restraint: desire.restraint,
        threshold: desire.threshold,
        notesToday,
        backgroundSyncedAt,
        state,
      });
      const wakesToday =
        local && state.wakeDayKey === local.dateKey ? state.wakeCount : 0;
      const diagnostics = {
        absentMinutes: chatAt === null ? null : Math.round((now - chatAt) / 60_000),
        desire: Math.round(desire.desire),
        restraint: Math.round(desire.restraint),
        notesToday,
        wakesToday,
      };
      if (!decision.wake) {
        await saveProactiveState(ctx, { ...state, lastHeartbeatAt: now });
        return { decision: "gated" as const, reason: decision.reason, ...diagnostics };
      }
      // 唤起：一趟调用结算＋判断＋生成。常驻核心与近况在提示
      // 里，背景原文不调、决策门不跑；未读串原文与时间全带。
      const db = ctx.db<typeof schema>();
      const wakeId = `w${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const { sections } = await loadArchive(ctx);
      const memories = await db
        .select()
        .from(schema.memories)
        .orderBy(asc(schema.memories.id))
        .limit(MEMORY_LIMIT);
      const tail = await db
        .select()
        .from(schema.turns)
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(6);
      const thread = await openNoteThread(ctx);
      const prompt = proactivePrompt({
        wakeId,
        history: tail.reverse().map((row) => ({
          userText: row.userText,
          segments: parseSegments(row.segments),
          kind: row.kind,
          at: row.createdAt,
        })),
        memories: memories.map((m) => m.text),
        context: await loadPromptContext(ctx, sections, timezone),
        archive: renderArchive(sections),
        name: archiveName(sections),
        time: {
          hour: local?.hour ?? new Date(now).getUTCHours(),
          minute: local?.minute ?? new Date(now).getUTCMinutes(),
          timezone,
        },
        lastInteraction: chatAt ? lastInteractionLabel(new Date(chatAt), timezone) : null,
        absentLabel: chatAt ? durationLabel(chatAt, now) : "一阵子",
        unreadThread: thread
          ? {
              notes: thread.map((note) => ({
                text: (parseSegments(note.segments) ?? []).map((seg) => seg.text).join(""),
                atLabel: noteAtLabel(note.createdAt, timezone),
              })),
            }
          : null,
        backgroundNew:
          backgroundSyncedAt !== null &&
          (state.lastWakeBackgroundSyncedAt === null ||
            backgroundSyncedAt > state.lastWakeBackgroundSyncedAt),
        desire,
      });
      let dispatched = false;
      try {
        const result = await ctx.agent.spawnTask(prompt, {
          expectsAction: "saveProactiveNote",
          allowParallel: true,
        });
        dispatched = result.ok;
      } catch {
        dispatched = false;
      }
      await saveProactiveState(ctx, {
        ...state,
        lastHeartbeatAt: now,
        lastWakeAt: now,
        wakeDayKey: local?.dateKey ?? state.wakeDayKey,
        wakeCount: wakesToday + 1,
        pendingWakeId: dispatched ? wakeId : null,
        pendingWakeAt: dispatched ? now : null,
        lastWakeOutcome: dispatched ? state.lastWakeOutcome : "failed",
        lastWakeBackgroundSyncedAt: backgroundSyncedAt,
        lastWakePhase: local ? phaseOfHour(local.hour) : state.lastWakePhase,
      });
      return {
        decision: dispatched ? ("woke" as const) : ("gated" as const),
        reason: dispatched ? decision.reason : "dispatch-failed",
        ...diagnostics,
        wakesToday: wakesToday + 1,
      };
    },
  }),

  saveProactiveNote: defineAction({
    description: `Muse 的 agent 用这个动作送回不在场唤起的结果：留话就带 segments（1～3 句，一句一个 { emotion, text }，emotion 取 ${EMOTIONS.join("、")} 之一），忍住不留就带 hold 为 true；两种都带结算字段（desireShift/restraintShift/pressureShift 小幅 −8〜8、defenseShift −3〜3、feeling 变了才填），结算入同一本账（不在场条目）。wakeId 认唤起、重试幂等。他已回来、夜里静默、条数已满或间隔未到时只结算不留言。旧留话不改不删，改口写在新话里。`,
    request: z.object({
      wakeId: z.string().min(1).max(64),
      hold: z.boolean().optional(),
      segments: z.array(segmentSchema).min(1).max(4).optional(),
      ...desireSettlementFields,
    }),
    response: z.object({
      ok: z.boolean(),
      noted: z.boolean(),
      reason: z.string(),
    }),
    async handler(ctx, args) {
      const now = Date.now();
      const existing = (await loadAbsenceEvents(ctx)).find(
        (event) => event.key === `absence:${args.wakeId}`,
      );
      if (existing)
        return { ok: true, noted: existing.noteTurnId != null, reason: "duplicate" };
      const state = await loadProactiveState(ctx);
      // wakeId 里带唤起时刻：任务迟到两小时内仍认，过期作废。
      const wakeMs = Number.parseInt(args.wakeId.slice(1).split("-")[0] ?? "", 36);
      if (!Number.isFinite(wakeMs) || now - wakeMs > 2 * 60 * 60_000)
        return { ok: false, noted: false, reason: "stale-wake" };
      const timezone = state.timezone ?? undefined;
      const local = timezone ? localParts(new Date(now), timezone) : null;
      // 落库复核认「唤起后他回来没」：进门/翻留话（lastSeenAt）
      // 或开口说话（上次聊天轮次）任一在唤起之后，都只结算。
      const chatAt = await lastChatAt(ctx);
      const seenAt = Math.max(state.lastSeenAt ?? 0, chatAt ?? 0) || null;
      const segments = args.hold || !args.segments ? [] : normalize(args.segments);
      const allowed =
        segments.length > 0
          ? noteAllowed({
              now,
              lastSeenAt: seenAt,
              wakeAt: wakeMs,
              localHour: local?.hour ?? null,
              notesToday: await notesTodayCount(ctx, timezone ?? null),
              lastNoteAt: state.lastNoteAt,
            })
          : { allowed: false, reason: args.hold ? "held" : "no-segments" };
      let noteTurnId: number | null = null;
      if (allowed.allowed) {
        const db = ctx.db<typeof schema>();
        const thread = await openNoteThread(ctx);
        const bubbles: Bubble[] = [{ seq: 1, moreComing: false, segments }];
        const [row] = await db
          .insert(schema.turns)
          .values({
            kind: "note",
            userText: "",
            createdAt: new Date(now),
            dispatched: 1,
            segments: JSON.stringify(segments),
            bubbles: JSON.stringify(bubbles),
            moreComing: 0,
            repliedAt: new Date(now),
            threadId: thread?.[0]?.threadId ?? null,
            noteEmotion: segments.at(-1)?.emotion ?? "neutral",
          })
          .returning();
        if (!row) throw new Error("留话没能保存下来");
        noteTurnId = row.id;
        if (!thread)
          await db
            .update(schema.turns)
            .set({ threadId: row.id })
            .where(eq(schema.turns.id, row.id));
      }
      const event = await settleAbsence(ctx, args, args.wakeId, noteTurnId);
      const snapshot = {
        desire: event.snapshot.desire,
        restraint: event.snapshot.restraint,
      };
      const fresh = await loadProactiveState(ctx);
      await saveProactiveState(ctx, {
        ...fresh,
        pendingWakeId: fresh.pendingWakeId === args.wakeId ? null : fresh.pendingWakeId,
        pendingWakeAt: fresh.pendingWakeId === args.wakeId ? null : fresh.pendingWakeAt,
        lastWakeOutcome: noteTurnId !== null ? "noted" : "held",
        lastWakeSnapshot: snapshot,
        ...(noteTurnId !== null
          ? { lastNoteAt: now, lastNoteSnapshot: snapshot }
          : {}),
      });
      return { ok: true, noted: noteTurnId !== null, reason: allowed.reason };
    },
  }),

  markNoteRead: defineAction({
    description: `他翻到一条留话读过时调用：落已读时刻；整串都读完就闭合进历史，读过没回的冷却拉长（下一串至少隔天，他回话即清），提炼检查点在闭合时查一次。返回还没闭合的串（闭合后为 null）。`,
    request: z.object({
      turnId: z.number().int().min(1),
      hour: localTimeFields.hour.optional(),
      minute: localTimeFields.minute.optional(),
      year: localTimeFields.year,
      month: localTimeFields.month,
      day: localTimeFields.day,
      weekday: localTimeFields.weekday,
      timezone: localTimeFields.timezone,
    }),
    response: z.object({ letter: letterSchema.nullable(), closed: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await touchPresence(ctx, args.timezone);
      const [note] = await db
        .select()
        .from(schema.turns)
        .where(and(eq(schema.turns.id, args.turnId), eq(schema.turns.kind, "note")))
        .limit(1);
      if (!note) return { letter: null, closed: false };
      if (!note.readAt)
        await db
          .update(schema.turns)
          .set({ readAt: new Date() })
          .where(eq(schema.turns.id, note.id));
      const thread = await openNoteThread(ctx);
      if (!thread) {
        const unanswered = await unansweredNoteThread(ctx);
        return { letter: unanswered ? toLetter(unanswered) : null, closed: true };
      }
      const allRead = thread.every(
        (row) => row.readAt !== null || row.id === note.id,
      );
      if (!allRead) return { letter: toLetter(thread), closed: false };
      await closeNoteThread(ctx, thread);
      const state = await loadProactiveState(ctx);
      await saveProactiveState(ctx, {
        ...state,
        cooldownUntil: nextLocalMidnight(Date.now(), args.timezone ?? state.timezone),
      });
      const todayKey =
        args.year && args.month && args.day
          ? `${args.year}-${String(args.month).padStart(2, "0")}-${String(args.day).padStart(2, "0")}`
          : localDateKey(new Date(), args.timezone);
      await maybeDispatchDistillation(ctx, { timezone: args.timezone, todayKey }).catch(
        () => false,
      );
      // 闭合了但他还没回话：信件呈现留着，他再回来字幕还在。
      const unanswered = await unansweredNoteThread(ctx);
      return { letter: unanswered ? toLetter(unanswered) : null, closed: true };
    },
  }),

  startInitiation: defineAction({
    description: `在场主动发起（心跳在场档）：页面本地检查全过（他沉默够久、没在输入/说话、${character.name}没在生成/播放、渴望超过自我调节）才调用；服务端复核比较线、沉默时长、发起冷却与留话呈现中不发起，成立就现生成一段当面先开口的话（走开场通路逐句播放），不成立返回 opening 为 null。一段沉默至多一次由页面记，发起后冷却由服务端记。`,
    request: z.object(localTimeFields),
    response: z.object({ opening: openingSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await touchPresence(ctx, args.timezone);
      const state = await loadProactiveState(ctx);
      const now = Date.now();
      if (await unansweredNoteThread(ctx)) return { opening: null };
      if (
        state.lastInitiationAt !== null &&
        now - state.lastInitiationAt < INITIATION_COOLDOWN_MS
      )
        return { opening: null };
      const desire = await desireForPrompt(ctx, args.timezone);
      if (desire.desire <= desire.restraint) return { opening: null };
      const [lastUser] = await db
        .select({ createdAt: schema.turns.createdAt })
        .from(schema.turns)
        .where(eq(schema.turns.kind, "turn"))
        .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
        .limit(1);
      const [lastOpening] = await db
        .select()
        .from(schema.openings)
        .orderBy(desc(schema.openings.id))
        .limit(1);
      const lastActivity = Math.max(
        lastUser?.createdAt.getTime() ?? 0,
        lastOpening?.repliedAt?.getTime() ?? lastOpening?.createdAt.getTime() ?? 0,
      );
      if (lastActivity && now - lastActivity < PRESENCE_SILENCE_MS)
        return { opening: null };
      if (lastOpening && !lastOpening.segments && lastOpening.dispatched === 1)
        return { opening: null };
      const [row] = await db
        .insert(schema.openings)
        .values({
          createdAt: new Date(),
          localHour: args.hour,
          localMinute: args.minute,
          timezone: args.timezone ?? null,
        })
        .returning();
      if (!row) throw new Error("发起没能开始");
      const { sections } = await loadArchive(ctx);
      const memories = await db
        .select()
        .from(schema.memories)
        .orderBy(asc(schema.memories.id))
        .limit(MEMORY_LIMIT);
      const openingRows = await db
        .select()
        .from(schema.openings)
        .orderBy(desc(schema.openings.id))
        .limit(6);
      const previousOpenings = openingRows
        .filter((o) => o.segments)
        .slice(0, 3)
        .map((o) => (parseSegments(o.segments) ?? []).map((seg) => seg.text).join(""));
      const resident = await residentHistory(ctx, { timezone: args.timezone });
      const prompt = openingPrompt({
        openingId: row.id,
        initiation: true,
        history: toHistoryEntries(resident),
        memories: memories.map((m) => m.text),
        context: await loadPromptContext(ctx, sections, args.timezone),
        archive: renderArchive(sections),
        name: archiveName(sections),
        time: {
          hour: args.hour,
          minute: args.minute,
          year: args.year,
          month: args.month,
          day: args.day,
          weekday: args.weekday,
          timezone: args.timezone,
        },
        lastInteraction: lastActivity
          ? lastInteractionLabel(new Date(lastActivity), args.timezone)
          : null,
        previousOpenings,
        desire,
      });
      let dispatched = false;
      let error: string | null = null;
      try {
        const result = await ctx.agent.spawnTask(prompt, {
          expectsAction: "saveOpening",
          allowParallel: true,
        });
        dispatched = result.ok;
        if (!result.ok) error = pack.dispatchFailed;
      } catch (e) {
        error = errorText(e);
      }
      const [updated] = await db
        .update(schema.openings)
        .set({ dispatched: dispatched ? 1 : 0, error })
        .where(eq(schema.openings.id, row.id))
        .returning();
      if (dispatched)
        await saveProactiveState(ctx, {
          ...(await loadProactiveState(ctx)),
          lastInitiationAt: now,
        });
      return { opening: dispatched ? toOpening(updated ?? row) : null };
    },
  }),

  getArchive: defineAction({
    description: `返回${character.name}当前生效的角色档案（按章节和字段分好），供设置里查看和编辑。`,
    request: z.object({}),
    response: archiveResponse,
    async handler(ctx) {
      const { sections, isDefault } = await loadArchive(ctx);
      return toArchiveResponse(sections, isDefault);
    },
  }),

  saveArchive: defineAction({
    description: `保存编辑后的角色档案（fields 是字段 id 到文本的对应），下一轮回复就按新档案来；不影响聊天记录和${character.pronoun}记住的事。`,
    request: z.object({ fields: z.record(z.string(), z.string().max(2000)) }),
    response: archiveResponse,
    async handler(ctx, args) {
      const known = new Set(DEFAULT_ARCHIVE.flatMap((s) => s.fields.map((f) => f.id)));
      const values: Record<string, string> = {};
      for (const [id, text] of Object.entries(args.fields)) {
        if (known.has(id)) values[id] = text;
      }
      if (Object.keys(values).length === 0) throw new Error("档案里没有可保存的字段");
      const db = ctx.db<typeof schema>();
      const value = JSON.stringify(values);
      await db
        .insert(schema.settings)
        .values({ key: "archive", value })
        .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      return toArchiveResponse(mergeArchive(values), false);
    },
  }),

  resetArchive: defineAction({
    description: `把角色档案恢复成默认档案；不影响聊天记录和${character.pronoun}记住的事。`,
    request: z.object({}),
    response: archiveResponse,
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.settings).where(eq(schema.settings.key, "archive"));
      return toArchiveResponse(DEFAULT_ARCHIVE, true);
    },
  }),

  fetchBackground: defineAction({
    description: `${character.name}聊天时按需调取背景与聊天原文（只读）：sections 按背景目录索引里的节标题取整节（可一次多节）；episodes 按概要索引里的片段号取概要加覆盖轮次原文（月卡/年卡展开到子卡，原文超预算截断并给 nextFromTurnId 续取，fromTurnId 指定续取起点）；keywords 先搜概要卡片（标题、概要、检索词），再搜整份背景与全部聊天原文，命中原文附所属片段号。常驻核心与概要索引里没有把握的旧决定、人物、项目、硬事实或具体数字日期，先自然接话再调这个核对、补一条；概要与原文有出入以原文为准。`,
    request: z.object({
      sections: z.array(z.string().trim().min(1).max(80)).max(6).optional(),
      keywords: z.array(z.string().trim().min(1).max(64)).max(6).optional(),
      /** 兼容旧调用：keywords 现在总是连全部聊天原文一起搜，这个开关不再改变行为。 */
      searchChat: z.boolean().optional(),
      /** 概要索引里的片段号，可一次多张。 */
      episodes: z.array(z.number().int().min(1)).max(6).optional(),
      /** 片段原文续取起点（上次返回的 nextFromTurnId）。 */
      fromTurnId: z.number().int().min(1).optional(),
    }),
    response: z.object({
      sections: z.array(z.object({ title: z.string(), text: z.string(), truncated: z.boolean() })),
      excerpts: z.array(z.object({ section: z.string(), keyword: z.string(), text: z.string() })),
      episodes: z.array(
        z.object({
          id: z.number(),
          level: z.number(),
          status: z.string(),
          /** stale 卡（源头变过、待重建）标题与概要不外露，为 null，只给剩余原文。 */
          title: z.string().nullable(),
          summary: z.string().nullable(),
          keywords: z.array(z.string()),
          openThreads: z.array(z.string()),
          fromTurnId: z.number(),
          toTurnId: z.number(),
          startedAt: z.string(),
          endedAt: z.string(),
          /** 月卡/年卡的子卡（stale 子卡只给 id 与状态）；天卡为空。 */
          children: z.array(
            z.object({
              id: z.number(),
              status: z.string(),
              title: z.string().nullable(),
              gist: z.string().nullable(),
              startedAt: z.string(),
              endedAt: z.string(),
            }),
          ),
          turns: z.array(
            z.object({ id: z.number(), at: z.string(), userText: z.string(), replyText: z.string() }),
          ),
          truncated: z.boolean(),
          nextFromTurnId: z.number().nullable(),
        }),
      ),
      /** keywords 命中的概要卡片，她再决定是否按片段号取原文。 */
      episodeMatches: z.array(
        z.object({
          id: z.number(),
          level: z.number(),
          title: z.string(),
          gist: z.string(),
          keyword: z.string(),
          startedAt: z.string(),
          endedAt: z.string(),
        }),
      ),
      chatMatches: z.array(
        z.object({
          turnId: z.number(),
          at: z.string(),
          userText: z.string(),
          replyText: z.string(),
          /** 命中轮次所属的天卡片段号；未提炼或卡片待重建时为 null。 */
          episodeId: z.number().nullable(),
        }),
      ),
      availableSections: z.array(z.string()),
      notFound: z.array(z.string()),
    }),
    async handler(ctx, args) {
      const background = (await loadBackground(ctx)).text;
      const bodies = background ? sectionBodies(background) : [];
      const availableSections = bodies.map((b) => b.title);
      const notFound: string[] = [];
      const sections: { title: string; text: string; truncated: boolean }[] = [];
      let budget = 48_000;
      for (const wanted of args.sections ?? []) {
        const hit =
          bodies.find((b) => b.title === wanted) ?? bodies.find((b) => b.title.includes(wanted) || wanted.includes(b.title));
        if (!hit) {
          notFound.push(wanted);
          continue;
        }
        if (sections.some((x) => x.title === hit.title)) continue;
        const cap = Math.min(24_000, budget);
        const text = hit.body.slice(0, cap);
        budget -= text.length;
        sections.push({ title: hit.title, text, truncated: text.length < hit.body.length });
        if (budget <= 0) break;
      }
      // 片段调取：概要加覆盖轮次原文，与背景节共用同一预算；
      // 月卡/年卡展开到子卡（子卡再取原文），不直接倾倒整月原文。
      // stale 卡标题与概要不外露（源头删过轮次），只给剩余原文。
      const cards = await loadEpisodes(ctx);
      const cardById = new Map(cards.map((c) => [c.id, c]));
      const episodes: {
        id: number;
        level: number;
        status: string;
        title: string | null;
        summary: string | null;
        keywords: string[];
        openThreads: string[];
        fromTurnId: number;
        toTurnId: number;
        startedAt: string;
        endedAt: string;
        children: {
          id: number;
          status: string;
          title: string | null;
          gist: string | null;
          startedAt: string;
          endedAt: string;
        }[];
        turns: { id: number; at: string; userText: string; replyText: string }[];
        truncated: boolean;
        nextFromTurnId: number | null;
      }[] = [];
      const db = ctx.db<typeof schema>();
      for (const episodeId of args.episodes ?? []) {
        const card = cardById.get(episodeId);
        if (!card) {
          notFound.push(`片段 ${episodeId}`);
          continue;
        }
        if (episodes.some((e) => e.id === card.id)) continue;
        const ready = card.status === "ready";
        const children =
          card.level > 0
            ? cards
                .filter((c) => c.parentId === card.id)
                .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id - b.id)
                .map((child) => ({
                  id: child.id,
                  status: child.status,
                  title: child.status === "ready" ? child.title : null,
                  gist: child.status === "ready" ? gistOf(child.summary) : null,
                  startedAt: child.startedAt.toISOString(),
                  endedAt: child.endedAt.toISOString(),
                }))
            : [];
        const turns: { id: number; at: string; userText: string; replyText: string }[] = [];
        let truncated = false;
        let nextFromTurnId: number | null = null;
        if (card.level === 0) {
          const rows = await db
            .select()
            .from(schema.turns)
            .where(
              and(
                gte(schema.turns.id, Math.max(card.fromTurnId, args.fromTurnId ?? card.fromTurnId)),
                lte(schema.turns.id, card.toTurnId),
              ),
            )
            .orderBy(asc(schema.turns.id));
          for (const row of rows) {
            const replyText = (parseSegments(row.segments) ?? []).map((seg) => seg.text).join("");
            const cost = row.userText.length + replyText.length + 32;
            if (cost > budget && turns.length > 0) {
              truncated = true;
              nextFromTurnId = row.id;
              break;
            }
            if (cost > budget) {
              // 单轮就超预算：截断这一轮并标明续取点，不整段丢弃。
              const userText = row.userText.slice(0, Math.max(0, budget));
              turns.push({
                id: row.id,
                at: row.createdAt.toISOString(),
                userText,
                replyText: replyText.slice(0, Math.max(0, budget - userText.length)),
              });
              budget = 0;
              truncated = true;
              nextFromTurnId = row.id;
              break;
            }
            budget -= cost;
            turns.push({
              id: row.id,
              at: row.createdAt.toISOString(),
              userText: row.userText,
              replyText,
            });
          }
        }
        episodes.push({
          id: card.id,
          level: card.level,
          status: card.status,
          title: ready ? card.title : null,
          summary: ready ? card.summary : null,
          keywords: ready ? parseStringArray(card.keywords) : [],
          openThreads: ready ? parseStringArray(card.openThreads) : [],
          fromTurnId: card.fromTurnId,
          toTurnId: card.toTurnId,
          startedAt: card.startedAt.toISOString(),
          endedAt: card.endedAt.toISOString(),
          children,
          turns,
          truncated,
          nextFromTurnId,
        });
      }
      // keywords 先查概要卡片：命中返回片段号，她再决定是否取原文。
      const episodeMatches: {
        id: number;
        level: number;
        title: string;
        gist: string;
        keyword: string;
        startedAt: string;
        endedAt: string;
      }[] = [];
      for (const keyword of args.keywords ?? []) {
        const needle = keyword.toLowerCase();
        for (const card of cards) {
          if (episodeMatches.length >= 12) break;
          if (card.status !== "ready") continue;
          const haystack =
            `${card.title}\n${card.summary}\n${parseStringArray(card.keywords).join("\n")}\n${parseStringArray(card.openThreads).join("\n")}`.toLowerCase();
          if (haystack.includes(needle)) {
            episodeMatches.push({
              id: card.id,
              level: card.level,
              title: card.title,
              gist: gistOf(card.summary),
              keyword,
              startedAt: card.startedAt.toISOString(),
              endedAt: card.endedAt.toISOString(),
            });
          }
        }
      }
      const excerpts: { section: string; keyword: string; text: string }[] = [];
      for (const keyword of args.keywords ?? []) {
        for (const { title, body } of bodies) {
          if (excerpts.length >= 12) break;
          let from = 0;
          let perSection = 0;
          while (perSection < 2 && excerpts.length < 12) {
            const at = body.toLowerCase().indexOf(keyword.toLowerCase(), from);
            if (at < 0) break;
            const start = Math.max(0, at - 280);
            const end = Math.min(body.length, at + keyword.length + 280);
            excerpts.push({
              section: title,
              keyword,
              text: `${start > 0 ? "…" : ""}${body.slice(start, end).trim()}${end < body.length ? "…" : ""}`,
            });
            perSection++;
            from = end;
          }
        }
      }
      // 再查全部聊天原文（不再限最近 600 轮）：SQL LIKE 先筛候选，
      // 再按提取出的原文精确过滤（segments JSON 里的字段名不算命中），
      // 命中附所属片段号。返回上限与摘录长度沿用现值。
      const chatMatches: {
        turnId: number;
        at: string;
        userText: string;
        replyText: string;
        episodeId: number | null;
      }[] = [];
      if (args.keywords?.length) {
        const escapeLike = (value: string) => value.replace(/[%_\\]/g, "\\$&");
        const conditions = args.keywords.flatMap((keyword) => {
          const pattern = `%${escapeLike(keyword)}%`;
          return [
            sql`${schema.turns.userText} LIKE ${pattern} ESCAPE '\\'`,
            sql`${schema.turns.segments} LIKE ${pattern} ESCAPE '\\'`,
          ];
        });
        const rows = await db
          .select()
          .from(schema.turns)
          .where(or(...conditions))
          .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
          .limit(200);
        for (const row of rows) {
          if (chatMatches.length >= 10) break;
          const replyText = (parseSegments(row.segments) ?? []).map((seg) => seg.text).join("");
          const haystack = `${row.userText}\n${replyText}`.toLowerCase();
          if (args.keywords.some((k) => haystack.includes(k.toLowerCase()))) {
            chatMatches.push({
              turnId: row.id,
              at: row.createdAt.toISOString(),
              userText: row.userText.slice(0, 300),
              replyText: replyText.slice(0, 600),
              episodeId: coveringEpisode(cards, row.id)?.id ?? null,
            });
          }
        }
        for (const keyword of args.keywords) {
          const found =
            episodeMatches.some((m) => m.keyword === keyword) ||
            excerpts.some((e) => e.keyword === keyword) ||
            chatMatches.some((m) =>
              `${m.userText}${m.replyText}`.toLowerCase().includes(keyword.toLowerCase()),
            );
          if (!found) notFound.push(keyword);
        }
      }
      return { sections, excerpts, episodes, episodeMatches, chatMatches, availableSections, notFound };
    },
  }),

  saveChatEpisodes: defineAction({
    description: `聊天历史提炼任务用这个动作送回概要卡片（后台整理记忆，不是回复）：cards 是按天提炼的天卡（fromTurnId/toTurnId 照提炼提示给的段范围原样填，title 一行、summary 第一句是一句提要、keywords 检索词、openThreads 悬着的事），rollups 是天卡按月/月卡按年滚动合并的父卡（level 1 月卡或 2 年卡，childIds 照提示给的子卡号）。服务端按轮次范围与原文指纹幂等落卡、推进水位线；范围与现有卡片冲突的单张跳过并计入 skipped。`,
    request: z.object({
      cards: z
        .array(
          z.object({
            fromTurnId: z.number().int().min(1),
            toTurnId: z.number().int().min(1),
            title: z.string().trim().min(1).max(120),
            summary: z.string().trim().min(1).max(4000),
            keywords: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
            openThreads: z.array(z.string().trim().min(1).max(200)).max(24).default([]),
          }),
        )
        .max(64)
        .default([]),
      rollups: z
        .array(
          z.object({
            level: z.number().int().min(1).max(2),
            childIds: z.array(z.number().int().min(1)).min(1).max(64),
            title: z.string().trim().min(1).max(120),
            summary: z.string().trim().min(1).max(4000),
            keywords: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
            openThreads: z.array(z.string().trim().min(1).max(200)).max(24).default([]),
          }),
        )
        .max(12)
        .default([]),
    }),
    response: z.object({
      ok: z.boolean(),
      savedCards: z.number(),
      savedRollups: z.number(),
      skipped: z.number(),
      /** 落卡后推进到的水位线轮次 id。 */
      watermark: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const now = new Date();
      let savedCards = 0;
      let savedRollups = 0;
      let skipped = 0;
      // 这次落卡/重建过的卡片 id：它们的父卡若没在这次一并重建，
      // 概要是按旧子卡写的，置 stale 等下一趟（删轮时祖先已先
      // stale，这里兜住其他重建路径）。
      const savedIds = new Set<number>();
      // 被新段取代删掉的 stale 卡的父卡：概要按旧子卡写的，同样置 stale。
      const orphanedParentIds = new Set<number>();

      for (const card of args.cards) {
        if (card.fromTurnId > card.toTurnId) {
          skipped++;
          continue;
        }
        const turns = await db
          .select()
          .from(schema.turns)
          .where(and(gte(schema.turns.id, card.fromTurnId), lte(schema.turns.id, card.toTurnId)))
          .orderBy(asc(schema.turns.id));
        if (!turns.length) {
          skipped++;
          continue;
        }
        const cards = await loadEpisodes(ctx);
        const overlapping = cards.filter(
          (c) => c.level === 0 && c.fromTurnId <= card.toTurnId && card.fromTurnId <= c.toTurnId,
        );
        const exact = overlapping.find((c) => c.fromTurnId === card.fromTurnId && c.toTurnId === card.toTurnId);
        const others = overlapping.filter((c) => c.id !== exact?.id);
        // 与现有 ready 卡部分重叠：落下去会让被盖住的那截轮次
        // 没卡覆盖，整张跳过保覆盖；stale 的重叠卡是被新段取代，
        // 删掉（其父卡随后按 savedIds 规则 stale 或下一趟重建）。
        if (others.some((c) => c.status === "ready")) {
          skipped++;
          continue;
        }
        for (const stale of others) {
          await db.delete(schema.chatEpisodes).where(eq(schema.chatEpisodes.id, stale.id));
          if (stale.parentId !== null) orphanedParentIds.add(stale.parentId);
        }
        const values = {
          fromTurnId: card.fromTurnId,
          toTurnId: card.toTurnId,
          startedAt: (turns[0] as TurnRow).createdAt,
          endedAt: (turns[turns.length - 1] as TurnRow).createdAt,
          title: card.title,
          summary: card.summary,
          keywords: JSON.stringify(card.keywords),
          openThreads: JSON.stringify(card.openThreads),
          status: "ready" as const,
          sourceHash: await sourceHashForTurns(turns),
          level: 0,
          updatedAt: now,
        };
        if (exact) {
          await db.update(schema.chatEpisodes).set(values).where(eq(schema.chatEpisodes.id, exact.id));
          savedIds.add(exact.id);
        } else {
          const [inserted] = await db
            .insert(schema.chatEpisodes)
            .values({ ...values, parentId: null, createdAt: now })
            .returning();
          if (inserted) savedIds.add(inserted.id);
        }
        savedCards++;
      }

      for (const rollup of args.rollups) {
        const cards = await loadEpisodes(ctx);
        const byId = new Map(cards.map((c) => [c.id, c]));
        const children = rollup.childIds
          .map((id) => byId.get(id))
          .filter((c): c is EpisodeRow => !!c);
        if (
          children.length !== rollup.childIds.length ||
          children.some((c) => c.level !== rollup.level - 1 || c.status !== "ready")
        ) {
          skipped++;
          continue;
        }
        children.sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime() || a.id - b.id);
        const oldParentIds = [
          ...new Set(children.map((c) => c.parentId).filter((id): id is number => id !== null)),
        ];
        const existing = oldParentIds
          .map((id) => byId.get(id))
          .find((p): p is EpisodeRow => !!p && p.level === rollup.level);
        const values = {
          fromTurnId: Math.min(...children.map((c) => c.fromTurnId)),
          toTurnId: Math.max(...children.map((c) => c.toTurnId)),
          startedAt: (children[0] as EpisodeRow).startedAt,
          endedAt: children.reduce(
            (latest, c) => (c.endedAt.getTime() > latest.getTime() ? c.endedAt : latest),
            (children[0] as EpisodeRow).endedAt,
          ),
          title: rollup.title,
          summary: rollup.summary,
          keywords: JSON.stringify(rollup.keywords),
          openThreads: JSON.stringify(rollup.openThreads),
          status: "ready" as const,
          sourceHash: await sourceHashForChildren(children),
          level: rollup.level,
          updatedAt: now,
        };
        let parentId: number;
        if (existing) {
          // 父卡原地更新保住 id：索引里引用它的片段号不变，
          // 年卡指向它的 parent_id 也不断。
          await db.update(schema.chatEpisodes).set(values).where(eq(schema.chatEpisodes.id, existing.id));
          parentId = existing.id;
        } else {
          const [inserted] = await db
            .insert(schema.chatEpisodes)
            .values({ ...values, parentId: null, createdAt: now })
            .returning();
          if (!inserted) {
            skipped++;
            continue;
          }
          parentId = inserted.id;
        }
        await db
          .update(schema.chatEpisodes)
          .set({ parentId, updatedAt: now })
          .where(
            inArray(
              schema.chatEpisodes.id,
              children.map((c) => c.id),
            ),
          );
        savedIds.add(parentId);
        savedRollups++;
        // 被取代的旧父卡：子卡都改指新父卡后没子卡了就删掉。
        for (const oldId of oldParentIds) {
          if (oldId === parentId) continue;
          const remaining = await db
            .select({ id: schema.chatEpisodes.id })
            .from(schema.chatEpisodes)
            .where(eq(schema.chatEpisodes.parentId, oldId))
            .limit(1);
          if (!remaining.length) {
            await db.delete(schema.chatEpisodes).where(eq(schema.chatEpisodes.id, oldId));
          }
        }
      }

      // 重建过的卡片，其父卡没在这次一并重建就置 stale：
      // 父卡概要是按旧子卡写的，不能继续留在索引里。
      if (savedIds.size || orphanedParentIds.size) {
        const cards = await loadEpisodes(ctx);
        const byId = new Map(cards.map((c) => [c.id, c]));
        const staleParentIds = new Set<number>();
        for (const parentId of orphanedParentIds) {
          if (savedIds.has(parentId)) continue;
          const parent = byId.get(parentId);
          if (parent && parent.status === "ready") staleParentIds.add(parentId);
        }
        for (const id of savedIds) {
          const parentId = byId.get(id)?.parentId;
          if (parentId === null || parentId === undefined || savedIds.has(parentId)) continue;
          const parent = byId.get(parentId);
          if (parent && parent.status === "ready") staleParentIds.add(parentId);
        }
        if (staleParentIds.size) {
          await db
            .update(schema.chatEpisodes)
            .set({ status: "stale", updatedAt: now })
            .where(inArray(schema.chatEpisodes.id, [...staleParentIds]));
        }
      }

      await deleteEpisodeSetting(ctx, EPISODE_JOB_RUNNING_KEY);
      const watermark = await recomputeWatermark(ctx);
      return { ok: true, savedCards, savedRollups, skipped, watermark };
    },
  }),

  remember: defineAction({
    description: `让${character.name}记住一件关于用户的事。Muse 的 agent 在正式回复时按需调用，带上这一轮的 turnId——用户在「聊过的话」里删掉那条文字时，源自它的记忆一并删掉。`,
    request: z.object({
      text: z.string().trim().min(1).max(300),
      turnId: z.number().int().optional(),
    }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.memories)
        .values({ text: args.text, turnId: args.turnId ?? null, createdAt: new Date() })
        .returning();
      return { id: row?.id ?? 0 };
    },
  }),

  listMemories: defineAction({
    description: `列出${character.name}记住的关于用户的事。`,
    request: z.object({}),
    response: z.object({
      memories: z.array(z.object({ id: z.number(), text: z.string(), createdAt: z.string() })),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.memories).orderBy(desc(schema.memories.id));
      return { memories: rows.map((r) => ({ id: r.id, text: r.text, createdAt: r.createdAt.toISOString() })) };
    },
  }),

  forget: defineAction({
    description: `让${character.name}忘掉记住的一件事。`,
    request: z.object({ id: z.number().int() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.memories).where(eq(schema.memories.id, args.id));
      return { ok: true };
    },
  }),

  getSharedMemory: defineAction({
    description: fillTemplate(pack.sync.getSharedDescription, { name: character.name }),
    request: z.object({}),
    response: sharedStatusSchema,
    async handler(ctx) {
      const { requestedAt: _requestedAt, ...status } = await sharedStatus(ctx);
      return status;
    },
  }),

  refreshSharedMemory: defineAction({
    description: fillTemplate(pack.sync.refreshDescription, { name: character.name }),
    request: z.object({
      /** 手动触发传 true，越过新鲜度门立即派；定时与调度调用不传。正在同步时 force 也不叠派。 */
      force: z.boolean().optional(),
    }),
    response: sharedStatusSchema.extend({
      dispatched: z.boolean(),
      /** 没派的原因：syncing 是上一趟还在跑，fresh 是刚同步过；派了或派发失败为 null。 */
      skipped: z.enum(["syncing", "fresh"]).nullable(),
    }),
    async handler(ctx, args) {
      const before = await sharedStatus(ctx);
      const { requestedAt: _requestedAt, ...status } = before;
      // 上一趟还在跑就别叠加：定时、调度脚本和手动撞上、连点时
      // 都接着等这一份，force 也一样——再派一趟只是双倍消耗。
      if (before.syncing) {
        return { ...status, dispatched: false, skipped: "syncing" as const };
      }
      // 新鲜度门：上一趟刚派过且已落地，或调度脚本刚直送落地，
      // 非强制刷新不重复派 agent。手动触发带 force 越过。
      if (!args.force) {
        const syncedAt = before.lastSyncedAt ? Date.parse(before.lastSyncedAt) : null;
        const justLanded =
          before.requestedAt !== null &&
          syncedAt !== null &&
          syncedAt >= before.requestedAt &&
          Date.now() - before.requestedAt < SHARED_SYNC_FRESH;
        const directLanded = syncedAt !== null && Date.now() - syncedAt < SHARED_SYNC_DIRECT_FRESH;
        if (justLanded || directLanded) {
          return { ...status, dispatched: false, skipped: "fresh" as const };
        }
      }
      await saveSetting(ctx, "shared_sync_requested_at", String(Date.now()));
      const { sections } = await loadArchive(ctx);
      const prompt = syncPrompt({
        name: archiveName(sections),
        previous: before.items.map((item) => ({ topic: item.topic, text: item.text })),
      });
      let dispatched = false;
      try {
        const result = await ctx.agent.spawnTask(prompt, { expectsAction: "syncSharedMemory", allowParallel: true });
        dispatched = result.ok;
      } catch {
        dispatched = false;
      }
      if (!dispatched) {
        // 没派出去就不留「正在更新」的假象，页面可以直接重试。
        const db = ctx.db<typeof schema>();
        await db.delete(schema.settings).where(eq(schema.settings.key, "shared_sync_requested_at"));
      }
      const { requestedAt: _doneAt, ...after } = await sharedStatus(ctx);
      return { ...after, dispatched, skipped: null };
    },
  }),

  syncSharedMemory: defineAction({
    description: fillTemplate(pack.sync.syncSharedDescription, { name: character.name }),
    request: z.object({
      items: z
        .array(
          z.object({
            topic: z.string().trim().min(1).max(64),
            text: z.string().trim().min(1).max(300),
          }),
        )
        .min(1)
        .max(SHARED_LIMIT),
    }),
    response: z.object({
      ok: z.boolean(),
      count: z.number(),
      /** 快照和存着的一模一样时为 true：不重写条目，只记这次落地时刻。 */
      unchanged: z.boolean(),
    }),
    async handler(ctx, args) {
      // 同一 topic 只留第一条，顺序就是角色带出来时的优先顺序。
      const seen = new Set<string>();
      const items = args.items.filter((item) => {
        if (seen.has(item.topic)) return false;
        seen.add(item.topic);
        return true;
      });
      const now = new Date();
      // 和存着的快照逐条一样就短路，不整表重写；落地时刻照记，
      // 「正在更新」才能正常结束、新鲜度门才有依据。
      const existing = await loadShared(ctx);
      if (
        existing.length === items.length &&
        existing.every((row, i) => row.topic === items[i]?.topic && row.text === items[i]?.text)
      ) {
        await saveSetting(ctx, "shared_synced_at", String(now.getTime()));
        return { ok: true, count: items.length, unchanged: true };
      }
      const db = ctx.db<typeof schema>();
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.sharedMemories),
        db.insert(schema.sharedMemories).values(
          items.map((item, index) => ({ topic: item.topic, text: item.text, sortOrder: index, updatedAt: now })),
        ),
        db
          .insert(schema.settings)
          .values({ key: "shared_synced_at", value: String(now.getTime()) })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value: String(now.getTime()) } }),
      ];
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      return { ok: true, count: items.length, unchanged: false };
    },
  }),

  syncBackgroundFile: defineAction({
    description: fillTemplate(pack.sync.syncBackgroundDescription, { name: character.name }),
    request: z.object({
      /** 背景文件全文（纯文本，兼容旧投递）；和 textBase64 至少送一个，两个都送时以 textBase64 为准。 */
      text: z.string().min(1).max(600_000).optional(),
      /**
       * 背景文件全文的 base64（UTF-8）：调度脚本拼好文件后以文件
       * 引用 { "$file": 路径 } 送进这个字段，运行时转成 base64，
       * 服务端解码后与 text 走同一套落存/哈希短路逻辑。解码后
       * 同样上限 600_000 字。
       */
      textBase64: z.string().min(1).max(3_200_000).optional(),
      /** 常驻精简核心（身份语气/档案要点、共识要点），同步时预生成；没送则保留旧核心。 */
      core: z.string().max(30_000).optional(),
      /** 背景目录索引（每节标题加一两句说明、何时需要调取）；没送则节名没变保留旧索引、节变了按节标记派生。 */
      index: z.string().max(30_000).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      chars: z.number(),
      sections: z.array(z.string()),
      coreChars: z.number(),
      indexChars: z.number(),
      /** 内容和存着的一模一样时为 true：已短路，没重写、没动同步时刻。 */
      unchanged: z.boolean(),
      /** 这份背景文件全文的 SHA-256，和 getSharedMemory 的 backgroundHash 同一算法。 */
      hash: z.string(),
    }),
    async handler(ctx, args) {
      const raw = args.textBase64 !== undefined ? decodeBase64Text(args.textBase64) : args.text;
      if (!raw?.trim()) throw new Error("背景文件是空的（text 与 textBase64 至少送一个）");
      if (raw.length > 600_000) throw new Error("背景文件太大了");
      const text = await withMemorySection(ctx, raw.trim());
      const { sections } = await loadArchive(ctx);
      const saved = await saveBackground(ctx, text, {
        core: args.core ?? null,
        index: args.index ?? null,
        coreArchiveHash: archiveHash(renderArchive(sections)),
      });
      return {
        ok: true,
        chars: text.length,
        sections: backgroundSections(text),
        coreChars: saved.coreChars,
        indexChars: saved.indexChars,
        unchanged: !saved.changed,
        hash: saved.hash,
      };
    },
  }),

  syncMemoryFile: defineAction({
    description: `兼容旧通道：长期记忆全文已并入背景文件，新同步请把全文拼进背景文件随 syncBackgroundFile 整份送进来；这个动作收到全文时换掉背景文件里的长期记忆全文一节，不再单独存。`,
    request: z.object({ text: z.string().min(1).max(200_000) }),
    response: z.object({ ok: z.boolean(), chars: z.number(), unchanged: z.boolean() }),
    async handler(ctx, args) {
      if (!args.text.trim()) throw new Error("记忆全文是空的");
      const previous = (await loadBackground(ctx)).text;
      const text = replaceSection(previous, MEMORY_SECTION, args.text);
      const saved = await saveBackground(ctx, text);
      return { ok: true, chars: args.text.length, unchanged: !saved.changed };
    },
  }),

  syncContextBundle: defineAction({
    description: `兼容旧通道：背景已改成同步拼好的一份文件，新同步请随 syncBackgroundFile 整份送进来；这个动作收到多份原文时按同样的拼法拼成一份背景文件落存。`,
    request: z.object({
      files: z
        .array(
          z.object({
            key: z
              .string()
              .trim()
              .regex(/^(memory|alignment|soul|identity|agents|consensus|goals|topic:[a-z0-9][a-z0-9_-]*)$/),
            title: z.string().trim().min(1).max(80),
            text: z.string().min(1).max(200_000),
          }),
        )
        .min(1)
        .max(32),
    }),
    response: z.object({ ok: z.boolean(), files: z.number(), chars: z.number(), unchanged: z.boolean() }),
    async handler(ctx, args) {
      // 同一 key 只留第一份，顺序就是拼进文件里的顺序；空文本不拼。
      const seen = new Set<string>();
      const files = args.files.filter((f) => {
        if (seen.has(f.key) || !f.text.trim()) return false;
        seen.add(f.key);
        return true;
      });
      if (!files.length) throw new Error("没有可拼进背景文件的内容");
      const chars = files.reduce((sum, f) => sum + f.text.length, 0);
      if (chars > 600_000) throw new Error("背景文件太大了");
      const text = await withMemorySection(
        ctx,
        assembleBackground(files.map((f) => ({ title: f.title, text: f.text }))),
      );
      const saved = await saveBackground(ctx, text);
      return { ok: true, files: files.length, chars: text.length, unchanged: !saved.changed };
    },
  }),

  forgetShared: defineAction({
    description: `让${character.name}忘掉共享近况里的一条；如果它还是近况，下次同步还会回来。`,
    request: z.object({ id: z.number().int() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.sharedMemories).where(eq(schema.sharedMemories.id, args.id));
      return { ok: true };
    },
  }),

  setSoundEnabled: defineAction({
    description: "记住用户这次的声音选择（开或关），下次进入默认上次的选择。",
    request: z.object({ enabled: z.boolean() }),
    response: z.object({ ok: z.boolean(), enabled: z.boolean() }),
    async handler(ctx, args) {
      await saveSetting(ctx, "sound_enabled", args.enabled ? "1" : "0");
      return { ok: true, enabled: args.enabled };
    },
  }),

  warmVoice: defineAction({
    description: `静默预热语音合成通道：合成一句极短的音并丢弃，不出声、不缓存、不记播过，让${character.name}第一次真说话时不用等冷启动。页面进入、久别回来、刚打开声音时调用；十分钟内重复调用直接跳过。`,
    request: z.object({}),
    response: z.object({ ok: z.boolean(), warmed: z.boolean() }),
    privileged: [privileged.synthesizeSpeech],
    async handler(ctx) {
      const voice = pack.voice;
      if (!voice) return { ok: true, warmed: false };
      // 限频：通道刚热过就不用再热；先记时刻再合成，并发
      // 进来的几次调用也只真合成一次。
      const last = Number((await loadSetting(ctx, "voice_warmed_at")) ?? 0) || 0;
      if (Date.now() - last < 10 * 60_000) return { ok: true, warmed: false };
      await saveSetting(ctx, "voice_warmed_at", String(Date.now()));
      try {
        // 一句极短的音就够把特权进程与语音服务连接拉热；
        // 音频直接丢弃，不进缓存、不给页面播放。
        await ctx.executePrivileged(privileged.synthesizeSpeech, {
          text: "嗯。",
          voiceId: voice.id,
          language: voice.language,
        });
        return { ok: true, warmed: true };
      } catch {
        // 预热失败不挡聊天；清掉时刻，下次进入再试。
        await saveSetting(ctx, "voice_warmed_at", "0").catch(() => {});
        return { ok: false, warmed: false };
      }
    },
  }),

  synthesizeSpeech: defineAction({
    description: `逐片合成${character.name}说过的话的语音并缓存，返回每片的音频地址与服务端耗时（synthMs 真合成、totalMs 总耗时、cached 是否命中缓存）；合成不了或不是她说过的话为 null。页面每片单独并行调用，首片回来就先播、每句字幕等语音真正开始出声才出现，不等整条合成完。`,
    request: z.object({
      texts: z.array(z.string().trim().min(1).max(300)).min(1).max(8),
    }),
    response: z.object({
      clips: z.array(
        z.object({
          text: z.string(),
          url: z.string().nullable(),
          cached: z.boolean(),
          synthMs: z.number(),
          totalMs: z.number(),
        }),
      ),
      /** 核对「是不是她说过的话」花了多久，语音耗时打点用。 */
      knownMs: z.number(),
    }),
    privileged: [privileged.synthesizeSpeech],
    async handler(ctx, args) {
      if (!pack.voice) {
        return {
          clips: args.texts.map((text) => ({ text, url: null, cached: false, synthMs: 0, totalMs: 0 })),
          knownMs: 0,
        };
      }
      const knownStartedAt = Date.now();
      const known = await knownSpeechTexts(ctx);
      const knownMs = Date.now() - knownStartedAt;
      // 页面每片单独调用、整条同时发出，哪片先合成好哪片先
      // 返回先播；一次调用带多片时这里也并行合成。
      const clips = await Promise.all(
        args.texts.map(async (text) => {
          if (!isKnownSpeech(known, text))
            return { text, url: null, cached: false, synthMs: 0, totalMs: 0 };
          const clip = await speechUrl(ctx, text).catch(
            (): SpeechClip => ({ url: null, cached: false, synthMs: 0, totalMs: 0 }),
          );
          return { text, ...clip };
        }),
      );
      return { clips, knownMs };
    },
  }),

  recordVoiceTiming: defineAction({
    description: "存一份页面汇总的语音耗时打点报告（发出→回复生成→逐片合成→预加载→出声的分解），只留最近 20 份，设置面板看最近一轮慢在哪一步。",
    request: z.object({ report: z.string().min(2).max(20_000) }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      // 只存能解析的 JSON，免得把垃圾写进设置。
      try {
        JSON.parse(args.report);
      } catch {
        return { ok: false };
      }
      const raw = await loadSetting(ctx, "voice_timings");
      let reports: string[] = [];
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        if (Array.isArray(parsed)) reports = parsed.filter((r): r is string => typeof r === "string");
      } catch {
        reports = [];
      }
      reports = [args.report, ...reports].slice(0, 20);
      await saveSetting(ctx, "voice_timings", JSON.stringify(reports));
      return { ok: true };
    },
  }),

  getVoiceTimings: defineAction({
    description: "返回最近存下的语音耗时打点报告（最新在前），每份是 JSON 字符串，含各段耗时分解。",
    request: z.object({}),
    response: z.object({ reports: z.array(z.string()) }),
    async handler(ctx) {
      const raw = await loadSetting(ctx, "voice_timings");
      try {
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return {
          reports: Array.isArray(parsed)
            ? parsed.filter((r): r is string => typeof r === "string")
            : [],
        };
      } catch {
        return { reports: [] };
      }
    },
  }),

  getDesireState: defineAction({
    description:
      "返回她此刻的欲望张力状态（设置面板查看用）：懒衰减后的六属性（渴望/自我调节/忍耐极限/余韵/压力/防御完整度）当前值、每属性最近的变化方向（trend，1 涨/−1 落/0 基本没动，取最近五笔结算流水净变化、手动调整不计，面板数值旁显 ←/→）、阶段、余韵是否正高、她自己写下的感受与写下时间、冷却期到何时。只读，不落账。",
    request: z.object({}),
    response: desireStateSchema,
    async handler(ctx) {
      const ledger = await loadDesireLedger(ctx);
      return desireStateView(ledger.state, desireTrendOf(ledger));
    },
  }),

  adjustDesireState: defineAction({
    description:
      "手动调整她的欲望张力状态（设置面板编辑保存时调用）：渴望/自我调节/余韵/压力/防御完整度定到目标值（0〜100），忍耐极限只接受重掷出的 85〜100。保存才生效并落一笔账本条目（记调到多少的绝对值与调整后快照），数值没变不落条目；调整不受单轮与每日上限钳制、不占每日额度、不解除冷却、不覆盖她写下的感受，条目不进提示词原文、概要与搜索。「聊过的话」里有对应标记，删标记即重放回退。",
    request: z.object({
      desire: z.number().int().min(0).max(100).optional(),
      restraint: z.number().int().min(0).max(100).optional(),
      threshold: z.number().int().min(85).max(100).optional(),
      afterglow: z.number().int().min(0).max(100).optional(),
      pressure: z.number().int().min(0).max(100).optional(),
      defense: z.number().int().min(0).max(100).optional(),
    }),
    response: z.object({
      changed: z.boolean(),
      adjustment: adjustmentMarkerSchema.nullable(),
      state: desireStateSchema,
    }),
    async handler(ctx, args) {
      const ledger = await loadDesireLedger(ctx);
      const now = Date.now();
      const result = applyDesireAdjustment(ledger.state, args, now);
      if (!result.changed) {
        return { changed: false, adjustment: null, state: desireStateView(ledger.state, desireTrendOf(ledger), now) };
      }
      const db = ctx.db<typeof schema>();
      const [row] = await db
        .insert(schema.desireAdjustments)
        .values({
          createdAt: new Date(now),
          changes: JSON.stringify(result.changes),
          snapshot: JSON.stringify(result.snapshot),
        })
        .returning();
      if (!row) throw new Error("这次调整没能保存下来");
      const state: DesireState = { ...result.state, lastSettledKey: `adjustment:${row.id}` };
      await saveDesireState(ctx, state);
      return {
        changed: true,
        adjustment: toAdjustmentMarker({
          id: row.id,
          adjustedAt: now,
          changes: result.changes,
          snapshot: result.snapshot,
        }),
        state: desireStateView(state, desireTrendOf(ledger), now),
      };
    },
  }),

  deleteDesireAdjustment: defineAction({
    description:
      "删掉一笔手动调整条目（「聊过的话」里的调整标记）：条目删除后账本按剩余结算流水与调整条目同一时间线重放，六属性与冷却回退到没有这次调整的样子，她写下的感受按剩余流水回退。",
    request: z.object({ id: z.number().int().min(1) }),
    response: z.object({ ok: z.boolean(), state: desireStateSchema }),
    async handler(ctx, args) {
      const ledger = await loadDesireLedger(ctx);
      if (!ledger.adjustments.some((adjustment) => adjustment.id === args.id)) {
        return { ok: false, state: desireStateView(ledger.state, desireTrendOf(ledger)) };
      }
      const db = ctx.db<typeof schema>();
      await db.delete(schema.desireAdjustments).where(eq(schema.desireAdjustments.id, args.id));
      await replayDesireLedger(ctx, ledger.opening);
      const state = (await loadDesireState(ctx)) ?? ledger.state;
      // 重放改写了其后流水的快照，方向箭头按重放后的账本重算。
      const [entries, adjustments] = await Promise.all([
        loadDesireEntries(ctx),
        loadDesireAdjustments(ctx),
      ]);
      const trend = desireTrend(
        ledger.opening,
        entries.map((entry) => entry.event),
        adjustments,
      );
      return { ok: true, state: desireStateView(state, trend) };
    },
  }),

  deleteTurn: defineAction({
    description: `删掉「聊过的话」里的一轮：普通轮次删用户那条文字和${character.name}对应的回应，开场轮删她的开场白连同开场记录；源自这一轮记住的事、逐字引用它的近况、她独有的语音缓存一并清理，之后提示历史和聊天搜索都不会再带出它。覆盖这一轮的概要卡片立即 stale 退出索引（月卡/年卡祖先一并），下一趟每日提炼按剩余轮次重建，范围空了删卡——删掉的话不借概要留在她的意识里。这一轮的欲望张力结算流水随之删除、剩余流水与手动调整条目同一时间线重放，账目与她写下的感受一并回退，调整定值不飘。`,
    request: z.object({ turnId: z.number().int() }),
    response: z.object({
      ok: z.boolean(),
      deletedMemories: z.number(),
      deletedShared: z.number(),
      deletedVoice: z.number(),
      /** 因这一轮删除而 stale 或删掉的概要卡片数（含月卡/年卡祖先）。 */
      staleEpisodes: z.number(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [turn] = await db.select().from(schema.turns).where(eq(schema.turns.id, args.turnId)).limit(1);
      if (!turn)
        return { ok: false, deletedMemories: 0, deletedShared: 0, deletedVoice: 0, staleEpisodes: 0 };
      // 先装载事件账落好期初：删的是存量轮次（流水上线前的）
      // 时期初保留、账不变；删带流水的轮次，删完重放回退。
      const ledger = await loadDesireLedger(ctx);
      const replySegments = parseSegments(turn.segments) ?? [];
      const needles = [
        ...turn.userText.split("\n").map((line) => line.trim()).filter(Boolean),
        ...replySegments.map((seg) => seg.text.trim()).filter(Boolean),
      ];
      const haystack = `${turn.userText}\n${replySegments.map((seg) => seg.text).join("")}`;
      const [memoryRows, sharedRows, voiceRows, otherTurns, openingRows] = await Promise.all([
        db.select().from(schema.memories),
        db.select().from(schema.sharedMemories),
        db.select().from(schema.voiceCache),
        db.select().from(schema.turns).where(ne(schema.turns.id, turn.id)),
        db.select().from(schema.openings),
      ]);
      const memoryIds = memoryRows
        .filter((row) => row.turnId === turn.id || referencesDeleted(row.text, needles, haystack))
        .map((row) => row.id);
      const sharedIds = sharedRows
        .filter((row) => referencesDeleted(row.text, needles, haystack) || needles.includes(row.topic))
        .map((row) => row.id);
      // 语音缓存：只删这一轮独有的句子音频；别轮也说过同一句的留着。
      const deletedSpeech = new Set(replySegments.map((seg) => seg.text));
      const remainingSpeech = new Set<string>();
      for (const row of otherTurns) for (const seg of parseSegments(row.segments) ?? []) remainingSpeech.add(seg.text);
      for (const row of openingRows) {
        if (turn.openingId !== null && row.id === turn.openingId) continue;
        for (const seg of parseSegments(row.segments) ?? []) remainingSpeech.add(seg.text);
      }
      const voiceToDelete = voiceRows.filter(
        (row) => isKnownSpeech(deletedSpeech, row.text) && !isKnownSpeech(remainingSpeech, row.text),
      );
      // 概要层失效：覆盖这一轮的天卡立即 stale 退出索引，月卡/
      // 年卡祖先一并（它们的概要是按含这一轮的子卡写的）；范围
      // 里没有剩余轮次的卡直接删。下一趟每日提炼按剩余轮次重建。
      const episodeCards = await loadEpisodes(ctx);
      const staleEpisodeIds = new Set<number>();
      const deleteEpisodeIds: number[] = [];
      for (const card of episodeCards.filter(
        (c) => c.level === 0 && c.fromTurnId <= turn.id && turn.id <= c.toTurnId,
      )) {
        const remaining = otherTurns.filter(
          (t) => t.id >= card.fromTurnId && t.id <= card.toTurnId,
        ).length;
        if (remaining === 0) deleteEpisodeIds.push(card.id);
        else staleEpisodeIds.add(card.id);
        for (const ancestor of ancestorsOf(episodeCards, card)) staleEpisodeIds.add(ancestor.id);
      }
      const statements: BatchItem<"sqlite">[] = [
        db.delete(schema.turns).where(eq(schema.turns.id, turn.id)),
      ];
      if (deleteEpisodeIds.length)
        statements.push(
          db.delete(schema.chatEpisodes).where(inArray(schema.chatEpisodes.id, deleteEpisodeIds)),
        );
      if (staleEpisodeIds.size)
        statements.push(
          db
            .update(schema.chatEpisodes)
            .set({ status: "stale", updatedAt: new Date() })
            .where(inArray(schema.chatEpisodes.id, [...staleEpisodeIds])),
        );
      if (turn.openingId !== null)
        statements.push(db.delete(schema.openings).where(eq(schema.openings.id, turn.openingId)));
      if (memoryIds.length) statements.push(db.delete(schema.memories).where(inArray(schema.memories.id, memoryIds)));
      if (sharedIds.length)
        statements.push(db.delete(schema.sharedMemories).where(inArray(schema.sharedMemories.id, sharedIds)));
      if (voiceToDelete.length)
        statements.push(
          db
            .delete(schema.voiceCache)
            .where(inArray(schema.voiceCache.textHash, voiceToDelete.map((row) => row.textHash))),
        );
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      // 删的是留话：它那笔不在场结算条目一并清（与删开场同
      // 口径），心跳状态的上一条留话时刻按剩余留话重算。
      if (turn.kind === "note") {
        const events = await loadAbsenceEvents(ctx);
        const kept = events.filter((event) => event.noteTurnId !== turn.id);
        if (kept.length !== events.length) await saveAbsenceEvents(ctx, kept);
        const [lastNote] = await db
          .select({ createdAt: schema.turns.createdAt })
          .from(schema.turns)
          .where(eq(schema.turns.kind, "note"))
          .orderBy(desc(schema.turns.createdAt), desc(schema.turns.id))
          .limit(1);
        const state = await loadProactiveState(ctx);
        await saveProactiveState(ctx, {
          ...state,
          lastNoteAt: lastNote?.createdAt.getTime() ?? null,
        });
      }
      // 这一轮的结算流水已随记录删除：重放剩余流水，账目与
      // 感受回退到没有这一轮的样子，缓存与后续快照一并改写。
      await replayDesireLedger(ctx, ledger.opening);
      await Promise.all(voiceToDelete.map((row) => ctx.blobs.delete(row.blobKey).catch(() => {})));
      // 语音耗时报告里带这一轮编号的也清掉，不留引用（开场
      // 的打点标的是 opening:<开场id>:，一并认）。
      const timingMarks = [`turn:${turn.id}:`];
      if (turn.openingId !== null) timingMarks.push(`opening:${turn.openingId}:`);
      const rawTimings = await loadSetting(ctx, "voice_timings");
      if (rawTimings && timingMarks.some((mark) => rawTimings.includes(mark))) {
        try {
          const parsed: unknown = JSON.parse(rawTimings);
          if (Array.isArray(parsed)) {
            const kept = parsed.filter(
              (report): report is string =>
                typeof report === "string" && !timingMarks.some((mark) => report.includes(mark)),
            );
            await saveSetting(ctx, "voice_timings", JSON.stringify(kept));
          }
        } catch {
          // 报告读不出来就不动它。
        }
      }
      return {
        ok: true,
        deletedMemories: memoryIds.length,
        deletedShared: sharedIds.length,
        deletedVoice: voiceToDelete.length,
        staleEpisodes: staleEpisodeIds.size + deleteEpisodeIds.length,
      };
    },
  }),

  clearHistory: defineAction({
    description: fillTemplate(pack.clearHistoryDescription, { name: character.name }),
    // 范围三项各自可选：一个都不传是旧调用，只清聊天记录；
    // 传了任何一项就按勾选走，没传的项一律保留。欲望账不在
    // 勾选项里——结算流水记在每轮上、手动调整条目单独存，清
    // 聊天记录时两者一并清、账回初始；只清记忆/近况时账原样
    // 保留。
    request: z.object({
      history: z.boolean().optional(),
      memories: z.boolean().optional(),
      shared: z.boolean().optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      cleared: z.object({
        history: z.boolean(),
        memories: z.boolean(),
        shared: z.boolean(),
      }),
      deleted: z.object({
        turns: z.number(),
        openings: z.number(),
        voice: z.number(),
        memories: z.number(),
        shared: z.number(),
        /** 清聊天记录时一并清掉的概要卡片数；只清记忆/近况时为 0，概要层不动。 */
        episodes: z.number(),
        /** 清聊天记录时一并清掉的手动调整条目数；只清记忆/近况时为 0，账本不动。 */
        adjustments: z.number(),
      }),
    }),
    async handler(ctx, args) {
      const scopeGiven =
        args.history !== undefined || args.memories !== undefined || args.shared !== undefined;
      const scope = {
        history: scopeGiven ? args.history === true : true,
        memories: args.memories === true,
        shared: args.shared === true,
      };
      const deleted = {
        turns: 0,
        openings: 0,
        voice: 0,
        memories: 0,
        shared: 0,
        episodes: 0,
        adjustments: 0,
      };
      if (!scope.history && !scope.memories && !scope.shared) {
        return { ok: false, cleared: scope, deleted };
      }
      const db = ctx.db<typeof schema>();
      const statements: BatchItem<"sqlite">[] = [];
      let voiceRows: (typeof schema.voiceCache.$inferSelect)[] = [];
      if (scope.history) {
        // 先数清要删的，再整批删：聊天记录连同对应语音缓存与
        // 语音耗时报告（报告里带轮次编号）一起走，不留引用。
        const [turnRows, openingRows, cachedVoice, episodeRows, adjustmentRows] =
          await Promise.all([
            db.select({ id: schema.turns.id }).from(schema.turns),
            db.select({ id: schema.openings.id }).from(schema.openings),
            db.select().from(schema.voiceCache),
            db.select({ id: schema.chatEpisodes.id }).from(schema.chatEpisodes),
            db.select({ id: schema.desireAdjustments.id }).from(schema.desireAdjustments),
          ]);
        deleted.turns = turnRows.length;
        deleted.openings = openingRows.length;
        deleted.voice = cachedVoice.length;
        deleted.episodes = episodeRows.length;
        deleted.adjustments = adjustmentRows.length;
        voiceRows = cachedVoice;
        // 欲望账随聊天记录一起回初始：流水随记录删除、手动调
        // 整条目一并清，期初与缓存重置为初始账（32 / 忍耐极
        // 限重新随机 85〜100 / 70 / 0，感受与簿记清零）；时区
        // 是环境不是账，沿用账里记着的那个。
        const previous = await loadDesireState(ctx);
        const initial = initialDesireState(Date.now(), previous?.timezone ?? undefined);
        const initialJson = JSON.stringify(initial);
        const openingJson = JSON.stringify(openingBalanceOf(initial));
        statements.push(
          db.delete(schema.turns),
          db.delete(schema.openings),
          db.delete(schema.voiceCache),
          // 概要层随聊天记录一起清：卡片、水位线与提炼簿记
          // 一并清掉，从零开始；只清记忆/近况时不进这里。
          db.delete(schema.chatEpisodes),
          db.delete(schema.desireAdjustments),
          db
            .delete(schema.settings)
            .where(
              inArray(schema.settings.key, [
                EPISODE_WATERMARK_KEY,
                EPISODE_LAST_JOB_DATE_KEY,
                EPISODE_JOB_RUNNING_KEY,
                EPISODE_TIMEZONE_KEY,
              ]),
            ),
          db.delete(schema.settings).where(eq(schema.settings.key, "voice_timings")),
          // 主动留话随聊天记录一起清：心跳状态与不在场结算条
          // 目一并清，账回初始（上面已重置期初与缓存）。
          db
            .delete(schema.settings)
            .where(inArray(schema.settings.key, ["proactive_state", "absence_events"])),
          db
            .insert(schema.settings)
            .values({ key: "desire_state", value: initialJson })
            .onConflictDoUpdate({ target: schema.settings.key, set: { value: initialJson } }),
          db
            .insert(schema.settings)
            .values({ key: "desire_opening_balance", value: openingJson })
            .onConflictDoUpdate({ target: schema.settings.key, set: { value: openingJson } }),
        );
      }
      if (scope.memories) {
        const rows = await db.select({ id: schema.memories.id }).from(schema.memories);
        deleted.memories = rows.length;
        statements.push(db.delete(schema.memories));
      }
      if (scope.shared) {
        const rows = await db.select({ id: schema.sharedMemories.id }).from(schema.sharedMemories);
        deleted.shared = rows.length;
        // 共享近况与背景整套清：近况条目、背景文件/常驻核心/
        // 目录索引，连同步状态与旧形态的键一并清掉，下次同步
        // 送进来不会被哈希或新鲜度门挡住。档案与声音选择不动。
        statements.push(
          db.delete(schema.sharedMemories),
          db
            .delete(schema.settings)
            .where(
              inArray(schema.settings.key, [
                "shared_synced_at",
                "shared_sync_requested_at",
                "background_file",
                "background_file_synced_at",
                "background_file_hash",
                "background_core",
                "background_core_archive_hash",
                "background_index",
                "sync_bundle",
                "sync_bundle_synced_at",
                "memory_file",
                "memory_file_synced_at",
              ]),
            ),
        );
      }
      const [first, ...rest] = statements;
      if (first) await db.batch([first, ...rest]);
      if (voiceRows.length) {
        await Promise.all(voiceRows.map((row) => ctx.blobs.delete(row.blobKey).catch(() => {})));
      }
      return { ok: true, cleared: scope, deleted };
    },
  }),
} satisfies ActionsModule;
