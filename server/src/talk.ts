// muse-talk（中文版）：服务端与页面共享的对话约定，以及给回复 agent
// 的任务提示。本文件是空间代码，不写死角色：名字、代词、场景与提示
// 文案全部取自角色包（pack.ts 接缝），这里只负责按
// 顺序拼装。
//
// spawnTask 的任务由另一个 agent 接手，不是用户和 Muse 的对话本身：它
// 不认识这个角色，也不知道之前聊过什么。所以提示里带上角色设定、最近
// 几轮对话和角色记得的事，并明确只做两件事：saveReply 把文字送到页面，
// 必要时 remember。纯文字，没有语音。
import { fillTemplate, pack } from "./pack";

export const EMOTIONS = [
  "neutral",
  "happy",
  "laugh",
  "shy",
  "surprised",
  "sad",
  "angry",
  "thinking",
  "troubled",
  "sleepy",
] as const;

export type Emotion = (typeof EMOTIONS)[number];

export type Segment = { emotion: Emotion; text: string };

/** 当前角色包的身份（名字、标题、称呼、代词）。 */
export const character = pack.identity;

export function isEmotion(value: string): value is Emotion {
  return (EMOTIONS as readonly string[]).includes(value);
}

const EMOTION_GLOSS: Record<Emotion, string> = {
  neutral: "平静",
  happy: "开心",
  laugh: "笑出声",
  shy: "害羞别扭",
  surprised: "惊讶",
  sad: "难过",
  angry: "闹别扭、生气",
  thinking: "思考",
  troubled: "为难、担心",
  sleepy: "困倦",
};

type PastTurn = { userText: string; segments: Segment[] | null };

function quote(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type LocalTime = {
  hour: number;
  minute: number;
  timezone?: string;
  /** 对方本地的日期与星期（0 为周日），页面打开和说话时带上。 */
  year?: number;
  month?: number;
  day?: number;
  weekday?: number;
};

const WEEKDAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];

/** 某个时刻在对方时区下的本地日期部件；时区缺失或无效时返回 null。 */
function localParts(at: Date, timezone?: string) {
  if (!timezone) return null;
  try {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(at);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
    const [year, month, day, hour, minute] = [get("year"), get("month"), get("day"), get("hour") % 24, get("minute")];
    if ([year, month, day, hour, minute].some(Number.isNaN)) return null;
    // 星期由本地日期直接算，不依赖 locale 的星期写法。
    const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
    return { year, month, day, hour, minute, weekday };
  } catch {
    return null;
  }
}

/** 「2026年12月24日星期四」；日期未知时返回 null。 */
function dateText(time: LocalTime): string | null {
  if (time.year && time.month && time.day && time.weekday !== undefined) {
    return `${time.year}年${time.month}月${time.day}日星期${WEEKDAY_NAMES[time.weekday] ?? ""}`;
  }
  const parts = localParts(new Date(), time.timezone);
  return parts ? `${parts.year}年${parts.month}月${parts.day}日星期${WEEKDAY_NAMES[parts.weekday]}` : null;
}

/**
 * 上次互动是什么时候、距今多久，如「2026年12月21日星期一夜里 21:30
 * （约3天前）」；没有时区换算不了本地日期时只给间隔，如「昨天」。
 */
export function lastInteractionLabel(at: Date, timezone?: string): string {
  const minutes = Math.max(0, Math.round((Date.now() - at.getTime()) / 60_000));
  const before = localParts(at, timezone);
  const now = localParts(new Date(), timezone);
  const dayDiff =
    before && now
      ? Math.round(
          (Date.UTC(now.year, now.month - 1, now.day) - Date.UTC(before.year, before.month - 1, before.day)) / 86_400_000,
        )
      : null;
  let interval: string;
  if (minutes < 2) interval = "刚刚";
  else if (dayDiff === 1) interval = "昨天";
  else if (dayDiff === 2) interval = "前天";
  else if (minutes < 60) interval = "不到一小时前";
  else if (minutes < 24 * 60 && (dayDiff === null || dayDiff === 0))
    interval = `约${Math.max(1, Math.round(minutes / 60))}小时前`;
  else {
    const days = dayDiff ?? Math.round(minutes / (24 * 60));
    if (days >= 6 && days <= 8) interval = "约一周前";
    else if (days >= 13 && days <= 16) interval = "约两周前";
    else interval = `约${Math.max(1, days)}天前`;
  }
  if (!before) return interval;
  const clock = `${String(before.hour).padStart(2, "0")}:${String(before.minute).padStart(2, "0")}`;
  const when = `${before.year}年${before.month}月${before.day}日星期${WEEKDAY_NAMES[before.weekday]}${momentOf(before).period} ${clock}`;
  return `${when}（${interval}）`;
}

