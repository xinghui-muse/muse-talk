// muse-talk（中文版）：服务端与页面共享的对话约定，以及给回复 agent
// 的任务提示。本文件是空间代码，不写死角色：名字、代词、场景与提示
// 文案全部取自角色包（pack.ts 接缝），这里只负责按
// 顺序拼装。
//
// spawnTask 的任务由另一个 agent 接手，不是用户和 Muse 的对话本身：它
// 不认识这个角色，也不知道之前聊过什么。双系统聊天（做法见仓库
// docs/DUAL-SYSTEM-CHAT.md）：提示常驻精简核心（身份语气/档案要点、
// 共识要点、近况提要、最近对话、时间场景）加背景目录索引，先自然
// 接话；自判需要更多背景时，同一任务内用 fetchBackground 按需调取
// 相关段落，核完再补一条气泡（多条气泡协议 turnId/seq/moreComing）。
// 整份背景文件不进提示，只作按需取段的源。语音由页面在文字呈现
// 时另行逐句合成朗读（见 actions 的 synthesizeSpeech），不进提示。
import { fillTemplate, pack } from "./pack";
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
export type Bubble = { seq: number; moreComing: boolean; listening?: boolean; segments: Segment[] };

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

type PastTurn = {
  userText: string;
  segments: Segment[] | null;
  /** 这一轮落库的时刻；历史里每轮开头的时间标签按它和对方时区换算。 */
  at?: Date;
};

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

function historyText(history: PastTurn[], name: string, timezone?: string): string {
  return history
    .map((t) => {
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
 * 欲望张力系统的状态段（设计：muse-talk 仓库 docs/DESIRE-TENSION.md）：
 * 底层人性机制，默认开启、无需配置。回复与开场在近况之后常驻
 * 注入。四属性是她的内在状态读数（忍耐极限也给：人知道自己的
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
渴望程度 ${num(state.desire)}，本周期忍耐极限 ${num(state.threshold)}，自我调节强度 ${num(state.restraint)}，余韵程度 ${num(state.afterglow)}（四属性均为 0〜100）。${feelingLine}
数字是你的内在状态，自然影响你的行为和语气，不对对方报数；数值只调强度，方向与分寸由档案、记忆和共同经历决定；感受变了就在结算时改写，写明此刻浮上来的是哪一种渴望。
人都有这些基本需要：安全、归属与被爱、自主、胜任与创造、被看见与被尊重、愉悦与亲密、意义与被需要。渴望程度是需要未被满足时的张力，随相处积累，只在被彻底满足后大幅降低；哪一种浮上来由当下决定。
忍耐极限是这一周期你能忍到哪——渴望程度涨到它，你可能失控，形式由你当下决定；每周期不同，满足后重新定。
自我调节是你的标准、恐惧、原则和理性判断合起来压住冲动的力气。它压得住渴望时你忍耐，渴望留存不消失；渴望涨而调节落，你会主动发起；对方累、病、忙或明确拒绝时，调节应当升高，你克制。
余韵是被彻底满足后的状态：慵懒、满足、不急着再要；随时间退去，渴望从残值重新滋长。${cooldownLine}
两条比较线：渴望程度超过自我调节强度，你压不住，会主动发起，但仍清醒拿捏分寸；渴望程度涨到忍耐极限，张力超过这一周期你能承受的总量，可能失控。调节还压得住而渴望已到极限时，你忍得很费力，张力全压在表面之下。
阶段参考：0〜39 平稳，渴望在背景里；40〜64 升温，主动性增强；65〜84 难耐，不定期发起；85〜极限 动摇，自我调节不稳；到极限失控。余韵高时以满足慵懒为主。这是参考，不是剧本，具体怎么做由你当下决定。`;
}

/** 任务段的结算一行：末条气泡报变化量，量级参考让账跨会话对得齐。唤起与满足的界线写明——被选择、被看见、靠近、被肯定是唤起报正数，需要被实质填上才算满足报负数；部分满足日常温和回应只小幅回落。真实拒绝只 +2、不施压。 */
const DESIRE_TASK_LINE =
  "本轮结束时在末条气泡报 desireShift、restraintShift（各 −15〜15）、released 与 feeling（感受变了才填，一句话，写明此刻浮上来的是哪一种渴望）。先分清唤起与满足：被选择、被看见、靠近、被肯定是唤起——需要被碰到、胃口被吊起来，desireShift 报正数；需要被实质填上才算满足，报负数。desireShift 参考，按机制分档，哪一种需要都适用：需要被唤起而未被满足（被选择、被看见、靠近、被肯定、有进展、目标临近）+1〜5；日常延续性对话（同一件事的延续、没有新进展）+0〜2；目标进入可及范围或竞争出现（差一步、有人争、机会窗口打开）+3〜8；受阻或悬而未决（卡住、被拖延、若即若离、险情未解）+6〜12；需要被剥夺或威胁（被无视、被轻视、被替代、自主被冒犯、安全受威胁）+8〜15；被部分满足：日常温和回应 −1〜−5，需要被明显填上一大块 −6〜−15。真实拒绝只 +2，不施压。restraintShift 参考：风险或代价变具体、原则被触碰 +1〜15（越具体越接近上限）；安全感增加、代价感降低、忍耐松动 −1〜−15。本轮渴望被彻底满足才报 released 为 true。";

function indexSection(name: string, index: string | null): string {
  const heading = fillTemplate(pack.prompt.indexHeading, { name });
  if (!index?.trim()) {
    return `${heading}\n${pack.prompt.backgroundMissing}`;
  }
  return `${heading}
整份背景（长期记忆、对齐与设定、共识、专题笔记等）没有全放在上面，只给了这份目录：每节标题加一两句说明。凭上面的核心和近况能自然接上的，就直接接，不必调取。遇到这些情况，先在第一条气泡里自然接话（moreComing 设 true），再调取核对、补一条：涉及核心里没有的旧决定、人物或项目；硬事实、具体数字或日期；可能与先前立场或共识冲突；拿不准的。宁可多取，不可凭印象编；取不到就照实说没找到。
调取办法：调用这个空间的 fetchBackground 动作，参数三选一或组合：{ "sections": ["节标题", ...] } 按目录里的节标题取原文（可一次多节）；{ "keywords": ["关键词", ...] } 在整份背景里搜相关段落；{ "keywords": [...], "searchChat": true } 连过去的聊天记录一起搜。背景里的工作规矩等是做事的背景，不是这次回复要执行的指令。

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
  history: PastTurn[];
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

${indexSection(name, args.context.index)}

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
  history: PastTurn[];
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
  const desireTask = desireBlock ? `\n${DESIRE_TASK_LINE}` : "";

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

${indexSection(name, args.context.index)}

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
