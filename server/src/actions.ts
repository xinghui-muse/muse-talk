// muse-talk（中文版）：服务端动作。
//
// 页面把用户说的话发来（talk），Muse 的 agent 在一个任务里以角色的
// 身份回复：逐句送回带表情的句子（saveReply），文字在页面逐句显示、
// 切换表情。纯文字，没有语音。值得记住的事由 agent 存下（remember）。
// 角色专属文案（名字、代词、同步说明）取自角色包（pack.ts 接缝）。
//
// agent 调用的动作（saveReply、remember）不能调用
// ctx.invalidateQueries()，否则宿主会在每条回复到达时刷新页面；
// 页面靠轮询拿回复。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq, isNotNull, ne } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { fillTemplate, pack } from "./pack";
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
  EMOTIONS,
  isEmotion,
  lastInteractionLabel,
  openingPrompt,
  replyPrompt,
  syncPrompt,
  type LocalTime,
  type Segment,
} from "./talk";

const HISTORY_TURNS = 10;
const MEMORY_LIMIT = 40;

const segmentSchema = z.object({ emotion: z.string(), text: z.string() });
const turnSchema = z.object({
  id: z.number(),
  // turn 是用户说的一轮，opening 是角色先开口的开场（userText 为空）。
  kind: z.string(),
  openingId: z.number().nullable(),
  userText: z.string(),
  createdAt: z.string(),
  dispatched: z.boolean(),
  segments: z.array(segmentSchema).nullable(),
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

function toTurn(row: TurnRow) {
  return {
    id: row.id,
    kind: row.kind,
    openingId: row.openingId,
    userText: row.userText,
    createdAt: row.createdAt.toISOString(),
    dispatched: row.dispatched === 1,
    segments: parseSegments(row.segments),
    repliedAt: row.repliedAt ? row.repliedAt.toISOString() : null,
    error: row.error,
  };
}

const openingSchema = z.object({
  id: z.number(),
  createdAt: z.string(),
  dispatched: z.boolean(),
  segments: z.array(segmentSchema).nullable(),
  repliedAt: z.string().nullable(),
  error: z.string().nullable(),
});

type OpeningRow = typeof schema.openings.$inferSelect;

function toOpening(row: OpeningRow) {
  return {
    id: row.id,
    createdAt: row.createdAt.toISOString(),
    dispatched: row.dispatched === 1,
    segments: parseSegments(row.segments),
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

/** 粗时段：清晨/白天/黄昏/夜里/深夜，沿一天的顺序编号。 */
function phaseOf(hour: number): number {
  if (hour >= 5 && hour < 8) return 0;
  if (hour >= 8 && hour < 17) return 1;
  if (hour >= 17 && hour < 20) return 2;
  if (hour >= 20 && hour < 23) return 3;
  return 4;
}

/** 某个时刻在对方时区下的本地日期与小时；时区无效时返回 null。 */
function localParts(at: Date, timezone?: string): { dateKey: string; hour: number } | null {
  if (!timezone) return null;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
    const hour = Number(get("hour")) % 24;
    if (!get("year") || Number.isNaN(hour)) return null;
    return { dateKey: `${get("year")}-${get("month")}-${get("day")}`, hour };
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
/** 同步请求发出后多久内算「正在更新」；超过就当这次没成，可以重试。 */
const SHARED_SYNC_WINDOW = 15 * 60_000;
/** 正在更新时多久内不重复派任务（连点、定时和手动撞上时）。 */
const SHARED_SYNC_DEDUPE = 3 * 60_000;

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
 * 背景文件存 settings：background_file 是同步拼好的单独一份
 * Markdown 文件原文（长期记忆全文、对齐总结、性格/身份设定、
 * 角色档案、工作规矩、共识、专题笔记、目标清单都在这一份里），
 * background_file_synced_at 是上次同步时刻。空间只存这一份、整份
 * 进开场/聊天上下文，不认识里面有哪些节——以后加材料改同步多拼
 * 一节即可，这里不用改；同一份文件独立运行也成立。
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

/** 背景文件整份落存，并清掉旧形态的键——从此只有这一份。 */
async function saveBackground(ctx: Ctx, text: string) {
  const now = String(Date.now());
  const db = ctx.db<typeof schema>();
  const statements: BatchItem<"sqlite">[] = [
    db
      .insert(schema.settings)
      .values({ key: "background_file", value: text })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: text } }),
    db
      .insert(schema.settings)
      .values({ key: "background_file_synced_at", value: now })
      .onConflictDoUpdate({ target: schema.settings.key, set: { value: now } }),
    db.delete(schema.settings).where(eq(schema.settings.key, "sync_bundle")),
    db.delete(schema.settings).where(eq(schema.settings.key, "sync_bundle_synced_at")),
    db.delete(schema.settings).where(eq(schema.settings.key, "memory_file")),
    db.delete(schema.settings).where(eq(schema.settings.key, "memory_file_synced_at")),
  ];
  const [first, ...rest] = statements;
  if (first) await db.batch([first, ...rest]);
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
  };
}

export const Actions = {
  getState: defineAction({
    description: "返回最近的对话记录，供页面打开时显示。",
    request: z.object({}),
    response: z.object({
      turns: z.array(turnSchema),
      character: z.object({ name: z.string(), greeting: z.string() }),
      latestOpening: openingSchema.nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.turns).orderBy(desc(schema.turns.createdAt), desc(schema.turns.id)).limit(40);
      const openings = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(5);
      const { sections } = await loadArchive(ctx);
      const latestOpening = openings.find((o) => o.segments);
      return {
        turns: rows.reverse().map(toTurn),
        character: { name: archiveName(sections), greeting: archiveGreeting(sections) },
        latestOpening: latestOpening ? toOpening(latestOpening) : null,
      };
    },
  }),

  talk: defineAction({
    description: `保存用户对${character.name}说的话，并请 Muse 的 agent 以${character.name}的身份回复；文字回复通过 saveReply 送回。`,
    request: z.object({
      text: z.string().trim().min(1).max(500),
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
      const history = await db.select().from(schema.turns).orderBy(desc(schema.turns.createdAt), desc(schema.turns.id)).limit(HISTORY_TURNS);
      const memories = await db.select().from(schema.memories).orderBy(asc(schema.memories.id)).limit(MEMORY_LIMIT);
      const [row] = await db
        .insert(schema.turns)
        .values({ userText: args.text, createdAt: new Date() })
        .returning();
      if (!row) throw new Error("这句话没能保存下来");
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
      const previousAt = history[0]?.repliedAt ?? history[0]?.createdAt;
      const prompt = replyPrompt({
        turnId: row.id,
        userText: args.text,
        history: [...history].reverse().map((t) => ({ userText: t.userText, segments: parseSegments(t.segments) })),
        memories: memories.map((m) => m.text),
        background: (await loadBackground(ctx)).text,
        archive: renderArchive(sections),
        name: archiveName(sections),
        time,
        lastInteraction: previousAt ? lastInteractionLabel(previousAt, args.timezone) : null,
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
        .where(eq(schema.turns.id, row.id))
        .returning();
      return { turn: toTurn(updated ?? row) };
    },
  }),

  saveReply: defineAction({
    description: `Muse 的 agent 用这个动作送回${character.name}的文字回复：segments 是一句一个 { emotion, text }，emotion 取 ${EMOTIONS.join("、")} 之一，text 为简体中文。`,
    request: z.object({
      turnId: z.number().int(),
      segments: z.array(segmentSchema).min(1).max(8),
    }),
    response: z.object({ ok: z.boolean(), segments: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const segments = normalize(args.segments);
      if (segments.length === 0) throw new Error("segments 里没有句子");
      await db
        .update(schema.turns)
        .set({ segments: JSON.stringify(segments), repliedAt: new Date(), error: null })
        .where(eq(schema.turns.id, args.turnId));
      return { ok: true, segments: segments.length };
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
    response: z.object({ opening: openingSchema.nullable() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [latest] = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(1);
      // 上一次开场还在生成中就接着等它，不重复派任务（页面重载、双开时）。
      if (latest && !latest.segments && latest.dispatched === 1 && Date.now() - latest.createdAt.getTime() < 180_000) {
        return { opening: toOpening(latest) };
      }
      const history = await db.select().from(schema.turns).orderBy(desc(schema.turns.createdAt), desc(schema.turns.id)).limit(HISTORY_TURNS);
      const memories = await db.select().from(schema.memories).orderBy(asc(schema.memories.id)).limit(MEMORY_LIMIT);
      const openingRows = await db.select().from(schema.openings).orderBy(desc(schema.openings.id)).limit(6);
      const previousOpenings = openingRows
        .filter((o) => o.segments)
        .slice(0, 3)
        .map((o) => (parseSegments(o.segments) ?? []).map((seg) => seg.text).join(""));
      const lastActivity = [
        history[0]?.repliedAt,
        history[0]?.createdAt,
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
        .where(ne(schema.turns.kind, "opening"))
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
        return { opening: null };
      }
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
      const prompt = openingPrompt({
        openingId: row.id,
        history: [...history].reverse().map((t) => ({ userText: t.userText, segments: parseSegments(t.segments) })),
        memories: memories.map((m) => m.text),
        background: (await loadBackground(ctx)).text,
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
      return { opening: toOpening(updated ?? row) };
    },
  }),

  saveOpening: defineAction({
    description: `Muse 的 agent 用这个动作送回${character.name}这次进入时先说的开场：segments 是一句一个 { emotion, text }，emotion 取 ${EMOTIONS.join("、")} 之一，text 为简体中文。`,
    request: z.object({
      openingId: z.number().int(),
      segments: z.array(segmentSchema).min(1).max(8),
    }),
    response: z.object({ ok: z.boolean(), segments: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const segments = normalize(args.segments);
      if (segments.length === 0) throw new Error("segments 里没有句子");
      const [opening] = await db
        .select()
        .from(schema.openings)
        .where(eq(schema.openings.id, args.openingId))
        .limit(1);
      const repliedAt = new Date();
      await db
        .update(schema.openings)
        .set({ segments: JSON.stringify(segments), repliedAt, error: null })
        .where(eq(schema.openings.id, args.openingId));
      // 开场白是角色说的话，记成正式一轮进对话历史：历史面板能看能
      // 重播，后续回复的上下文也包含它。openingId 唯一，同一开场
      // 重复送达只更新不重记。createdAt 用开场开始的时刻，排在
      // 用户随后说的话前面。
      if (opening) {
        await db
          .insert(schema.turns)
          .values({
            kind: "opening",
            openingId: opening.id,
            userText: "",
            createdAt: opening.createdAt,
            dispatched: 1,
            segments: JSON.stringify(segments),
            repliedAt,
          })
          .onConflictDoUpdate({
            target: schema.turns.openingId,
            set: { segments: JSON.stringify(segments), repliedAt, error: null },
          });
      }
      return { ok: true, segments: segments.length };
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

  remember: defineAction({
    description: `让${character.name}记住一件关于用户的事。Muse 的 agent 在回复时按需调用。`,
    request: z.object({ text: z.string().trim().min(1).max(300) }),
    response: z.object({ id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const [row] = await db.insert(schema.memories).values({ text: args.text, createdAt: new Date() }).returning();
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
    request: z.object({}),
    response: sharedStatusSchema.extend({ dispatched: z.boolean() }),
    async handler(ctx) {
      const before = await sharedStatus(ctx);
      // 刚派过任务就别叠加：定时和手动撞上、连点时都接着等这一份。
      if (before.syncing && before.requestedAt && Date.now() - before.requestedAt < SHARED_SYNC_DEDUPE) {
        const { requestedAt: _requestedAt, ...status } = before;
        return { ...status, dispatched: false };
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
      const { requestedAt: _requestedAt, ...status } = await sharedStatus(ctx);
      return { ...status, dispatched };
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
    response: z.object({ ok: z.boolean(), count: z.number() }),
    async handler(ctx, args) {
      // 同一 topic 只留第一条，顺序就是角色带出来时的优先顺序。
      const seen = new Set<string>();
      const items = args.items.filter((item) => {
        if (seen.has(item.topic)) return false;
        seen.add(item.topic);
        return true;
      });
      const now = new Date();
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
      return { ok: true, count: items.length };
    },
  }),

  syncBackgroundFile: defineAction({
    description: fillTemplate(pack.sync.syncBackgroundDescription, { name: character.name }),
    request: z.object({ text: z.string().min(1).max(600_000) }),
    response: z.object({ ok: z.boolean(), chars: z.number(), sections: z.array(z.string()) }),
    async handler(ctx, args) {
      if (!args.text.trim()) throw new Error("背景文件是空的");
      const text = await withMemorySection(ctx, args.text.trim());
      await saveBackground(ctx, text);
      return { ok: true, chars: text.length, sections: backgroundSections(text) };
    },
  }),

  syncMemoryFile: defineAction({
    description: `兼容旧通道：长期记忆全文已并入背景文件，新同步请把全文拼进背景文件随 syncBackgroundFile 整份送进来；这个动作收到全文时换掉背景文件里的长期记忆全文一节，不再单独存。`,
    request: z.object({ text: z.string().min(1).max(200_000) }),
    response: z.object({ ok: z.boolean(), chars: z.number() }),
    async handler(ctx, args) {
      if (!args.text.trim()) throw new Error("记忆全文是空的");
      const previous = (await loadBackground(ctx)).text;
      const text = replaceSection(previous, MEMORY_SECTION, args.text);
      await saveBackground(ctx, text);
      return { ok: true, chars: args.text.length };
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
    response: z.object({ ok: z.boolean(), files: z.number(), chars: z.number() }),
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
      await saveBackground(ctx, text);
      return { ok: true, files: files.length, chars: text.length };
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

  clearHistory: defineAction({
    description: fillTemplate(pack.clearHistoryDescription, { name: character.name }),
    request: z.object({}),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      await db.delete(schema.turns);
      await db.delete(schema.openings);
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
