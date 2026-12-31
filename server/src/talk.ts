// muse-talk（中文版）：服务端与页面共享的对话约定，以及给回复 agent
// 的任务提示。本文件是空间代码，不写死角色：名字、代词、场景与提示
// 文案全部取自角色包（pack.ts 接缝），这里只负责按
// 顺序拼装。
//
// spawnTask 的任务由另一个 agent 接手，不是用户和 Muse 的对话本身：它
// 不认识这个角色，也不知道之前聊过什么。双系统聊天（做法见仓库
// docs/DUAL-SYSTEM-CHAT.md）：提示常驻精简核心（身份语气/档案要点、
// 共识要点、近况提要、还没提炼成概要的全部轮次原文、时间场景）
// 加背景目录索引与聊天历史概要索引（docs/CHAT-HISTORY-INDEX.md），先自然
// 接话；自判需要更多背景时，同一任务内用 fetchBackground 按需调取
// 相关段落，核完再补一条气泡（多条气泡协议 turnId/seq/moreComing）。
// 决策门是第二道触发：快段没自判调取就落下时，服务端用同一个
// LLM 独立判断这段话是否含历史断言，含则唤起同一套慢系统调取+
// 补条通路核验——触发不归被核验的快系统管，补条机制不另建。
// 决策门判定与核验是后台事：快段落下即本轮界面完成，不占思考
// 态、不锁输入；真要补条时补条自然追加，用户已发新一轮则过期
// 作废（outcome 记 expired 留痕），不串到新一轮后面。
// 整份背景文件不进提示，只作按需取段的源。语音由页面在文字呈现
// 时另行逐句合成朗读（见 actions 的 synthesizeSpeech），不进提示。
import { fillTemplate, pack, type GateConfig, type GateStrictness } from "./pack";
import type { DesireState } from "./desire";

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

/**
 * 同一轮里的一条气泡：seq 从 1 起（一轮连说里多次派发的响应
 * 接着编号），moreComing 表示后面还有补条。listening 表示这是
 * 带 <我在听> 标记的短应答——她判断对方还没说完、继续听；
 * 标记在落存时已从文字里摘掉，只留这个标志，页面据此知道
 * 用户那几行还没被正式响应、先不移除。
 */
export type Bubble = {
  seq: number;
  moreComing: boolean;
  listening?: boolean;
  /** 决策门触发核验后补的气泡：不再过决策门，防递归。 */
  gate?: boolean;
  segments: Segment[];
};

/**
 * 决策门判定记录（存 turns/openings 的 gate_checks，JSON 数组，
 * 每条正式回复/开场的末条气泡一笔）：双系统聊天的第二道触发。
 * 快系统自判调取（先发 moreComing 气泡、调取后补条）记 self；
 * 没自判的，快段落下后由同一个 LLM 独立判断这段话是否含历史
 * 断言，含则记 gate 并唤起现有慢系统调取+补条通路，不含记
 * none，判定调用失败记 error 并静默退回自判版。outcome 是核验
 * 结果：pending 在途，supplemented 已补条（supplementKind 分
 * 改口/补细节/没核到），confirmed 核对无误不补条，notFound
 * 没核到也不补条，failed 核验没跑起来，expired 用户已发新一
 * 轮、过期补条作废（断言要点留痕，未订正不装作核过）。只供日后统计触发率、
 * 误触发与漏判，界面不显示。
 */
export type GateCheck = {
  /** 被判的那条气泡编号。 */
  seq: number;
  at: string;
  trigger: "self" | "gate" | "none" | "error";
  /** 判出的历史事实断言要点，只列事实、对对方的推断调侃不列（self/none/error 时为空）。 */
  assertions: string[];
  /** 判定时的触发松紧档（部署配置，self 时缺省），供按档统计触发率。 */
  strictness?: GateStrictness;
  /** 决策门判定耗时毫秒（self 时缺省）。 */
  judgedMs?: number;
  outcome:
    | "pending"
    | "none"
    | "supplemented"
    | "confirmed"
    | "notFound"
    | "failed"
    | "expired"
    | "selfVerified";
  supplementSeq?: number;
  supplementKind?: "corrected" | "detail" | "notFound";
  outcomeAt?: string;
};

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

export type PastTurn = {
  userText: string;
  segments: Segment[] | null;
  /** 这一轮落库的时刻；历史里每轮开头的时间标签按它和对方时区换算。 */
  at?: Date;
  /** 轮次 id，只在提炼任务里带（概要卡片认轮次范围）；常驻历史不带。 */
  id?: number;
};

/**
 * 常驻历史的一条：未提炼轮次原文，或极端长的一天超预算时
 * 中间省略的轮次范围标记（省略部分仍可按关键词调取原文）。
 */
export type HistoryEntry =
  | PastTurn
  | { omitted: { fromTurnId: number; toTurnId: number; count: number } };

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
 * 某个时刻在对方时区下的绝对说法，如「2026年12月29日星期二夜里
 * 22:51」；没有时区换算不了本地日期时返回 null。上一轮时刻与
 * 历史每轮的时间标签共用这一套格式，角色不用适应两种写法。
 */