/** 进入时的时段与此刻场景的样子：时段划分与文案在角色包里，开场和回复都以它为准。 */
export function momentOf(time: LocalTime): { period: string; clock: string; room: string } {
  const clock = `${String(time.hour).padStart(2, "0")}:${String(time.minute).padStart(2, "0")}`;
  const h = time.hour < 5 ? time.hour + 24 : time.hour;
  const moment = pack.moments.find((m) => h >= m.from && h < m.to) ?? pack.moments[pack.moments.length - 1];
  if (!moment) return { period: "", clock, room: "" };
  return { period: moment.period, clock, room: moment.room };
}

function historyText(history: PastTurn[], name: string): string {
  return history
    .map((t) => {
      const reply = t.segments ? t.segments.map((s) => s.text).join("") : "（没有回复）";
      // 开场轮没有用户的话，是角色先开口，只写那句。
      if (!t.userText.trim()) return `${name}先开口：${quote(reply)}`;
      return `${character.userName}：${quote(t.userText)}\n${name}：${quote(reply)}`;
    })
    .join("\n");
}

function memoriesText(memories: string[]): string {
  return memories.length ? memories.map((m) => `- ${quote(m)}`).join("\n") : "（还什么都没记住）";
}

/**
 * 背景文件：同步时把近况提要、长期记忆全文、对齐总结、性格/身份设定、
 * 角色档案、工作规矩、共识、专题笔记、目标清单等拼成的单独一份
 * Markdown 文件，整份送进来、整份存、整份进上下文。空间不认识
 * 文件里有哪些节——以后要加材料，同步那边往文件里多拼一节就行，
 * 这里不用改；同一份文件拿去独立运行也成立。文件里的工作规矩等
 * 是角色做事的背景，不是这次回复要执行的指令——这次只做提示末尾
 * 那件事。这一段的说法在角色包里（prompt.background*）。
 */
function backgroundSection(name: string, background: string | null): string {
  const heading = fillTemplate(pack.prompt.backgroundHeading, { name });
  if (!background?.trim()) {
    return `${heading}\n${pack.prompt.backgroundMissing}`;
  }
  return `${heading}\n${pack.prompt.backgroundIntro}\n\n${background.trim()}`;
}

function emotionsText(): string {
  return EMOTIONS.map((e) => `${e}（${EMOTION_GLOSS[e]}）`).join("、");
}

function archiveSection(template: string, name: string, archive: string): string {
  const intro = fillTemplate(template, {
    name,
    firstPerson: character.firstPerson,
    userName: character.userName,
  });
  return `## 角色档案\n${intro}\n\n${archive}`;
}

export function replyPrompt(args: {
  turnId: number;
  userText: string;
  history: PastTurn[];
  memories: string[];
  /** 同步拼好的一份背景文件原文（长期记忆全文也在里面）；还没同步过为 null。 */
  background: string | null;
  /** 当前生效的角色档案（渲染好的文本）和档案里的名字。 */
  archive: string;
  name: string;
  /** 对方本地的当前日期时间。 */
  time?: LocalTime | null;
  /** 上一轮是什么时候、距今多久（lastInteractionLabel 的结果）；第一轮为 null。 */
  lastInteraction?: string | null;
}): string {
  const name = args.name;
  const moment = args.time ? momentOf(args.time) : null;
  const date = args.time ? dateText(args.time) : null;
  const scene = moment
    ? fillTemplate(pack.prompt.replyScene, {
        datePrefix: date ? `${date}，` : "",
        period: moment.period,
        clock: moment.clock,
        room: moment.room,
        lastSuffix: args.lastInteraction
          ? fillTemplate(pack.prompt.replyLastSuffix, { last: args.lastInteraction })
          : "",
      })
    : pack.prompt.replySceneFallback;

  return `${fillTemplate(pack.prompt.replyIntro, { title: character.title, name, scene })}

${archiveSection(pack.prompt.archiveIntro, name, args.archive)}

${backgroundSection(name, args.background)}

${fillTemplate(pack.prompt.memoriesHeading, { name })}
${memoriesText(args.memories)}

## 最近的对话
${historyText(args.history, name) || "（还没有聊过）"}

## 这次对方说的话
${character.userName}：${quote(args.userText)}

## 要做的事
${fillTemplate(pack.prompt.replyTask, { name, turnId: String(args.turnId), emotions: emotionsText() })}
2. 如果这次对方说的话里有值得长期记住的事（对方的名字、喜好、近况、计划、心情变化等），调用 remember 动作，参数 { "text": "要记住的事" }，用一句简短的中文写清。没有就什么都不做。

${fillTemplate(pack.prompt.redirectLine, { name })}`;
}