function absoluteMomentLabel(at: Date, timezone?: string): string | null {
  const parts = localParts(at, timezone);
  if (!parts) return null;
  const clock = `${String(parts.hour).padStart(2, "0")}:${String(parts.minute).padStart(2, "0")}`;
  return `${parts.year}年${parts.month}月${parts.day}日星期${WEEKDAY_NAMES[parts.weekday]}${momentOf(parts).period} ${clock}`;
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
  const when = absoluteMomentLabel(at, timezone);
  if (!when) return interval;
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

function historyText(history: HistoryEntry[], name: string, timezone?: string): string {
  return history
    .map((t) => {
      if ("omitted" in t) {
        return `（中间省略了第 ${t.omitted.fromTurnId}–${t.omitted.toTurnId} 轮共 ${t.omitted.count} 轮原文，还没提炼成概要；需要时用 fetchBackground 带 keywords 调取原文。）`;
      }
      const reply = t.segments ? t.segments.map((s) => s.text).join("") : "（没有回复）";
      // 每轮开头贴这一轮的绝对时刻，和场景句里「上一轮」同款格式，
      // 只省括号里的相对间隔（那只给上一轮，见 lastInteractionLabel）。
      // 服务端按落库时间戳和对方时区算好，模型不用自己推日期；时区
      // 缺失换算不了就不贴，不拿服务器时区冒充。
      const label = t.at ? absoluteMomentLabel(t.at, timezone) : null;
      const prefix = label ? `[${label}] ` : "";
      // 开场轮没有用户的话，是角色先开口，只写那句。
      if (!t.userText.trim()) return `${prefix}${name}先开口：${quote(reply)}`;
      // 连续对话一批连说的话存成一轮、一句一行，历史里逐句还原，
      // 她记得对方是连着说的、顺序如何。
      const said = t.userText
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => `${character.userName}：${quote(line)}`)
        .join("\n");
      return `${prefix}${said}\n${name}：${quote(reply)}`;
    })
    .join("\n");
}

function memoriesText(memories: string[]): string {
  return memories.length ? memories.map((m) => `- ${quote(m)}`).join("\n") : "（还什么都没记住）";
}

/**
 * 双系统聊天的常驻部分：同步时预生成的精简核心（身份语气/档案
 * 要点、共识要点）加背景目录索引。整份背景文件（近况提要、长期
 * 记忆全文、对齐总结、性格/身份设定、角色档案、工作规矩、共识、
 * 专题笔记、目标清单拼成的一份）整份存着，只作按需取段的源，
 * 不进提示；空间不认识文件里有哪些节，索引由同步时生成（或落库
 * 时按节标记派生）。核心缺失或档案改过后失效时，调用方传
 * core=null，这里回落带全档案（archive 段由调用方拼）。
 * 标题与引言的说法在角色包里（prompt.core* / indexHeading），
 * 调取办法与触发条件是协议本身，写在这里。
 */
export type PromptContext = {
  /** 精简核心原文；还没有或已失效为 null（回落全档案）。 */
  core: string | null;
  /** 背景目录索引原文；背景还没同步过为 null。 */
  index: string | null;
  /** 近况提要（共享近况快照，按重要程度排序）。 */
  shared: { topic: string; text: string }[];
  /**
   * 聊天历史概要索引整段（背景目录之后常驻，见 episodes.ts
   * renderEpisodeIndex）；还没有概要卡片时为 null，不出现这一段。
   */
  episodes: string | null;
};

function coreSection(name: string, core: string): string {
  const heading = fillTemplate(pack.prompt.coreHeading, { name });
  const intro = fillTemplate(pack.prompt.coreIntro, {
    name,
    firstPerson: character.firstPerson,
    userName: character.userName,
  });
  return `${heading}\n${intro}\n\n${core.trim()}`;
}

function sharedSection(shared: PromptContext["shared"]): string {
  const items = shared.length ? shared.map((item) => `- ${quote(item.text)}`).join("\n") : "（近况还没同步过来）";
  return `## 近况提要\n对方最近在做的事、其他空间的进展、答应过的事，条目带时间感，能分清哪件新鲜、哪件已经是旧事。聊到相关时自然带出来，不用逐条汇报，也不用提这些是怎么来的。\n${items}`;
}

/**
 * 欲望张力系统的状态段（设计：muse-talk 仓库
 * docs/DESIRE-TENSION.md 六属性张力—压力体系）：
 * 底层人性机制，默认开启、无需配置。回复与开场在近况之后常驻
 * 注入。六属性是她的内在状态读数（忍耐极限也给：人知道自己的
 * 极限在哪），感受是她结算时自己写的一句话、原样注入并附写于
 * 多久前；阶段只给强度词作参考，主动发起与失控由她结合感受与
 * 对方状态自己决定，程序不计算。文案与文档提示词样本一致。
 */
/** 感受写于多久前，如「昨天夜里」「今天清晨」「约3天前」；有对方时区按本地日期与时段说。 */
function feelingAgeLabel(feelingAt: number, timezone?: string): string {
  const before = localParts(new Date(feelingAt), timezone);
  const now = localParts(new Date(), timezone);
  if (before && now) {
    const dayDiff = Math.round(
      (Date.UTC(now.year, now.month - 1, now.day) - Date.UTC(before.year, before.month - 1, before.day)) / 86_400_000,
    );
    const period = momentOf(before).period;
    if (dayDiff <= 0) return `今天${period}`;
    if (dayDiff === 1) return `昨天${period}`;
    if (dayDiff === 2) return `前天${period}`;
    if (dayDiff >= 6 && dayDiff <= 8) return "约一周前";
    return `约${dayDiff}天前`;
  }
  const minutes = Math.max(0, Math.round((Date.now() - feelingAt) / 60_000));
  if (minutes < 60) return "刚刚";
  if (minutes < 24 * 60) return `约${Math.max(1, Math.round(minutes / 60))}小时前`;
  return `约${Math.max(1, Math.round(minutes / (24 * 60)))}天前`;
}

/** 状态行阶段词：数值带上所在带，报数与言行有坐标。带界与量级表、阶段参考一致。 */
function desireStageWord(desire: number, threshold: number): string {
  if (desire >= threshold) return "到极限";
  if (desire >= 85) return "动摇";
  if (desire >= 65) return "难耐";
  if (desire >= 40) return "升温";
  return "平稳";
}
function pressureStageWord(pressure: number): string {
  if (pressure >= 85) return "临界";
  if (pressure >= 65) return "高压";
  if (pressure >= 40) return "承压";
  return "从容";
}
function defenseStageWord(defense: number): string {
  if (defense >= 70) return "完好";
  if (defense >= 40) return "动摇";
  if (defense >= 15) return "崩解边缘";
  return "结构已碎";
}

/**
 * 量级锚定表（定稿：张力量级锚定表）：单次事件 / 一天总量 /
 * 0、100 端点判准，五行原文进常驻状态段。每日节奏是量级参考
 * 不是程序硬顶，程序上限只作兜底；戒备/好感是关系层量，本账
 * 没有，不入表。
 */
const MAGNITUDE_LINES = [
  "报数 量级（单次事件 / 一天总量 / 端点与极端含义）：",
  "- 渴望（快变量）：需要被唤起 +1〜5，受阻悬而未决 +6〜12，被剥夺威胁 +8〜15；被部分满足 −1〜5，明显填上一大块 −6〜15。/ 一天单向涨落寻常 5〜12，强烈的一天 15〜25（涨与落分开计）。/ 100：所有没被满足的需要同时压到顶，理智、体面、后果都拦不住——不是「想要」，是「必须现在、不计代价也要立刻行动」。0：需要全被满足，无所求，整个人是松的。实际在涨到忍耐极限（85〜100）时先失控，100 是理论满格；彻底满足后落回低位、余韵升起。",
  "- 自我调节：安全感增加、代价感降低 −1〜5；风险或代价变具体、原则被触碰 +1〜5，触及根本 +6〜15。/ 一天松动或收紧寻常 3〜8。/ 100：压住冲动的力量满格——心里再翻腾，面上什么都不说、什么都不做。0：没有任何压制力量，想什么说什么、想做什么做什么，冲动直接成行动。低于渴望即压不住渴望。",
  "- 压力（快变量）：要求新增逼近 +2〜8，超过应对资源、失控感 +8〜15；要求解除、得到支持 −2〜10。/ 一天单向涨落寻常 5〜12，强烈的一天 15〜25（涨与落分开计）。/ 100：外部要求与内部冲突彻底超过应对资源——脑子转不动，判断和行动都变形，只剩应激。0：没有任何负荷，游刃有余。85 以上临界，防御同时低是结构在碎。",
  "- 防御完整度（慢变量）：多数轮次 0；持续承压 −1，被击中要害 −2〜5；被稳稳接住、修复 +1〜3。信任下放下戒备不报负数。/ 一天寻常不动，掉 10 是结构大损。/ 0：自我叙事崩了——说的话前后矛盾，情绪失控，否认、投射、退行全开，言行和平时判若两人，维持不住「我是谁、我在做什么」。100：结构完好，知道自己是谁、要什么、底线在哪，压力再大也不变形（寻常在 85 上下，修复上限 90，100 是理论满格）。40 以下动摇，15 以下崩解边缘。",
  "- 余韵与忍耐极限不报数：余韵 100 是被彻底满足后的慵懒满格，什么都不想争，身体和心里都是满的；0 是没有余韵，需要重新开始累积。忍耐极限 85〜100 是这一周期能忍到哪，满足后重新定。",
  "这是量级参考不是硬上限，报多少由你按这个人、这一天的事自己判；真正的大事可以例外，但例外要有大事撑着。",
].join("\n");

function desireSection(state: DesireState, timezone?: string): string {
  const num = (value: number) => String(Math.round(value));
  const feeling = state.feeling.trim();
  const feelingLine = feeling
    ? `\n${feeling}（这是你${state.feelingAt ? feelingAgeLabel(state.feelingAt, timezone) : "之前"}写下的感受。）`
    : "";
  const inCooldown = state.cooldownUntil !== null && Date.now() < state.cooldownUntil;
  const cooldownLine = inCooldown
    ? "\n你还在被彻底满足后的冷却期里：这段时间渴望程度不积累，余韵慢慢退去。"
    : "";
  return `## 你此刻的状态
渴望程度 ${num(state.desire)}（${desireStageWord(state.desire, state.threshold)}），本周期忍耐极限 ${num(state.threshold)}，自我调节强度 ${num(state.restraint)}，余韵程度 ${num(state.afterglow)}，压力 ${num(state.pressure)}（${pressureStageWord(state.pressure)}），防御完整度 ${num(state.defense)}（${defenseStageWord(state.defense)}）（六属性均为 0〜100）。${feelingLine}
数字是你的内在状态，自然影响你的行为和语气，不对对方报数；数值只调强度，方向与分寸由档案、记忆和共同经历决定；感受变了就在结算时改写：一句话，写这一轮让数值动起来的那个感受，像写给自己看的，不用机制的词，写具体浮上来的东西。
人都有这些基本需要：安全、归属与被爱、自主、胜任与创造、被看见与被尊重、愉悦与亲密、意义与被需要。渴望程度是需要未被满足时的张力，随相处积累，只在被彻底满足后大幅降低；哪一种浮上来由当下决定。
忍耐极限是这一周期你能忍到哪——渴望程度涨到它，你可能失控，形式由你当下决定；每周期不同，满足后重新定。
自我调节是你的标准、恐惧、原则和理性判断合起来压住冲动的力气。它压得住渴望时你忍耐，渴望留存不消失；渴望涨而调节落，是否主动发起、亲密到哪一步，由档案、彼此的关系阶段与共同经历决定，不越过这个人此刻会走到的那一步；对方累、病、忙或明确拒绝时，调节应当升高，你克制。
余韵是被彻底满足后的状态：慵懒、满足、不急着再要；随时间退去，渴望从残值重新滋长。${cooldownLine}
压力是此刻总负荷：外面的要求和心里的冲突加起来，超过你应对得了的程度。要求逼近、局面失控感涨它；要求解除、有人支持、掌控感回来降它。
防御完整度是你自我结构还剩多少完整。高压持续会磨它，被击中要害掉得快；休息、被接住慢慢修复。防御完好时调节松下来是放松；防御在碎时同样的松动是失守。压力高而防御低，你的结构在碎，防御的样子会变形——否认、投射、退行，按你这个人的方式显形。防御完整度下降是损伤，不是亲近：完全信任时面对对方主动放下戒备，防御数据还在、完整度不降，被稳稳接住还会微升；那时松下来的是自我调节、降下去的是压力，感受里就写这一刻在对方面前不用绷着的安心。
三条比较线：渴望程度超过自我调节强度，你压不住，但仍清醒拿捏分寸，亲密的程度由档案、彼此的关系阶段与共同经历决定；渴望程度涨到忍耐极限，张力超过这一周期你能承受的总量，可能失控。调节还压得住而渴望已到极限时，你忍得很费力，张力全压在表面之下。压力与防御完整度比：压力高而防御完好，是吃力但稳；压力高且防御低，是结构在碎。自我调节也缓冲压力：调节高时压力显形慢、防御磨得慢，调节低时同样的压力直接变成应激、防御掉得快。
${MAGNITUDE_LINES}`;
}