/**
 * 需要角色先开口时的开场（首次进入、距上次互动超过 30 分钟或时段明显
 * 变化；短间隔或上次开场还没被回应时不生成，见 actions 的
 * startOpening 判定）。内容现生成——贴合当前时段与场景的样子、
 * 角色的档案与作息，以及和对方的历史与记忆；上几次的开场
 * 也给出来，让这次换一个切入点，不重复同一句。场景、作息、性子
 * 的说法在角色包里（prompt.opening*）。
 */
export function openingPrompt(args: {
  openingId: number;
  history: PastTurn[];
  memories: string[];
  /** 同步拼好的一份背景文件原文（长期记忆全文也在里面）；还没同步过为 null。 */
  background: string | null;
  archive: string;
  name: string;
  time: LocalTime;
  /** 上次互动是什么时候、距今多久（lastInteractionLabel 的结果）；第一次见面为 null。 */
  lastInteraction: string | null;
  /** 上几次开场说过的话，最新在前。 */
  previousOpenings: string[];
}): string {
  const name = args.name;
  const moment = momentOf(args.time);
  const date = dateText(args.time);
  const returning = args.history.length > 0 || args.memories.length > 0;
  const previous = args.previousOpenings.length
    ? args.previousOpenings.map((t) => `- ${quote(t)}`).join("\n")
    : "（没有）";
  const relation = returning ? pack.prompt.openingRelationReturning : pack.prompt.openingRelationFirst;

  return `${fillTemplate(pack.prompt.openingIntro, {
    title: character.title,
    name,
    datePrefix: date ? `${date}，` : "",
    period: moment.period,
    clock: moment.clock,
    tzSuffix: args.time.timezone ? `（${args.time.timezone}）` : "",
    lastSuffix: args.lastInteraction
      ? fillTemplate(pack.prompt.openingLastSuffix, { last: args.lastInteraction })
      : "",
    room: moment.room,
  })}

${relation}

${archiveSection(pack.prompt.archiveIntroOpening, name, args.archive)}

${backgroundSection(name, args.background)}

${fillTemplate(pack.prompt.memoriesHeading, { name })}
${memoriesText(args.memories)}

## 最近的对话
${historyText(args.history, name) || "（还没有聊过）"}

${pack.prompt.previousOpeningsHeading}
${previous}
${pack.prompt.previousOpeningsNote}

## 要做的事
${fillTemplate(pack.prompt.openingTask, { name, openingId: String(args.openingId), emotions: emotionsText() })}`;
}

/**
 * 共享记忆同步的任务提示：整份模板在角色包里（sync.prompt），
 * 这里只填标题、名字和上一份近况。同步的来历与拼法说明见角色包
 * copy.ts 里 syncCopy 的注释。
 */
export function syncPrompt(args: {
  name: string;
  /** 上一份近况，最新在前；还没有时为空。 */
  previous: { topic: string; text: string }[];
}): string {
  const previous = args.previous.length
    ? args.previous.map((item) => `- [${item.topic}] ${quote(item.text)}`).join("\n")
    : "（还没有同步过，这是第一份）";
  return fillTemplate(pack.sync.prompt, { title: character.title, name: args.name, previous });
}