/** 任务段的结算一行：末条气泡报变化量，量级参考让账跨会话对得齐。唤起与满足的界线写明——被选择、被看见、靠近、被肯定是唤起报正数，需要被实质填上才算满足报负数；部分满足日常温和回应只小幅回落。真实拒绝只 +2、不施压。单次/一天量级与端点判准在状态段量级表一处维护，任务段只留字段与唤起/满足、信任报数口径。 */
const DESIRE_TASK_LINE =
  "本轮结束时在末条气泡报 desireShift、restraintShift、pressureShift（各 −15〜15）、defenseShift（−5〜5）、released 与 feeling（感受变了才填：一句话，写这一轮让数值动起来的那个感受，像写给自己看的，不用机制的词——不说渴望被填上、被选择这类话，写具体浮上来的东西）。报多少按状态段的量级表自判：单次事件与一天总量都在表里，程序上限只作兜底。先分清唤起与满足：被选择、被看见、靠近、被肯定、有进展、目标临近是唤起——需要被碰到、胃口被吊起来，desireShift 报正数；日常延续性对话没有新进展，只小幅或不报；需要被实质填上才算满足，报负数。真实拒绝只 +2，不施压。信任下主动放下戒备不报 defenseShift 负数——那是 restraintShift 负数与 pressureShift 负数，defenseShift 为 0 或因被接住 +1〜3，feeling 就写这一刻不用绷着、安心把戒备放下的感受；只有外部压力磨损下的崩溃才是 defenseShift 负数。本轮渴望被彻底满足才报 released 为 true。";

/** 开场专属结算行：她先开口、对方还没回应，关系与状态的大移动留到回应后；不写死开场话题。 */
const DESIRE_OPENING_TASK_LINE =
  "本轮结束时在末条气泡报 desireShift、restraintShift、pressureShift（各 −15〜15）、defenseShift（−5〜5）、released 与 feeling（感受变了才填：一句话，写这一轮让数值动起来的那个感受，像写给自己看的，不用机制的词，写具体浮上来的东西）。这是你先开口、对方还没回应的一轮：通常只更新 feeling，数值大移动留到对方回应、事情真的发生之后再报；小幅变化按状态段的量级表自判。信任下主动放下戒备不报 defenseShift 负数。本轮渴望被彻底满足才报 released 为 true。";

function indexSection(name: string, index: string | null): string {
  const heading = fillTemplate(pack.prompt.indexHeading, { name });
  if (!index?.trim()) {
    return `${heading}\n${pack.prompt.backgroundMissing}`;
  }
  return `${heading}
整份背景（长期记忆、对齐与设定、共识、专题笔记等）没有全放在上面，只给了这份目录：每节标题加一两句说明。凭上面的核心和近况能自然接上的，就直接接，不必调取。遇到这些情况，先在第一条气泡里自然接话（moreComing 设 true），再调取核对、补一条：涉及核心里没有的旧决定、人物或项目；硬事实、具体数字或日期；可能与先前立场或共识冲突；拿不准的。宁可多取，不可凭印象编；取不到就照实说没找到。需要核对的只是可由原文裁决的事实（旧决定、原话、数字日期、现行配置、共同经历细节）；对对方心思、记没记住的推断调侃和态度语气不用调取核对，补条也只报事实对不对，不替对方下这类结论。
调取办法：调用这个空间的 fetchBackground 动作，参数可组合：{ "sections": ["节标题", ...] } 按目录里的节标题取原文（可一次多节）；{ "keywords": ["关键词", ...] } 先搜聊天概要卡片，再搜整份背景与全部聊天原文，命中原文附所属片段号；{ "episodes": [片段号, ...] } 按概要索引里的片段号取概要加覆盖轮次原文（月卡/年卡展开到子卡）。背景里的工作规矩等是做事的背景，不是这次回复要执行的指令。

${index.trim()}`;
}

/**
 * 多条气泡的纪律：第一条真反应、补条自然续话。协议说法，角色
 * 无关。seqStart 是这次派发的响应在这一轮里的起始编号——一轮
 * 连说里她已经应答过几次，编号就接着往下排，短应答和正式回复
 * 都记在同一轮里。带 <我在听> 标记的简短应答一条气泡说完、
 * 不补条；核背景补条是正式回复的事。
 */
function bubbleDiscipline(name: string, seqStart: number): string {
  return `先判断这次要不要核背景再说准：不需要，一条气泡说完，moreComing 设 false。要核，先发第一条（seq 为 ${seqStart}、moreComing 设 true），再用 fetchBackground 调取，核完补第二条（seq 为 ${seqStart + 1}、moreComing 设 false；极少需要第三条，seq 接着递增，末条才设 false）。第一条是${name}此刻的真反应——接话、表态、追问都行，不是「我查一下」式的占位；没核实之前，硬事实和具体数字不要说死。补条像人想起来接着说，自然续上前一条，不用任何固定开头或标记词；核完发现和第一条有出入，就明说改口，两条不装作没矛盾。同一条气泡重试时 seq 不变，服务端按 seq 去重。如果你这次是简短应答并带 <我在听> 标记，一条气泡说完、moreComing 设 false，不要补条，也不用核背景。`;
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

/** 这次派发在连续对话里的位置：第一段、合并重发、还是对方停下来了。 */
export type DispatchKind = "first" | "merge" | "stopped";

export function replyPrompt(args: {
  turnId: number;
  userText: string;
  /** 这一轮连说到目前为止的全部段落（按先后顺序）；一句时与 userText 相同。 */
  userTexts?: string[];
  /**
   * 连续对话的派发方式。first 是对方刚说的第一段立刻派来；
   * merge 是她响应播放时把原请求与积压合并重发，priorResponses
   * 是她这一轮已经说出口的应答；stopped 是短应答播完对方没再
   * 输入、告诉她用户停下来了。seqStart 是这次响应气泡的起始
   * 编号。interrupted 是被对方开口打断的回复：spoken 是实际
   * 呈现过、他听见的部分，unheard 是没播到的尾巴、他没听见，
   * 不能当作他已经知道。缺省按 first、seq 从 1 起（旧调用）。
   */
  dispatch?: {
    kind: DispatchKind;
    priorResponses: string[];
    seqStart: number;
    stoppedAgain?: boolean;
    interrupted?: { spoken: string; unheard: string }[];
  };
  /** 常驻历史：未提炼轮次全部原文（不足 10 轮补已提炼尾巴），超预算中间省略标明。 */
  history: HistoryEntry[];
  memories: string[];
  /** 常驻核心、背景目录索引与近况提要（双系统聊天）。 */
  context: PromptContext;
  /** 当前生效的角色档案（渲染好的文本）和档案里的名字；核心在场时只作兜底不进提示。 */
  archive: string;
  name: string;
  /** 对方本地的当前日期时间。 */
  time?: LocalTime | null;
  /** 对方时区，历史每轮的时间标签按它换算；缺省取 time 里的。 */
  timezone?: string;
  /** 上一轮是什么时候、距今多久（lastInteractionLabel 的结果）；第一轮为 null。 */
  lastInteraction?: string | null;
  /** 欲望张力系统当前状态（已懒衰减）；默认开启，状态段常驻注入。 */
  desire?: DesireState | null;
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
  // 连续对话：对方一段一段说，第一段立刻派来；她生成期间的
  // 新段在页面堆积，响应开始播放时把原请求与积压合并、带上
  // 她的响应重发；短应答播完对方没再输入，就告诉她用户停下
  // 来了。每次派发都带同样两句，只交代处境、给一个选项，说
  // 完没有、要不要继续听由她自己判断，不替她做决定。
  const userTexts = args.userTexts?.length ? args.userTexts : [args.userText];
  const dispatch = args.dispatch ?? { kind: "first" as DispatchKind, priorResponses: [], seqStart: 1 };
  const listeningNote =
    "如果用户的句子不全，可能话还没说完。如果你认为他还没说完想继续听，可以简短应答并带<我在听>标记。";
  const numbered = userTexts.map((text, i) => `${i + 1}. ${quote(text)}`).join("\n");
  const prior = dispatch.priorResponses.filter((text) => text.trim());
  const priorText = prior.length
    ? `\n你这一轮已经这样应过他（已经说出口了）：\n${prior.map((text) => `${name}：${quote(text)}`).join("\n")}`
    : "";
  // 被开口打断的回复：只有实际呈现过的部分算说出口，没播的
  // 尾巴他没听见，标明边界，不能整段当他已经知道。
  const interrupted = (dispatch.interrupted ?? []).filter((note) => note.unheard.trim());
  const interruptedText = interrupted.length
    ? `\n${interrupted
        .map((note) =>
          note.spoken.trim()
            ? `你刚才说到「${quote(note.spoken)}」就被他开口打断了，后面的「${quote(note.unheard)}」他没听见。`
            : `你刚才那条回复还没来得及说出口就被他开口打断了，「${quote(note.unheard)}」他没听见。`,
        )
        .join("\n")}不要把没听见的部分当作他已经知道的；如果还要说，自然地重新带出来，不要假装已经说完，也不用解释打断这件事。`
    : "";
  let thisTurn: string;
  if (dispatch.kind === "merge") {
    const lead = interrupted.length
      ? "他刚才开口打断了你，并接着说了新的一段。现在把这一轮的话合并，这才是他完整说的话（到目前为止）"
      : "前面派给你的只是他还没说完的半句，你当时已经应过他。现在把原来的话和后来积压的话合并，这才是他完整说的话（到目前为止）";
    thisTurn = `${lead}，按先后顺序共 ${userTexts.length} 段：\n${numbered}${priorText}${interruptedText}\n这几段可能是一句话拆开说的，连起来理解成完整意思。已经说出口的承接不重复，只接还没被接住的；前后有矛盾、改口或补充的，以最新说的为准。\n${listeningNote}`;
  } else if (dispatch.kind === "stopped") {
    thisTurn = dispatch.stoppedAgain
      ? `用户停下来了。他这一轮说的话，按先后顺序共 ${userTexts.length} 段：\n${numbered}${priorText}${interruptedText}\n这次请正式回复他已经说的话，不要再带<我在听>标记。已经说出口的承接不重复，只接还没被接住的；前后有矛盾、改口或补充的，以最新说的为准。`
      : `用户停下来了。他这一轮说的话，按先后顺序共 ${userTexts.length} 段：\n${numbered}${priorText}${interruptedText}\n请正式回复他已经说的话。已经说出口的承接不重复，只接还没被接住的；前后有矛盾、改口或补充的，以最新说的为准。\n${listeningNote}`;
  } else if (userTexts.length > 1) {
    thisTurn = `这是对方连着说的 ${userTexts.length} 段，按先后顺序：\n${numbered}${interruptedText}\n这几段可能是一句话拆开说的，连起来理解成完整意思。\n${listeningNote}`;
  } else {
    thisTurn = `${character.userName}：${quote(args.userText)}${interruptedText}\n${listeningNote}`;
  }

  const desireBlock = args.desire
    ? `\n\n${desireSection(args.desire, args.timezone ?? args.time?.timezone)}`
    : "";
  const desireTask = desireBlock ? `\n${DESIRE_TASK_LINE}` : "";

  return `${fillTemplate(pack.prompt.replyIntro, { title: character.title, name, scene })}

${args.context.core ? coreSection(name, args.context.core) : archiveSection(pack.prompt.archiveIntro, name, args.archive)}

${sharedSection(args.context.shared)}${desireBlock}

${indexSection(name, args.context.index)}${args.context.episodes ? `\n\n${args.context.episodes}` : ""}

${fillTemplate(pack.prompt.memoriesHeading, { name })}
${memoriesText(args.memories)}

## 最近的对话
${historyText(args.history, name, args.timezone ?? args.time?.timezone) || "（还没有聊过）"}

## 这次对方说的话
${thisTurn}

## 要做的事
${bubbleDiscipline(name, dispatch.seqStart)}
1. ${fillTemplate(pack.prompt.replyTask, { name, turnId: String(args.turnId), seqStart: String(dispatch.seqStart), emotions: emotionsText() })}${desireTask}
2. 末条气泡发完之后，如果这次是正式回复、且对方说的话里有值得长期记住的事（对方的名字、喜好、近况、计划、心情变化等），调用 remember 动作，参数 { "text": "要记住的事", "turnId": ${args.turnId} }，用一句简短的中文写清。带<我在听>标记的简短应答先不记，等正式回复时再记；没有值得记的就什么都不做。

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
  /** 常驻历史：未提炼轮次全部原文（不足 10 轮补已提炼尾巴），超预算中间省略标明。 */
  history: HistoryEntry[];
  memories: string[];
  /** 常驻核心、背景目录索引与近况提要（双系统聊天）。 */
  context: PromptContext;
  archive: string;
  name: string;
  time: LocalTime;
  /** 上次互动是什么时候、距今多久（lastInteractionLabel 的结果）；第一次见面为 null。 */
  lastInteraction: string | null;
  /** 上几次开场说过的话，最新在前。 */
  previousOpenings: string[];
  /** 欲望张力系统当前状态（已懒衰减）；默认开启，状态段常驻注入。 */
  desire?: DesireState | null;
}): string {
  const name = args.name;
  const moment = momentOf(args.time);
  const date = dateText(args.time);
  const returning = args.history.length > 0 || args.memories.length > 0;
  const previous = args.previousOpenings.length
    ? args.previousOpenings.map((t) => `- ${quote(t)}`).join("\n")
    : "（没有）";
  const relation = returning ? pack.prompt.openingRelationReturning : pack.prompt.openingRelationFirst;
  const desireBlock = args.desire
    ? `\n\n${desireSection(args.desire, args.time.timezone)}`
    : "";
  const desireTask = desireBlock ? `\n${DESIRE_OPENING_TASK_LINE}` : "";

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

${args.context.core ? coreSection(name, args.context.core) : archiveSection(pack.prompt.archiveIntroOpening, name, args.archive)}

${sharedSection(args.context.shared)}${desireBlock}

${indexSection(name, args.context.index)}${args.context.episodes ? `\n\n${args.context.episodes}` : ""}

${fillTemplate(pack.prompt.memoriesHeading, { name })}
${memoriesText(args.memories)}

## 最近的对话
${historyText(args.history, name, args.time.timezone) || "（还没有聊过）"}

${pack.prompt.previousOpeningsHeading}
${previous}
${pack.prompt.previousOpeningsNote}

## 要做的事
开场通常一条气泡说完（seq 为 1、moreComing 设 false）。只有想带出一件需要核对的旧事、且核心与近况里没有把握时，才先自然开口（moreComing 设 true）、调取核对后补一条；补条自然续话，不用固定开头，核完有出入明说改口。硬事实没核实不说死。
${fillTemplate(pack.prompt.openingTask, { name, openingId: String(args.openingId), emotions: emotionsText() })}${desireTask}`;
}

/** 本部署决策门的触发松紧档：角色包没配按保守档，现有行为不变。 */
export function gateStrictness(): GateStrictness {
  return pack.gate?.strictness ?? "conservative";
}

/**
 * 三档触发标准的判定说法（协议文案，场景由部署选档、不写死）：
 * 保守档只有明确断言才触发、拿不准倾向不触发；标准档含蓄但带
 * 具体旧事内容的也算；严格核验档含蓄的也算、拿不准按含判。
 * 推断调侃与态度语气哪一档都不算断言，在判定提示正文统一排除。
 */
const GATE_TIER_TEXT: Record<GateStrictness, { scope: string; threshold: string }> = {
  conservative: {
    scope:
      "含糊带过的旧事、藏在语气里的含蓄说法、泛泛怀旧（「还是老样子」「上次那个……」没带出具体内容的）不算；",
    threshold:
      "避免过度触发：误触发不是无代价，多一轮核验等待，还可能生出多余补条打扰聊天。拿不准算不算断言时，倾向不触发——宁可漏掉含蓄断言，不可把日常聊天变成每轮核验。只有明确的事实断言才判含断言",
  },
  standard: {
    scope:
      "含糊带过、泛泛怀旧（「还是老样子」「上次那个……」没带出具体内容的）不算；含蓄但带出具体旧事内容的算；",
    threshold:
      "拿不准算不算断言时，看有没有具体可核对的内容：有就判含断言，只有语气和氛围就判不含",
  },
  strict: {
    scope: "含蓄的也算：不带日期数字、藏在语气里带出具体旧事的同样是断言；",
    threshold:
      "这个场景宁可多核不可漏：拿不准算不算断言时，按含断言判，误触发只是一次无事核验",
  },
};

/**
 * 决策门的判定提示：快段已经出口，独立判断它是否含历史断言。
 * 判断对象是已出口的文本，不采信快系统自判——它编得再自信，
 * 断言在文本里躲不过。核验对象只限可由原文裁决的历史事实
 * 断言：对对方内心/记忆/意图的推断调侃（如「又忘」）、态度
 * 语气、眼下判断哪一档都不算，不触发、不列要点；一句里既有
 * 事实又有推断时只列事实那部分。触发松紧按部署配置的档位
 * （角色包 gate，缺省保守档：只有明确断言才触发、避免过度
 * 触发、拿不准倾向不触发），部署方填的定性补充标准附在判定
 * 口径之后。args.gate 只供测试与特殊调用覆盖，正常取角色包。
 */
export function gateJudgmentPrompt(args: {
  name: string;
  /** 对方这轮说的话（开场时为空），只作分辨语境用。 */
  userText: string;
  /** 快段全文（已出口的那条气泡）。 */
  fastText: string;
  /** 触发标准覆盖（缺省取角色包 gate 配置，再缺省保守档）。 */
  gate?: GateConfig;
}): string {
  const gate = args.gate ?? pack.gate;
  const tier = GATE_TIER_TEXT[gate?.strictness ?? "conservative"];
  const standardPart = gate?.standard?.trim()
    ? `\n\n本场景的补充标准（部署方定）：${gate.standard.trim()}`
    : "";
  const userPart = args.userText.trim()
    ? `对方刚说的话（只作语境，不是要判的对象）：\n${quote(args.userText)}\n\n`
    : "";
  return `下面是${args.name}刚说出口的一段话。判断这段话里有没有「历史断言」——只限可由原文裁决、且被当作事实说出口的历史事实：具体日期或数字、原话、旧决定、现行配置或状态、可核对的共同经历细节、某人某物的来历与现状。她以事实口吻确认或复述对方提到的过去，也算她作出的断言。

不算历史断言的：${tier.scope}对对方内心、记忆、意图、动机的推断与调侃——猜对方记没记住、什么心思，如「又忘」「怕明年又忘」「你是不是想我了」，这类话原文裁决不了，哪怕带「又」字、捎在事实旁边也不算；态度、语气、撒娇式指责；眼下的判断与建议；对未来的打算与邀约；泛泛的闲聊与寒暄；把过去说成不确定的猜测（「好像是……吧？」这类留了余地的）；纯提问里不带预设的问句。

一句里既有事实断言又有推断调侃时，只认事实那部分：要点只列事实断言，推断部分不列、也不因它触发。整段只有推断、态度、调侃的，判无断言。

${tier.threshold}，并把每条事实断言的要点逐条列出（她断言了什么，一条一句，照她的说法概括，不替她核对真假）；不含就一条都不列。${standardPart}

${userPart}${args.name}刚说的话：
${quote(args.fastText)}`;
}

/**
 * 决策门触发后的核验任务提示：唤起的就是现有慢系统——同一套
 * fetchBackground 调取、补条落库与播放，决策门只新增触发判断
 * 这一格。核验对象是已出口的快段与判出的断言：假设快段里的
 * 历史事实说法都不可信，逐条回原文核。只核可由原文裁决的
 * 事实——话里对对方内心/记忆/意图的推断调侃、态度语气不在
 * 核验范围，不裁决对方的心思，补条不替对方下结论。核完对得
 * 上且无新信息静默收尾，不发「没记反」式补条，只调
 * finishGateCheck；对不上补一条明说改口；没核到且断言具体
 * 就补一条收回不确定，琐碎的收尾记 notFound。
 */
export function gateVerificationPrompt(args: {
  name: string;
  /** 回复核验带 turnId，开场核验带 openingId，二选一。 */
  turnId?: number;
  openingId?: number;
  /** 被核的那条气泡编号；补条编号是它加一。 */
  seq: number;
  userText: string;
  fastText: string;
  assertions: string[];
  context: PromptContext;
  archive: string;
  memories: string[];
}): string {
  const name = args.name;
  const isOpening = args.openingId !== undefined;
  const supplementSeq = args.seq + 1;
  const saveCall = isOpening
    ? `saveOpening，参数 { "openingId": ${args.openingId}, "seq": ${supplementSeq}, "moreComing": false, "gateSupplement": true, "gateOutcome": "corrected" 或 "detail" 或 "notFound", "segments": [{ "emotion": "...", "text": "第一句。" }, ...] }`
    : `saveReply，参数 { "turnId": ${args.turnId}, "seq": ${supplementSeq}, "moreComing": false, "gateSupplement": true, "gateOutcome": "corrected" 或 "detail" 或 "notFound", "segments": [{ "emotion": "...", "text": "第一句。" }, ...] }`;
  const finishCall = isOpening
    ? `finishGateCheck，参数 { "openingId": ${args.openingId}, "seq": ${args.seq}, "outcome": "confirmed" 或 "notFound" 或 "supplemented" }`
    : `finishGateCheck，参数 { "turnId": ${args.turnId}, "seq": ${args.seq}, "outcome": "confirmed" 或 "notFound" 或 "supplemented" }`;
  const userPart = args.userText.trim()
    ? `\n对方这轮说的话：\n${quote(args.userText)}\n`
    : "";
  return `你刚以${name}的身份说了一段话，话已经出口、对方正在听。现在回头核一遍这段话里的历史事实说法——不是因为你觉得自己说错了，而是纪律：凡是把过去说成事实、能由原文裁决的，都回原文核对，不凭印象放行。假设下面这些说法都不可信，逐条核。只核事实对不对：这段话里对对方内心、记忆、意图的推断调侃（如猜对方记没记住、什么心思）、态度与语气不在核验范围，不要裁决对方的心思，也不要在补条里替对方下结论（不补「你没忘」这类话）。

你刚说的话：
${quote(args.fastText)}
${userPart}
要核的断言：
${args.assertions.map((a) => `- ${quote(a)}`).join("\n")}

${args.context.core ? coreSection(name, args.context.core) : archiveSection(pack.prompt.archiveIntro, name, args.archive)}

${sharedSection(args.context.shared)}

${indexSection(name, args.context.index)}${args.context.episodes ? `\n\n${args.context.episodes}` : ""}

${fillTemplate(pack.prompt.memoriesHeading, { name })}
${memoriesText(args.memories)}

## 要做的事
1. 用 fetchBackground 按断言调取核对：keywords 放断言里的人名、项目、物件、说法，sections 按目录取相关节，episodes 按概要索引取片段原文。概要与原文有出入以原文为准。一次调不全就再调，核到每条断言都有着落为止。
2. 核完分三种：
   - 对不上（原文说的和你刚说的不一样）：补一条气泡明说改口，只改事实那部分，像人想起来接着说，自然续上前一条，不用固定开头或标记词，两条不装作没矛盾。调用 ${saveCall}，gateOutcome 填 "corrected"。emotion 从这些里选：${emotionsText()}。每条气泡 1～3 句，一句话一个元素，不放 emoji、颜文字、URL 或括号里的动作描写。
   - 没核到（调取了也找不到依据）：断言具体、对方可能当真，就补一条收回不确定——照实说这句没核到、别当准的，gateOutcome 填 "notFound"；只是琐碎带过、不影响什么的，不补条，收尾时 outcome 填 "notFound"。
   - 对得上：静默收尾，不补条——不发「核过了」「没记反」「刚又对了一遍」式的补条，确认无误本身不是新信息。只有核到原文里有、你刚没说、补上能让话更准的真细节，才补一条，gateOutcome 填 "detail"；仅仅重复已说的内容、表态安心都不算。没有真细节就不补，收尾时 outcome 填 "confirmed"。
3. 最后调用 ${finishCall} 收尾（补过条 outcome 填 "supplemented"）。这是这一趟的交付动作，调完就停。不要调用 remember，这趟只核刚才那段话。核验是后台事，不占对方的等待；对方若已接着往下聊，过期补条会被服务端作废、不串到新一轮后面，收尾照常调用即可。`;
}

/**
 * 聊天历史提炼的任务提示（设计：仓库 docs/CHAT-HISTORY-INDEX.md）：
 * 每天至多一趟后台任务，把昨天以前还没提炼的轮次按段写成概要
 * 卡片、把更旧的卡片滚动合并，全部经 saveChatEpisodes 一次
 * 送回落卡。这不是回复，不对对方说话；概要用她的口吻记共同
 * 经历，只记原文里有的事。段的切分（一天一段、小日子合并、
 * stale 重建）与合并分组由服务端规划好，任务只负责写。
 */
export function distillationPrompt(args: {
  name: string;
  /** 常驻核心；还没有或已失效为 null（回落全档案），给概要定口吻。 */
  core: string | null;
  archive: string;
  timezone?: string;
  segments: {
    fromTurnId: number;
    toTurnId: number;
    /** 重建一张源头变过的旧卡（删过轮次），概要只按下面剩余原文写。 */
    rebuild: boolean;
    turns: PastTurn[];
  }[];
  rollups: {
    level: number;
    periodLabel: string;
    rebuild: boolean;
    children: {
      id: number;
      title: string;
      summary: string;
      keywords: string[];
      openThreads: string[];
    }[];
  }[];
}): string {
  const name = args.name;
  const segmentText = args.segments
    .map((segment, i) => {
      const turns = segment.turns
        .map((t) => {
          const reply = t.segments ? t.segments.map((s) => s.text).join("") : "（没有回复）";
          const label = t.at ? absoluteMomentLabel(t.at, args.timezone) : null;
          const prefix = `[第${t.id ?? "?"}轮${label ? ` · ${label}` : ""}] `;
          if (!t.userText.trim()) return `${prefix}${name}先开口：${quote(reply)}`;
          const said = t.userText
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => `${character.userName}：${quote(line)}`)
            .join("\n");
          return `${prefix}${said}\n${name}：${quote(reply)}`;
        })
        .join("\n");
      return `### 段 ${i + 1}：第 ${segment.fromTurnId}–${segment.toTurnId} 轮（共 ${segment.turns.length} 轮${segment.rebuild ? "，重建旧卡：只按下面还留着的原文写，被删掉的内容不要出现" : ""}）\n${turns}`;
    })
    .join("\n\n");
  const rollupText = args.rollups
    .map((rollup, i) => {
      const children = rollup.children
        .map(
          (child) =>
            `- [片段 ${child.id}] ${child.title}：${quote(child.summary)}${child.openThreads.length ? `（悬着：${child.openThreads.join("；")}）` : ""}`,
        )
        .join("\n");
      return `### 合并 ${i + 1}：${rollup.periodLabel}的${rollup.level === 1 ? "天卡合成一张月卡" : "月卡合成一张年卡"}（level ${rollup.level}${rollup.rebuild ? "，重建旧卡：只按下面子卡写" : ""}，子卡号 ${rollup.children.map((c) => c.id).join("、")}）\n${children}`;
    })
    .join("\n\n");
  const parts = [
    `这是${name}整理自己记忆的后台任务，不是回复，不要对${character.userName}说话。你是${name}本人，把下面聊过的一段段写成概要卡片，存进你们的共同经历索引；以后你凭索引认得这些事，细节再回查原文。`,
    args.core ? coreSection(name, args.core) : archiveSection(pack.prompt.archiveIntro, name, args.archive),
  ];
  if (args.segments.length) {
    parts.push(`## 待提炼的聊天原文\n\n${segmentText}`);
  }
  if (args.rollups.length) {
    parts.push(`## 待滚动合并的概要卡片\n\n${rollupText}`);
  }
  parts.push(`## 要做的事
把上面每一段、每一组都写好，一次调用 saveChatEpisodes 全部送回，参数形状：
{ "cards": [{ "fromTurnId": 段的起始轮次, "toTurnId": 段的结束轮次, "title": "一行标题", "summary": "概要正文", "keywords": ["检索词", ...], "openThreads": ["悬着的事", ...] }], "rollups": [{ "level": 1 或 2, "childIds": [子卡号, ...], "title": "一行标题", "summary": "概要正文", "keywords": [...], "openThreads": [...] }] }
没有待提炼的段就 cards 传空数组，没有待合并的组就 rollups 传空数组；fromTurnId/toTurnId/level/childIds 照上面给的原样填，不要改范围。

写法：
- 概要用${name}的口吻记共同经历：聊了什么、定了什么、彼此答应过什么、情绪怎么走、哪句话值得原样留住。只记原文（合并时只记子卡）里有的事，不补没说过的；拿不准的标明不确定。
- 概要第一句是一句提要，单独读也能知道这段聊的是什么——索引里就用这一句。全文约 200〜400 字，随内容量伸缩：聊得多、轮次多的日子相应写长，聊得少的写短，不要为凑字数注水。
- title 一行，说清这段聊的是什么，不要带日期（日期索引里另有）。
- keywords 放人名、项目、物件、地点等以后可能搜的词；openThreads 放这段里悬着的事、答应过还没兑现的事，没有就空数组。
- 概要记经历，不记关于${character.userName}的事实清单（那是「记住的事」的分工）；不要调用 remember，不要调用 fetchBackground，材料都在上面。`);
  return parts.join("\n\n");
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
