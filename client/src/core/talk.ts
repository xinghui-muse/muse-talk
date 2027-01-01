// 对话核心，皮肤层看到的样子：一个 store，负责发送用户的话、等角色的
// 回复，再把回复逐句呈现，表情跟着每一句的心情切换。声音开着时，
// 每条气泡的句子同时入队并行合成（core/sound），文字节奏跟语音
// 走：每一句都等语音真正开始出声字幕才出现，语音也不抢跑——
// 上一句字幕的最短停留走完才放行下一句出声，当前句还没播完就
// 停在当前句，播完才进下一句，音画对齐；声音关闭时不等待，
// 照常按阅读节奏逐句呈现。重新进入不重播上一段：不需要新开场
// 时最后一号气泡全文直接呈现，停留约 2.5 秒表情转平静、气泡
// 停满 5 秒再 2 秒渐隐（没播过的语音仍补播，补播完再起算
// 停留）。说完停留片刻表情转平静（scheduleRest），气泡的
// 停留与渐隐由皮肤的 Stage 自己计时。
//
// 连续对话：她生成或朗读期间输入不锁，用户可以连着说，一句
// 话也可以拆成多段慢慢发（为长语音切段转写准备，转好一段发
// 一段）。第一段立刻派给她生成响应；生成期间的新段在客户端
// 堆积、不发。她的响应开始播放的同时，把原请求文字与积压
// 文字合并、带上她的响应文字再次派给她，说明前面是还没说完
// 的半句、这才是用户完整说的话；之后同理，每次响应播放时
// 合并堆积重发，直到正式回复且无积压。正式回复（或开场、
// 重播）播放时用户开口发来新段，就打断让位：取消当前与排队
// 的正式气泡、停掉语音，累积段落立刻走同样的合并派发，不等
// 播完；短应答播放时不打断，照旧堆积、播完合并。下一条响应
// 已在生成时只停当前播放，新段堆积，生成中的响应开始播放时
// 照旧合并。被打断的回复只有实际呈现过的部分算说出口，没播
// 的尾巴在派发时标明用户没听见。每次派发提示都带两
// 句：「如果用户的句子不全，可能话还没说完。如果你认为他
// 还没说完想继续听，可以简短应答并带<我在听>标记。」说完
// 没有、要不要继续听由她自己判断，不替她做决定。带标记的是
// 短应答（现生成、带语音、进聊天记录），正式回复不带标记；
// 哪种响应到了都立刻清掉它接住的那几行用户气泡——回复到
// 了就说明话递到了，自己的文字还挂着容易误以为没发出去又
// 重发；还没被接住的积压行留着。标记不显示在文字里（服务
// 端落存时摘掉）。短应答播
// 完没有新输入（也没在打字），发「用户停下来了」给她正式
// 回复。合并重发提示写明已说出口的承接不重复、改口以最新
// 为准。一轮连说共用一条记录：用户段落累积、短应答与正式
// 回复接着编号。这一轮的状态存本地，刷新/重进后气泡、积压
// 和在途的响应都接得上。
// 名字、代词相关文案与本地存储键取自角色包（client/src/pack.ts）。
// 决策门判定/核验是后台事，不占界面思考态：快段落下即本轮
// 完成（状态回「在呢」、气泡无等待三点、输入可用），后台静默
// 轮询，核验真要补条时补条作为新气泡自然追加、追加前不预告
// 等待，核对无误全程无感。用户在核验完成前发了新一轮，过期
// 补条作废、不串轮（服务端记 expired）。快系统自判调取的补条
// 等待（气泡 moreComing）保持思考态不变——那是她明确说还有
// 下文。刷新后不因后台核验在途恢复思考态，补条已落正常显示。
//
// 逐句呈现与回落平静的节奏与 worldsim-web 聊聊同构，时序常量从
// 共用移植的 chat/timing 引（边界见 client/src/chat/SYNC.md）。
//
// 皮肤层用 useTalk() 读状态，用 talk 的方法操作。
import { useSyncExternalStore } from "react";
import { api } from "../api";
import { EXPRESSION_FADE, REST_AFTER, readingTime } from "../chat/timing";
import { EMOTIONS, type Bubble, type Emotion, type Segment } from "../../../server/src/talk";
import { pack } from "../pack";
import { sound } from "./sound";
import type { VoiceTraceContext } from "./voiceTiming";

export { EMOTIONS };
export type { Bubble, Emotion, Segment };

export type Turn = {
  id: number;
  /** turn 是用户说的一轮，opening 是角色先开口的开场，note 是
   *  他不在时她留的话（后两者 userText 为空）。连续对话里一
   *  批连说的话是一轮，userText 里一句一行。 */
  kind: string;
  openingId: number | null;
  /** 留话所属串；普通轮次为 null。 */
  threadId: number | null;
  readAt: string | null;
  closedAt: string | null;
  noteEmotion: string | null;
  userText: string;
  createdAt: string;
  dispatched: boolean;
  segments: Segment[] | null;
  /** 多条气泡（seq/moreComing）；旧记录为 null，按单条处理。 */
  bubbles: Bubble[] | null;
  moreComing: boolean;
  /** 决策门判定/核验在后台跑：不显示思考、不锁输入，后台静默
   *  轮询补条。自判补条在途时为 false，等待照旧显示。 */
  gatePending: boolean;
  repliedAt: string | null;
  error: string | null;
};

/**
 * 一轮的气泡列表：新记录用 bubbles，旧记录把 segments 当单条。
 * <我在听> 标记服务端落存时已摘掉、只留 listening 标志；这里
 * 再兜底摘一次，标记永远不显示、不念出来。
 */
export function bubblesOf(turn: Pick<Turn, "bubbles" | "segments">): Bubble[] {
  const raw = turn.bubbles?.length
    ? [...turn.bubbles].sort((a, b) => a.seq - b.seq)
    : turn.segments?.length
      ? [{ seq: 1, moreComing: false, segments: turn.segments }]
      : [];
  return raw.map((bubble) => {
    let listening = bubble.listening ?? false;
    const segments = bubble.segments
      .map((seg) => {
        if (/<\s*我在听\s*>/.test(seg.text)) listening = true;
        return { ...seg, text: seg.text.replace(/<\s*我在听\s*>/g, "").trim() };
      })
      .filter((seg) => seg.text.length > 0);
    return { ...bubble, listening, segments: segments.length ? segments : bubble.segments };
  });
}

/**
 * 决策门后台判定/核验在途：服务端 gatePending 明说；旧数据没
 * 这字段时按行级 moreComing 暂留、末条气泡已说完兜底认。
 */
type GateRow = {
  moreComing: boolean;
  gatePending?: boolean;
  bubbles: { moreComing: boolean }[] | null;
  segments: unknown[] | null;
};

function isGatePending(row: GateRow): boolean {
  if (row.gatePending !== undefined) return row.gatePending;
  if (!row.moreComing) return false;
  if (row.bubbles?.length) return !row.bubbles.at(-1)?.moreComing;
  return !!row.segments?.length;
}

/**
 * 还在等她明确说好的下文（快系统自判调取的补条）：保持思考
 * 态。决策门后台线不算——快段落下本轮即完成。
 */
function awaitingMore(row: GateRow): boolean {
  return row.moreComing && !isGatePending(row);
}

/**
 * 一条气泡的语音键：播完记进播过名单、重新进入查补播都认它。
 * 开场在生成时还没有 turn id，用 opening id；记入历史后 turn 的
 * openingId 指回同一开场，两边对得上。回复直接用 turn id。
 */
function voiceKeyOf(turn: Pick<Turn, "id" | "kind" | "openingId">, seq: number): string {
  return turn.kind === "opening" && turn.openingId !== null
    ? `opening:${turn.openingId}:${seq}`
    : `turn:${turn.id}:${seq}`;
}

/**
 * 一条手动调整标记（欲望张力账本条目在「聊过的话」里的样子）：
 * 不是聊天轮次，按时刻插进时间线；删掉它账本重放回退。
 */
export type DesireAdjustmentMarker = {
  id: number;
  createdAt: string;
  changes: Partial<
    Record<
      "desire" | "restraint" | "threshold" | "afterglow" | "pressure" | "defense",
      { from: number; to: number }
    >
  >;
};

/** 调整标记合并去重按时刻升序（最近窗口与翻出来的更早标记同一列）。 */
function mergeMarkers(
  existing: DesireAdjustmentMarker[],
  incoming: DesireAdjustmentMarker[],
): DesireAdjustmentMarker[] {
  const byId = new Map<number, DesireAdjustmentMarker>();
  for (const marker of existing) byId.set(marker.id, marker);
  for (const marker of incoming) byId.set(marker.id, marker);
  return [...byId.values()].sort(
    (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id,
  );
}

/**
 * 清空范围：聊天记录 / 她记住的事 / 共享近况与背景，三项各自
 * 勾选。欲望账不在其中——结算流水记在每轮上、手动调整条目
 * 单独存，清聊天记录时一并清、账回初始，删单轮或删调整条
 * 目时重放回退。
 */
export type ClearScope = {
  history: boolean;
  memories: boolean;
  shared: boolean;
};

/**
 * 还没闭合的留话串（主动留话，docs/PROACTIVE-CHAT.md）：进门
 * 信件式呈现，一次一条、默认最后一条，小字翻页，表情随翻到
 * 的条走，点气泡播当前条语音。index 是当前翻到的那条。
 */
export type LetterNote = {
  id: number;
  createdAt: string;
  segments: { emotion: string; text: string }[];
  emotion: string;
  readAt: string | null;
};

export type Letter = {
  threadId: number;
  notes: LetterNote[];
  index: number;
};

export type Mood = "idle" | "waiting" | "speaking";

/** 在等什么：角色先开口的开场、角色对一批话的回复，还是历史重播
 *  的第一句（等语音出声）。等开场/重播时用户可以先说话排队。 */
export type WaitingFor = "opening" | "reply" | "replay" | null;

/** 用户说出口的一段，在一个气泡里逐行累积：active 已说出口
 *  （已派给她、或在她生成期间堆积等合并重发），queued 还没
 *  递到她手里（上次离开时留下的、生成失败等重试的），
 *  leaving 她的响应（短应答或正式回复）到了、正在从气泡里
 *  移除。没被响应接住的行一直留着。 */
export type UserBubble = {
  id: number;
  text: string;
  status: "queued" | "active" | "leaving";
};

export type TalkState = {
  loaded: boolean;
  /** 最近 40 轮（getState 的窗口），舞台与连续对话认这份。 */
  turns: Turn[];
  /** 「聊过的话」往前翻出来的更早轮次，按 id 升序拼在 turns
   *  前面显示；与 turns 同待遇（重播、删除走同一通路）。 */
  olderTurns: Turn[];
  /** 已加载的最早内容之前还有没有更早的轮次或调整标记（翻页入口显不显示）。 */
  hasOlderTurns: boolean;
  /** 手动调整标记（最近窗口加翻出来的更早的），与轮次同一时间线。 */
  adjustments: DesireAdjustmentMarker[];
  /** 往前翻过页（哪怕翻到的只有调整标记），「已经是最早的了」认它。 */
  olderLoaded: boolean;
  /** 正在往前翻一页。 */
  olderLoading: boolean;
  /** 上一页没翻出来，入口原地可重试，已显示的不动。 */
  olderFailed: boolean;
  mood: Mood;
  waitingFor: WaitingFor;
  emotion: Emotion;
  /** 表情正在回落到平静（停留后平滑渐变，和逐句切换同一节奏）；
   *  气泡还全亮停着，停满 5 秒才渐隐（Stage 自己计时）。 */
  resting: boolean;
  /** 表情回落已走完、已平静；气泡停满 5 秒后 2 秒渐隐
   *  （Stage 的 faded 保持到点回重读）。末句本就是平静时
   *  也走同一套停留与回落，气泡渐隐的时刻不因表情而变。 */
  rested: boolean;
  /** 正在呈现的这一条气泡已经呈现的句子，逐句追加、整条都留在
   *  气泡里；播完就是全文，表情在最后一句停留片刻再回落平静。 */
  lines: string[];
  /** 正在呈现回复的那一轮。 */
  speakingTurn: number | null;
  /** 用户连说的话，逐条叠在画面下部，她的响应到了就淡出接住的那批。 */
  userBubbles: UserBubble[];
  /** 她带标记短应答过、正在听后文（等用户接着说，或输入框
   *  里有正在打的字）。顶栏状态与输入框占位读它。 */
  listening: boolean;
  /** 出了什么问题，写给用户看。 */
  notice: string | null;
  /** 档案里的名字（设置里改档案后跟着变）。 */
  characterName: string;
  /** 档案里的开场白，只在开场生成失败、又从没说过话时兜底。 */
  greeting: string;
  /** 声音开还是关；下次进入默认上次的选择（本地加服务端各记一份）。 */
  soundEnabled: boolean;
  /** 语音还在排队或播放（等合成、等首次点按解锁都算），气泡先不渐隐。 */
  voiceActive: boolean;
  /** 正在信件式呈现的留话串；不在呈现时为 null。呈现后与普通
   *  气泡同一套停留：表情回落平静、气泡渐隐（全文一次呈现，
   *  气泡停留略长，Stage 计时），点画面唤回重读，翻页与点播
   *  语音重置停留。 */
  letter: Letter | null;
  /** 比较线读数（getState 带回）：在场档本地检查认它，不发请求。 */
  desireLine: { desire: number; restraint: number } | null;
};

const POLL_REPLY = 1_000;
const REPLY_TIMEOUT = 120_000;
const MORE_TIMEOUT = 90_000; // 第一条到了之后，补条最久再等这么久；超时就停在已播的气泡，不报错
const BUBBLE_GAP = 700; // 两条气泡之间的停顿，像她想起来接着说
const VOICE_START_TIMEOUT = 20_000; // 等一句语音真正开始出声的最久时间；超时先出字幕，不让合成卡住整条回复（还没点按解锁时不计时，见 waitVoiceStart）
const RESUME_WITHIN = 3 * 60_000; // 打开页面时还没到的回复，若在这么久内发出就继续等
const REOPEN_AFTER = 30 * 60_000; // 页面被宿主保活时，离开超过这么久回来，重新问服务端要不要新开场
const USER_BUBBLE_LEAVE = 520; // 用户气泡淡出（连高度一起收）的时长，样式里同值
const PRESENCE_CHECK_MS = 2 * 60_000; // 在场档心跳：页面本地每 2 分钟检查一次，不发请求
const PRESENCE_SILENCE_MS = 10 * 60_000; // 他沉默够久（与服务端复核同一口径）才考虑当面发起

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 用户说出口的一段，在这一轮里排第几行由数组顺序定。 */
type RoundLine = { id: number; text: string; sentAt: number };

type DispatchKind = "first" | "merge" | "stopped";

/**
 * 一次被用户开口打断的回复：spoken 是实际呈现过（字幕出现过）
 * 的部分，算已经说出口；unheard 是没播到的尾巴，用户没听见，
 * 派发时标明给她，不能当作他已经知道。开场被打断也记成一条，
 * 随下一派发带上（开场全文在历史里，靠这条划清听见的边界）。
 */
type InterruptedNote = { spoken: string; unheard: string };

/**
 * 一次派发：把这一轮到目前为止的全部段落派给她生成一次响应。
 * 生成期间新段堆积不发；响应开始播放时若有积压，合并重发
 * 下一次（生成与播放重叠，同一时间只有一个生成在跑）。
 */
type Attempt = {
  id: number;
  round: Round;
  kind: DispatchKind;
  /** 这次派发包含到第几行（lines 的下标计数）；之后的行是积压。 */
  includedCount: number;
  /** 这次响应气泡在这一轮记录里的起始编号。 */
  seqStart: number;
  sentAt: number;
  /** 文字全到了（或补条超时收尾）：可以派下一次生成。 */
  generationDone: boolean;
  /** 响应已经开始播放（第一句字幕出现）。 */
  playbackStarted: boolean;
  /** 响应整条播完（生成完且气泡都播完）。 */
  playbackDone: boolean;
  /** 已入播放队列的气泡 seq 与已播完/跳过的气泡数。 */
  enqueuedSeqs: Set<number>;
  jobsTotal: number;
  jobsDone: number;
  /** 带 <我在听> 标记的短应答为 true，正式回复为 false；响应还没到为 null。 */
  listening: boolean | null;
  /** 响应全文（标记已摘），合并重发时带给她。 */
  responseText: string;
  /** 实际呈现过的句子拼成的文本（字幕出现过才算）；被打断时
   *  只有这部分算说出口，responseText 里剩下的尾巴他没听见。 */
  presentedText: string;
  /** 响应已记进 round.responses，不重复记；记在哪一位，被打断
   *  后要把那一位改成实际呈现的部分。 */
  responseRecorded: boolean;
  responseIndex: number | null;
  /** 被用户开口打断：当前与排队的气泡已取消，后面到的补条也
   *  不再呈现；生成完把没播的尾巴记成 InterruptedNote。 */
  interrupted: boolean;
  interruptedNoteFinalized: boolean;
  /** 这次派发带上的打断说明（派发时从 round 取走）；派发失败
   *  时还回去，下一派发再带。 */
  interruptedNotes: InterruptedNote[];
  /** 用户停了朗读/删了这一轮：后面到的只记历史、不再呈现、不再派发。 */
  playbackStopped: boolean;
  failed: boolean;
  /** 派发时的用户发送计数：之后用户再开口，决策门补条过期作废，
   *  后台轮询认这个计数变化就停、不再追加补条。 */
  gateToken: number;
};

/**
 * 一轮连说：用户段落累积在一行行里，她多次响应（短应答、
 * 正式回复）都记在同一条记录上，直到正式回复且无积压才结束。
 */
type Round = {
  id: number;
  /** 服务端记录 id；第一次派发回来才有。 */
  turnId: number | null;
  /** 这一轮全部段落（包括已清行的，合并重发要带完整原文）。 */
  lines: RoundLine[];
  /** 已被她的响应接住并清掉的行数；气泡里只剩后面的行。 */
  clearedCount: number;
  /** 最近一次派发包含到第几行；之后的行是还没派的积压。 */
  dispatchedCount: number;
  /** 她这一轮已经说出口的响应，合并重发时带上。被打断的正式
   *  回复只记实际呈现的部分，没播的尾巴走 pendingInterrupted。 */
  responses: string[];
  /** 还没随派发带出去的打断说明；下一次派发时取走带上。生成
   *  中的响应还没开始播放、或开场尾巴还没生成完时先攒在这里。 */
  pendingInterrupted: InterruptedNote[];
  /** 刚打断过播放：下一次派发时她说到一半的气泡留在画面上
   *  （句末小点），不清空成等待小点——回声过滤也靠它认她的
   *  话。派发时消费。 */
  holdLinesForDispatch: boolean;
  /** 下一次响应气泡的起始编号。 */
  nextSeq: number;
  /** 最近一次派发；还没有派过为 null。 */
  attempt: Attempt | null;
  /** 正在生成的那次派发（生成串行）；没有为 null。 */
  generating: Attempt | null;
  /** 短应答播完、输入框里有正在打的字：等字发出来合并、或删空了发「用户停下来了」。 */
  pendingStopped: boolean;
  /** 已发过几次「用户停下来了」她还带标记应答；第二次起请她正式回复，防死循环。 */
  stoppedAttempts: number;
  /** 生成失败暂停派发：行留着，用户下一段说出口时合并重试。 */
  blocked: boolean;
  /** 用户停了朗读或删了这一轮：不再派发、不再呈现。 */
  stopped: boolean;
};

/** 播放队列里的一条气泡（回复、开场、重播同队，先来先读）。 */
type PlayJob = {
  id: number;
  kind: "reply" | "opening" | "replay";
  /** 同一轮的标识，停读时整轮跳过。 */
  group: string;
  segments: Segment[];
  turnId: number | null;
  /** 开场气泡属于哪次开场；被打断时对上全文算没听见的尾巴。 */
  openingId?: number;
  voiceKey: string;
  trace?: VoiceTraceContext;
  /** 回复气泡属于哪次派发：播放开始/播完的时机驱动合并重发与清行。 */
  attempt?: Attempt;
  /** 决策门核验后自然追加的补条：不驱动合并/清行（本轮已完成），
   *  用户开口照常打断让位。 */
  gateSupplement?: boolean;
  /** 同一次响应的第二条起，读之前停顿一下。 */
  gapBefore: boolean;
  cancelled: boolean;
};

const OUTBOX_KEY = pack.storageKeys.outbox;
const LOG_VIEW_KEY = pack.storageKeys.logView;
const LETTER_VIEW_KEY = pack.storageKeys.letterView;

/** 留话串翻到哪一条存本地：刷新回来停在原页（串对不上就默认最后一条）。 */
function loadLetterView(): { threadId: number; noteId: number } | null {
  try {
    const raw = localStorage.getItem(LETTER_VIEW_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as { threadId?: unknown; noteId?: unknown };
    return typeof p.threadId === "number" && typeof p.noteId === "number"
      ? { threadId: p.threadId, noteId: p.noteId }
      : null;
  } catch {
    return null;
  }
}

function saveLetterView(view: { threadId: number; noteId: number } | null) {
  try {
    if (view) localStorage.setItem(LETTER_VIEW_KEY, JSON.stringify(view));
    else localStorage.removeItem(LETTER_VIEW_KEY);
  } catch {
    // 存不了就只在本次页面内保持。
  }
}

/**
 * 「聊过的话」面板的界面状态，存本地随走随存：刷新或外壳重载
 * 后面板还开着、翻到哪一页、停在哪一轮附近，原样回来。anchor
 * 是滚动时视口顶部那一轮的 id 与它顶边相对面板视口顶的偏移
 * （负数表示那一轮已被滚过去一截）；nearBottom 表示当时贴在
 * 底部，恢复时直接回底部、跟着最新走。oldestId 是已翻到的
 * 最早一轮，恢复时按它把页补齐；没翻过页为 null。
 */
export type LogViewState = {
  open: boolean;
  oldestId: number | null;
  anchorId: number | null;
  anchorOffset: number;
  nearBottom: boolean;
  /** 已翻到最早（更早的只有调整标记时 oldestId 不变，靠它恢复补页）。 */
  reachedEarliest?: boolean;
};

export function loadLogView(): LogViewState | null {
  try {
    const raw = localStorage.getItem(LOG_VIEW_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as Partial<LogViewState>;
    return {
      open: p.open === true,
      oldestId: typeof p.oldestId === "number" ? p.oldestId : null,
      anchorId: typeof p.anchorId === "number" ? p.anchorId : null,
      anchorOffset: typeof p.anchorOffset === "number" ? p.anchorOffset : 0,
      nearBottom: p.nearBottom === true,
      reachedEarliest: p.reachedEarliest === true,
    };
  } catch {
    return null;
  }
}

export function saveLogView(view: LogViewState) {
  try {
    localStorage.setItem(LOG_VIEW_KEY, JSON.stringify(view));
  } catch {
    // 存不了就只在本次页面内保持。
  }
}

export function clearLogView() {
  try {
    localStorage.removeItem(LOG_VIEW_KEY);
  } catch {
    // 清不掉也无妨，恢复时锚点对不上会回落到底部。
  }
}

/**
 * 这一轮连说的本地存档：段落、已清行数、她已说出口的响应、
 * 在途派发的进度。刷新/重进后按它恢复气泡行与积压，再和
 * 服务端记录对账（响应可能在离开期间已经到了）。旧版本存的
 * 是排队消息字符串数组，读出来当还没派过的段落。
 */
type PersistedRound = {
  version: 2;
  turnId: number | null;
  texts: string[];
  clearedCount: number;
  dispatchedCount: number;
  responses: string[];
  /** 还没随派发带出去的打断说明；旧存档没有，读成空。 */
  pendingInterrupted?: InterruptedNote[];
  holdLinesForDispatch?: boolean;
  nextSeq: number;
  pendingStopped: boolean;
  stoppedAttempts: number;
  blocked: boolean;
  attempt: {
    kind: DispatchKind;
    includedCount: number;
    seqStart: number;
    generationDone: boolean;
    playbackDone: boolean;
    listening: boolean | null;
    responseText: string;
    /** 实际呈现过的部分与是否已被打断；旧存档没有，读成空/否。 */
    presentedText?: string;
    interrupted?: boolean;
  } | null;
};

function loadPersistedRound(): PersistedRound | null {
  try {
    const raw = localStorage.getItem(OUTBOX_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      const texts = parsed.filter((t): t is string => typeof t === "string" && t.trim() !== "");
      if (!texts.length) return null;
      return {
        version: 2,
        turnId: null,
        texts,
        clearedCount: 0,
        dispatchedCount: 0,
        responses: [],
        nextSeq: 1,
        pendingStopped: false,
        stoppedAttempts: 0,
        blocked: false,
        attempt: null,
      };
    }
    if (!parsed || typeof parsed !== "object") return null;
    const p = parsed as Partial<PersistedRound>;
    if (!Array.isArray(p.texts) || !p.texts.length) return null;
    return {
      version: 2,
      turnId: typeof p.turnId === "number" ? p.turnId : null,
      texts: p.texts.filter((t): t is string => typeof t === "string"),
      clearedCount: typeof p.clearedCount === "number" ? p.clearedCount : 0,
      dispatchedCount: typeof p.dispatchedCount === "number" ? p.dispatchedCount : 0,
      responses: Array.isArray(p.responses) ? p.responses.filter((t): t is string => typeof t === "string") : [],
      pendingInterrupted: Array.isArray(p.pendingInterrupted)
        ? p.pendingInterrupted.filter(
            (n): n is InterruptedNote =>
              !!n && typeof n === "object" && typeof n.spoken === "string" && typeof n.unheard === "string",
          )
        : [],
      holdLinesForDispatch: p.holdLinesForDispatch === true,
      nextSeq: typeof p.nextSeq === "number" ? p.nextSeq : 1,
      pendingStopped: p.pendingStopped === true,
      stoppedAttempts: typeof p.stoppedAttempts === "number" ? p.stoppedAttempts : 0,
      blocked: p.blocked === true,
      attempt:
        p.attempt && typeof p.attempt === "object"
          ? {
              kind: p.attempt.kind === "merge" || p.attempt.kind === "stopped" ? p.attempt.kind : "first",
              includedCount: typeof p.attempt.includedCount === "number" ? p.attempt.includedCount : 0,
              seqStart: typeof p.attempt.seqStart === "number" ? p.attempt.seqStart : 1,
              generationDone: p.attempt.generationDone === true,
              playbackDone: p.attempt.playbackDone === true,
              listening: typeof p.attempt.listening === "boolean" ? p.attempt.listening : null,
              responseText: typeof p.attempt.responseText === "string" ? p.attempt.responseText : "",
              presentedText: typeof p.attempt.presentedText === "string" ? p.attempt.presentedText : "",
              interrupted: p.attempt.interrupted === true,
            }
          : null,
    };
  } catch {
    return null;
  }
}

class TalkStore {
  private state: TalkState;
  private listeners = new Set<() => void>();
  private opened = false;
  /** 清空记录时递增，旧的生成/播放异步流程全部作废。 */
  private epoch = 0;
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  /** 页面切到后台的时刻；回到前台时据此判断离开了多久。 */
  private hiddenAt: number | null = null;
  /** 开场发出（问服务端）的时刻，语音耗时打点用（voiceTiming）。 */
  private openingSentAt = 0;

  // ----- 连续对话 -----
  private nextBubbleId = 1;
  private nextRoundId = 1;
  private nextAttemptId = 1;
  private nextJobId = 1;
  /** 正在进行的这一轮连说；没有为 null。刷新恢复的存档先放
   *  persistedRound，load 时和服务端记录对账后转成 round。 */
  private round: Round | null = null;
  private persistedRound: PersistedRound | null = null;
  /** 开场还在生成：用户的话先堆积，开场文字到了再派回复，
   *  回复的上下文包含开场。 */
  private openingGenerating = false;
  private openingPlaybackStopped = false;
  /** 这次开场已知的全文与实际呈现过的部分：被打断时算没听见
   *  的尾巴。全文随气泡到达更新，生成完就是整段开场。 */
  private openingId: number | null = null;
  private openingText = "";
  private openingPresentedText = "";
  /** 开场还在生成时被打断：尾巴还没生成完，先记下呈现到哪，
   *  开场生成完再把打断说明补进这一轮、随派发带上。 */
  private pendingOpeningInterrupt: { openingId: number; presentedText: string; round: Round } | null = null;
  /** 输入框里有正在打的字：短应答播完先不发「用户停下来了」，
   *  等字发出来合并、或删空了再发。 */
  private draftActive = false;
  /** 舞台气泡里现在呈现的是哪一轮的话，删掉那轮时一并清掉。 */
  private shownTurnId: number | null = null;
  /** 用户发送计数：每发一段递增，决策门后台轮询靠它认过期。 */
  private sendSeq = 0;
  /** 正在后台轮询的决策门（turn/opening 键），防重复轮询同一处。 */
  private gateWatches = new Set<string>();
  /** 这次开场开始时的发送计数，开场决策门补条过期认它。 */
  private openingGateToken = 0;
  private playQueue: PlayJob[] = [];
  private playingJob: PlayJob | null = null;
  private playbackRunning = false;
  // ----- 主动聊 -----
  /** getState 带回的未闭合留话串（还没决定呈现时先放这儿）。 */
  private openLetter: Omit<Letter, "index"> | null = null;
  /**
   * 排队等留话气泡渐隐的开场：有未回应的留话时开场照常按原
   * 机制生成，气泡先攒在这里不出声，留话渐隐走完才逐句播
   * 放；翻页、点播留话语音都重置停留，开场继续等。他一开口
   * （发送或语音定稿）排队开场作废，走连续对话打断：没播的
   * 全文记成没听见，随回复派发带上。openingGenerating 在排
   * 队期间保持置位（在场发起、重播、派发都认它让位），但舞
   * 台不进等待态——留话呈现与普通气泡同一套回落渐隐。
   */
  private queuedOpening: {
    openingId: number;
    bubbles: Bubble[];
    generationDone: boolean;
    released: boolean;
    gatePending: boolean;
  } | null = null;
  /** 留话气泡渐隐已走完（Stage 报进来）；面板开着或页面在后
   *  台时释放先欠着，回来再播，不在看不见的地方开口。 */
  private letterFadeDone = false;
  /** 已报过 markOpeningPlayed 的开场 id，一次开场只报一次。 */
  private openingPlayedMarkedFor: number | null = null;
  /** 面板开着（他在看历史/设置）：在场档不发起，皮肤报进来。 */
  private panelOpen = false;
  /** 这段沉默从何时起算（他最后活动或她最后说完）；在场档认它。 */
  private silenceSince = Date.now();
  /** 已经为哪段沉默发起过（一段沉默至多一次）。 */
  private initiatedSilenceAt: number | null = null;

  constructor() {
    const persisted = loadPersistedRound();
    this.persistedRound = persisted;
    this.nextBubbleId = (persisted?.texts.length ?? 0) + 1;
    this.state = {
      loaded: false,
      turns: [],
      olderTurns: [],
      hasOlderTurns: false,
      adjustments: [],
      olderLoaded: false,
      olderLoading: false,
      olderFailed: false,
      mood: "idle",
      waitingFor: null,
      emotion: "neutral",
      resting: false,
      rested: false,
      lines: [],
      speakingTurn: null,
      userBubbles: persisted
        ? persisted.texts.slice(persisted.clearedCount).map((text, i) => ({
            id: persisted.clearedCount + i + 1,
            text,
            status: "queued" as const,
          }))
        : [],
      listening: false,
      notice: null,
      characterName: pack.identity.name,
      greeting: pack.copy.fallbackGreeting,
      soundEnabled: sound.enabled,
      voiceActive: false,
      letter: null,
      desireLine: null,
    };
    // 声音状态镜像进 store：顶栏静音键、设置开关、气泡渐隐都读这里。
    sound.subscribe(() => {
      if (
        this.state.soundEnabled !== sound.enabled ||
        this.state.voiceActive !== sound.voiceActive
      ) {
        const voiceJustEnded = this.state.voiceActive && !sound.voiceActive;
        this.set({ soundEnabled: sound.enabled, voiceActive: sound.voiceActive });
        // 语音刚播完（或被静音打断），表情回落的计时从这里
        // 起算（说话时不回落）；只是开关声音不惊动已平静的
        // 画面和点回来重读的气泡。
        if (voiceJustEnded && this.state.mood === "idle") this.scheduleRest();
      }
    });
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  get = () => this.state;

  private set(patch: Partial<TalkState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private putTurn(turn: Turn) {
    const { turns } = this.state;
    const known = turns.some((t) => t.id === turn.id);
    this.set({ turns: known ? turns.map((t) => (t.id === turn.id ? turn : t)) : [...turns, turn] });
  }

  /** 新一轮活动开始：取消表情回落，表情跟随新活动。不打断
   *  正在朗读/生成的——连续对话里新话只是排队。 */
  private wake() {
    clearTimeout(this.restTimer);
    if (this.state.resting || this.state.rested) this.set({ resting: false, rested: false });
  }

  /** 这一轮的状态存本地，刷新/重进后接得上；轮结束就清掉。 */
  private persistRound() {
    try {
      const round = this.round;
      if (!round || round.stopped) {
        localStorage.removeItem(OUTBOX_KEY);
        return;
      }
      const attempt = round.attempt;
      const persisted: PersistedRound = {
        version: 2,
        turnId: round.turnId,
        texts: round.lines.map((line) => line.text),
        clearedCount: round.clearedCount,
        dispatchedCount: round.dispatchedCount,
        responses: round.responses,
        pendingInterrupted: round.pendingInterrupted,
        holdLinesForDispatch: round.holdLinesForDispatch,
        nextSeq: round.nextSeq,
        pendingStopped: round.pendingStopped,
        stoppedAttempts: round.stoppedAttempts,
        blocked: round.blocked,
        attempt: attempt
          ? {
              kind: attempt.kind,
              includedCount: attempt.includedCount,
              seqStart: attempt.seqStart,
              generationDone: attempt.generationDone,
              playbackDone: attempt.playbackDone,
              listening: attempt.listening,
              responseText: attempt.responseText,
              presentedText: attempt.presentedText,
              interrupted: attempt.interrupted,
            }
          : null,
      };
      localStorage.setItem(OUTBOX_KEY, JSON.stringify(persisted));
    } catch {
      // 存不了就只在本次页面内进行。
    }
  }

  private setBubbleStatus(ids: number[], status: UserBubble["status"]) {
    if (!ids.length) return;
    const wanted = new Set(ids);
    this.set({
      userBubbles: this.state.userBubbles.map((b) => (wanted.has(b.id) ? { ...b, status } : b)),
    });
  }

  /**
   * 她的响应到了：它接住的那几行立刻从用户气泡里移除（整泡
   * 都接住了就整泡淡出），不等播完——回复到了自己的文字还
   * 挂着，容易误以为没发出去又重发。积压的新行原样留着。
   * 清行数随存档落本地，刷新不把已接住的行带回来。
   */
  private clearUserLines(round: Round, upToCount: number) {
    const target = Math.min(upToCount, round.lines.length);
    if (target <= round.clearedCount) return;
    const ids = round.lines.slice(round.clearedCount, target).map((line) => line.id);
    round.clearedCount = target;
    this.persistRound();
    if (!ids.length) return;
    this.setBubbleStatus(ids, "leaving");
    setTimeout(() => {
      const gone = new Set(ids);
      this.set({ userBubbles: this.state.userBubbles.filter((b) => !gone.has(b.id)) });
    }, USER_BUBBLE_LEAVE);
  }

  /** 这一轮结束（正式回复且无积压，或用户停读/删掉）：清存档。 */
  private endRound(round: Round) {
    if (this.round === round) this.round = null;
    this.persistedRound = null;
    try {
      localStorage.removeItem(OUTBOX_KEY);
    } catch {
      // 存档清不掉也无妨，下次恢复会对账。
    }
    if (this.state.listening) this.set({ listening: false });
  }

  /** 现在的本地日期时间，开场和回复都按它贴合时段，角色也知道今天几号星期几。 */
  private localTime() {
    const now = new Date();
    return {
      hour: now.getHours(),
      minute: now.getMinutes(),
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      weekday: now.getDay(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }

  /** 监听离开与回来：宿主保活页面时，回来不重新加载，靠
   *  backInView 判断要不要问新开场。 */
  private watchReturn() {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        this.hiddenAt = Date.now();
      } else {
        this.backInView();
      }
    });
    // 有些宿主切回来只发 pageshow/focus、不发 visibilitychange，
    // 一并监听；backInView 用 hiddenAt 去重，不会重复触发。
    window.addEventListener("pageshow", () => this.backInView());
    window.addEventListener("focus", () => this.backInView());
    // 只失焦、没切后台（桌面上切到别的窗口）也算离开，同样记时。
    window.addEventListener("blur", () => {
      if (this.hiddenAt === null) this.hiddenAt = Date.now();
    });
  }

  /**
   * 回到前台：宿主可能一直保活着这个页面，回来时并不会重新
   * 加载、也就不会走 load()。离开超过 30 分钟且角色正闲着，就
   * 和重新进入一样问服务端要不要角色重新开口（生成与否仍由
   * 服务端按间隔判定）；短暂切走切回什么都不做。还有没被接住
   * 的话时不另开场，先把话接上。
   */
  private backInView() {
    const hiddenAt = this.hiddenAt;
    this.hiddenAt = null;
    // 留话已渐隐、排队开场欠着没播（切后台或面板挡着）：回
    // 到前台先把她的话放出来，不等久别判定。
    if (this.queuedOpening && !this.queuedOpening.released && this.letterFadeDone) {
      this.tryReleaseQueuedOpening();
      if (!this.queuedOpening || this.queuedOpening.released) return;
    }
    if (!hiddenAt || Date.now() - hiddenAt < REOPEN_AFTER) return;
    if (!this.state.loaded || this.state.mood !== "idle" || this.state.waitingFor) return;
    if (this.round || this.playQueue.length || this.playingJob) return;
    // 久别回来，合成通道多半凉了，先静默预热再问新开场。
    sound.warmUpChannel();
    void this.opening();
  }

  // ----- 打开页面 -----

  /** 皮肤挂载时调用一次。 */
  async load() {
    if (this.opened) return;
    this.opened = true;
    this.watchReturn();
    this.silenceSince = Date.now();
    // 在场档心跳：本地每 2 分钟检查，闸门全过才调服务端。
    setInterval(() => this.presenceCheck(), PRESENCE_CHECK_MS);
    // 进入就静默预热语音合成通道（合成一句短音丢弃，不出声）：
    // 第一次真合成不用再付冷启动的等待，和读记录、生成开场
    // 并行走。声音关着时 sound 自己跳过。
    sound.warmUpChannel();
    try {
      const state = await api.getState({});
      // 声音偏好：服务端记着上次的选择就按它（换设备也一致）；
      // 还没选过就用本地记录（或默认开），并存回服务端。
      if (state.soundEnabled === null) {
        void api.setSoundEnabled({ enabled: sound.enabled }).catch(() => {});
      } else if (state.soundEnabled !== sound.enabled) {
        sound.setEnabled(state.soundEnabled, { silent: true });
      }
      this.openLetter = state.letter;
      this.set({
        loaded: true,
        turns: state.turns as Turn[],
        adjustments: mergeMarkers(this.state.adjustments, state.adjustments),
        // 已翻出更早页时 hasOlderTurns 认已加载的最早内容，
        // 不被最近窗口的口径覆盖。
        ...(this.state.olderLoaded ? {} : { hasOlderTurns: state.hasOlderTurns }),
        characterName: state.character.name,
        greeting: state.character.greeting,
        desireLine: state.desireLine,
      });
    } catch {
      this.set({ mood: "idle", waitingFor: null, emotion: "troubled", notice: "之前的对话没能读出来，刷新一下试试。" });
      this.scheduleRest();
      return;
    }
    // 加载完成前就说出口的话已经成了一轮：直接派，不另开场。
    if (this.round) {
      this.maybeDispatchRound();
      return;
    }
    // 上次离开时还有没说完的一轮（在途响应、积压、短应答后
    // 在听）：先接上它，不另开场。决策门还在后台核验的不算
    // 没说完——刷新不恢复思考态，只静默接着等可能的补条。
    if (await this.restoreRound()) {
      const restored = this.state.turns.at(-1);
      if (restored) this.maybeWatchGateTurn(restored);
      return;
    }
    const last = this.state.turns.at(-1);
    const due =
      last && last.kind !== "opening" && last.dispatched && (!last.segments || awaitingMore(last));
    if (due && Date.now() - Date.parse(last.createdAt) < RESUME_WITHIN) {
      // 没有本地存档但服务端有一轮还没回完（换设备、存档丢了）：
      // 按那一轮恢复，用户行逐条回来，响应接着等、接着播。
      const texts = last.userText.split("\n").filter((t) => t.trim());
      const round = this.newRound(texts);
      round.turnId = last.id;
      round.dispatchedCount = texts.length;
      this.round = round;
      this.set({
        userBubbles: round.lines.map((line) => ({ id: line.id, text: line.text, status: "active" as const })),
      });
      const attempt = this.newAttempt(round, "first", texts.length, 1);
      round.attempt = attempt;
      round.generating = attempt;
      this.wake();
      this.set({ mood: "waiting", waitingFor: "reply", emotion: "thinking", lines: [], notice: null });
      this.persistRound();
      void this.pollAttempt(attempt, this.epoch, last);
      return;
    }
    // 是否需要角色先开口由服务端按间隔判定：距上次互动（开场或
    // 聊天）不到 30 分钟就不生成，直接回到上次对话状态（最后一号
    // 气泡全文呈现，不逐句重播）；超过就现生成新开场。
    await this.opening();
  }

  /**
   * 进入时问服务端要不要角色先开口：需要（首次、久别、时段明显变化）
   * 就现生成并逐句呈现；不需要（刚聊过不久，含极短间隔重进、
   * 下拉刷新）就不重播上一段，最后一号气泡全文直接呈现，
   * 停留约 2.5 秒转平静，不再生成。
   */
  private async opening() {
    if (this.openingGenerating) return;
    const epoch = this.epoch;
    this.openingGenerating = true;
    this.openingPlaybackStopped = false;
    this.openingSentAt = Date.now();
    this.openingGateToken = this.sendSeq;
    this.wake();
    try {
      const { opening, letter } = await api.startOpening(this.localTime());
      if (epoch !== this.epoch) return;
      // 两条线并行：留话串先信件式呈现，开场（服务端按原机
      // 制判定生成）排队等留话气泡渐隐走完才播放。他已经开
      // 口说话了就不呈现留话，排队开场按打断作废（playOpening
      // 里认 round），串随回话在服务端闭合。
      this.openLetter = letter;
      if (letter && !this.round) this.enterLetter(letter);
      if (!opening) {
        this.openingGenerating = false;
        if (!letter) this.restoreLastTurn();
        this.maybeDispatchRound();
        return;
      }
      if (!opening.dispatched && !opening.segments) {
        this.openingGenerating = false;
        if (!letter) this.openingFallback();
        this.maybeDispatchRound();
        return;
      }
      await this.playOpening(opening, epoch, { queueBehindLetter: !!letter });
    } catch {
      if (epoch !== this.epoch) return;
      this.openingGenerating = false;
      // 问不到服务端时，手里有未读串就先把信呈现出来。
      if (this.openLetter && !this.round) this.enterLetter(this.openLetter);
      else this.openingFallback();
      this.maybeDispatchRound();
    }
  }

  /** 一条开场气泡入播放队列；第一条入队即算她当面开口了，
   *  报服务端落 played_at（排队恢复与留话呈现认它）。 */
  private enqueueOpeningBubble(openingId: number, bubble: Bubble, seenAt: number) {
    if (this.openingPlayedMarkedFor !== openingId) {
      this.openingPlayedMarkedFor = openingId;
      void api.markOpeningPlayed({ openingId }).catch(() => {});
    }
    this.enqueueJob({
      kind: "opening",
      group: `opening:${openingId}`,
      segments: bubble.segments,
      turnId: null,
      openingId,
      voiceKey: `opening:${openingId}:${bubble.seq}`,
      trace: {
        label: `opening:${openingId}:${bubble.seq}`,
        sendAt: this.openingSentAt,
        replySeenAt: seenAt,
      },
      gapBefore: bubble.seq > 1,
    });
  }

  /**
   * 留话气泡渐隐走完（Stage 报进来）：排队开场可以释放了。
   * 面板开着或页面在后台时先欠着（letterFadeDone 记下），回
   * 到跟前再播；翻页、点播留话语音会重置停留，渐隐重新走，
   * 这里不会提前收到。
   */
  letterFaded() {
    if (!this.state.letter) return;
    this.letterFadeDone = true;
    this.tryReleaseQueuedOpening();
  }

  /** 释放排队开场：离开信件呈现，攒下的气泡逐条入队逐句播；
   *  还在生成就先转等待小点，后到的气泡直接入队接着播。 */
  private tryReleaseQueuedOpening() {
    const queued = this.queuedOpening;
    if (!queued || queued.released || !this.letterFadeDone) return;
    if (this.panelOpen || document.visibilityState !== "visible") return;
    if (this.round) return; // 他已开口，排队开场走打断作废，不释放
    queued.released = true;
    this.letterFadeDone = false;
    this.exitLetter();
    this.wake();
    const bubbles = [...queued.bubbles].sort((a, b) => a.seq - b.seq);
    if (!bubbles.length)
      this.set({ mood: "waiting", waitingFor: "opening", emotion: "neutral", lines: [], notice: null });
    const seenAt = Date.now();
    for (const bubble of bubbles) this.enqueueOpeningBubble(queued.openingId, bubble, seenAt);
    if (queued.generationDone) {
      this.queuedOpening = null;
      this.openingGenerating = false;
      // 决策门补条等到释放才开始静默轮询，免得补条抢在留话
      // 和开场正文前面冒出来；已落下的补条轮询第一趟就接上。
      if (queued.gatePending) {
        this.watchGateSupplement({
          kind: "opening",
          id: queued.openingId,
          knownSeqs: new Set(bubbles.map((bubble) => bubble.seq)),
          token: this.openingGateToken,
        });
      }
      this.maybeDispatchRound();
      this.maybeFinish();
    }
  }

  /**
   * 播放一段她先开口的话（开场或在场主动发起共用）：逐条轮询
   * 气泡、逐条入播放队列，决策门补条后台静默追加。调用前
   * openingGenerating 已置位。有未回应的留话时 queueBehindLetter：
   * 气泡先攒进排队不出声，舞台留给信件呈现，留话渐隐走完才
   * 释放逐句播；他已经开口了排队开场直接按打断作废。
   */
  private async playOpening(
    opening: NonNullable<Awaited<ReturnType<typeof api.startOpening>>["opening"]>,
    epoch: number,
    opts: { queueBehindLetter?: boolean } = {},
  ) {
    const queued = opts.queueBehindLetter
      ? {
          openingId: opening.id,
          bubbles: [] as Bubble[],
          generationDone: false,
          released: false,
          gatePending: false,
        }
      : null;
    if (queued) {
      this.queuedOpening = queued;
      if (!this.round) this.pendingOpeningInterrupt = null;
      if (this.round) {
        // 开场生成/返回之前他已经开口：排队开场不播，全文记
        // 没听见，生成完随回复派发带上。
        this.openingPlaybackStopped = true;
        this.pendingOpeningInterrupt = {
          openingId: opening.id,
          presentedText: "",
          round: this.round,
        };
      }
    }
    try {
      if (!queued && !this.playingJob && !this.playQueue.length) sound.clearVoice();
      this.openingId = opening.id;
      this.openingText = "";
      this.openingPresentedText = "";
      if (!queued) this.pendingOpeningInterrupt = null;
      if (!queued)
        this.set({ mood: "waiting", waitingFor: "opening", emotion: "neutral", lines: [], notice: null });
      // 开场也走多条气泡：逐条轮询到、逐条入播放队列，自判补条
      // 接着播、等待态保持到末条或超时；决策门后台核验不算等
      // 待——快段落下开场即完成，补条后台静默轮询、到了自然
      // 追加。生成期间用户说的话先排队，生成完立刻派回复（朗
      // 读可重叠）。
      let current = opening;
      const played = new Set<number>();
      let deleted = false;
      let deadline = Date.now() + REPLY_TIMEOUT;
      while (Date.now() < deadline) {
        const bubbles = bubblesOf(current as Pick<Turn, "bubbles" | "segments">);
        // 已知全文随气泡到达更新；被打断时没听见的尾巴按它算，
        // 生成完这就是整段开场。
        this.openingText = bubbles.flatMap((bubble) => bubble.segments.map((seg) => seg.text)).join("");
        // 已到的气泡全部句子先并行预热合成，下一条轮到时直接
        // 出声，不在气泡之间再等一轮合成。
        const seenAt = Date.now();
        sound.warm(bubbles.flatMap((bubble) => bubble.segments.map((seg) => seg.text)));
        for (const bubble of bubbles) {
          if (played.has(bubble.seq)) continue;
          played.add(bubble.seq);
          if (!this.openingPlaybackStopped) {
            if (queued && !queued.released) {
              // 排队中：气泡攒下不出声，留话渐隐走完释放时
              // 逐条入队（语音已在上面预热合成，不出声）。
              if (!queued.bubbles.some((b) => b.seq === bubble.seq))
                queued.bubbles.push(bubble);
            } else {
              this.enqueueOpeningBubble(opening.id, bubble, seenAt);
            }
          }
          deadline = Date.now() + MORE_TIMEOUT;
        }
        if (bubbles.length && !awaitingMore(current)) break;
        if (current.error && !bubbles.length) break;
        await sleep(POLL_REPLY);
        if (epoch !== this.epoch) return;
        const result = await api.getOpening({ openingId: opening.id }).catch(() => null);
        if (epoch !== this.epoch) return;
        // 开场记录没了是用户在历史里删了这段开场（请求失败时
        // result 为 null，不算）：立刻停，不等超时。
        if (result && !result.opening) {
          deleted = true;
          break;
        }
        if (result?.opening) current = result.opening;
      }
      if (epoch !== this.epoch) return;
      if (deleted) {
        this.openingGenerating = false;
        if (this.queuedOpening === queued) this.queuedOpening = null;
        // 被删的开场不兜底、也不另开场，舞台已由 deleteTurn
        // 清掉；生成期间排队说的话照常派回复。
        await this.refreshTurns();
        if (epoch !== this.epoch) return;
        this.maybeDispatchRound();
        this.maybeFinish();
      } else if (played.size) {
        await this.refreshTurns();
        if (epoch !== this.epoch) return;
        // 生成期间被打断的开场：全文到齐了，把没听见的尾巴记
        // 进这一轮，紧接着的合并派发就带上。
        this.finalizePendingOpeningInterrupt();
        if (queued && !queued.released && !this.openingPlaybackStopped) {
          // 生成完了还排着队：openingGenerating 保持置位让其
          // 他通路让位，舞台仍是留话呈现；留话已经渐隐走完
          // 就立刻释放，没走完等 Stage 报渐隐完成。决策门补
          // 条等释放时再开始轮询，不抢在前面。
          queued.generationDone = true;
          queued.gatePending = isGatePending(current);
          this.tryReleaseQueuedOpening();
          return;
        }
        this.openingGenerating = false;
        if (this.queuedOpening === queued) this.queuedOpening = null;
        this.maybeDispatchRound();
        this.maybeFinish();
        // 决策门还在后台核验：静默轮询补条，不占思考态；用户
        // 已开口（计数变了）轮询自己停、补条过期作废。排队开
        // 场被他开口打断作废的，补条同样过期不追加。
        if (isGatePending(current) && !this.openingPlaybackStopped) {
          this.watchGateSupplement({
            kind: "opening",
            id: opening.id,
            knownSeqs: played,
            token: this.openingGateToken,
          });
        }
      } else {
        this.openingGenerating = false;
        if (this.queuedOpening === queued) this.queuedOpening = null;
        // 排队开场没生成出来：留话还在呈现就留着信件，不拿兜
        // 底句盖掉它；他已经开口的照常派回复。
        if (!this.state.letter) this.openingFallback();
        this.maybeDispatchRound();
      }
    } catch {
      if (epoch !== this.epoch) return;
      this.openingGenerating = false;
      if (this.queuedOpening === queued) this.queuedOpening = null;
      if (!this.state.letter) this.openingFallback();
      this.maybeDispatchRound();
    }
  }

  /**
   * 不生成新开场时回到上次对话：不逐句重播上一段，最后一号
   * 气泡全文直接呈现（showLastBubble）。半小时内重进、极短
   * 间隔重进、下拉刷新都一样；想再看一遍去历史里手动重播。
   */
  private restoreLastTurn() {
    const turn = [...this.state.turns].reverse().find((t) => t.segments && t.segments.length > 0);
    if (!turn?.segments) {
      this.set({ mood: "idle", waitingFor: null, emotion: "neutral", lines: [], notice: null });
      return;
    }
    this.showLastBubble(turn);
    // 刷新时决策门还在后台核验：不恢复思考态，静默接着等补条；
    // 补条已落则上面全文呈现的正是它。
    this.maybeWatchGateTurn(turn);
  }

  /** 全文直达：最后一号气泡全文直接留在气泡里，表情先停在
   *  最后一句，停留约 2.5 秒后回落到平静、气泡停满 5 秒渐隐，
   *  不一直卡在那张脸上。但语音不跟着省：最近这一条若还没
   *  整条播过（上次没等到点按解锁、播到一半离开、当时静音），
   *  重新进入就补播这一条，排队等第一次点按解锁，和开场语音
   *  一样；播过的不重复出声。补播还在排队或播放时停留计时
   *  不起算（scheduleRest 看 voiceActive），播完再停留 2.5 秒
   *  转平静，字幕不会在声音还在响时先退场。 */
  private showLastBubble(turn: Turn) {
    const bubble = bubblesOf(turn).at(-1);
    const last = bubble?.segments.at(-1);
    if (!bubble || !last) return;
    this.shownTurnId = turn.id;
    this.set({
      mood: "idle",
      waitingFor: null,
      speakingTurn: null,
      emotion: last.emotion,
      lines: bubble.segments.map((seg) => seg.text),
      notice: null,
    });
    const voiceKey = voiceKeyOf(turn, bubble.seq);
    // 留话的语音只在点按时播（信件式），重进不自动补播。
    if (turn.kind !== "note" && !sound.hasPlayed(voiceKey)) {
      sound.enqueue(bubble.segments.map((seg) => seg.text), voiceKey, {
        trace: { label: `${voiceKey}:补播`, replySeenAt: Date.now() },
      });
    }
    this.scheduleRest();
  }

  // ----- 主动留话：信件式呈现 -----

  /**
   * 进门有未读串：气泡全文静置、一次一条、默认最后一条（刷新
   * 回来停在翻到的页），表情先停在那条留话时的情绪，停留片
   * 刻与普通气泡一样平滑回落平静、气泡随后渐隐（全文一次呈
   * 现没有语音领读，气泡停留用重读档，够读完两三句再淡；小
   * 字行是气泡组件的一部分，随气泡本体一起渐隐、点画面一起
   * 唤回重读）。语音不
   * 自动播，点气泡才播当前条，翻页与点播都重置停留。呈现到
   * 的那条即算读过，报服务端落已读（整串读完随之闭合）。开
   * 场并行生成排队，气泡渐隐走完才当面开口；呈现留在画面上
   * 直到他开口、或排队开场释放播放。
   */
  private enterLetter(letter: Omit<Letter, "index">) {
    if (!letter.notes.length) return;
    const saved = loadLetterView();
    let index = letter.notes.length - 1;
    // 离开期间又添了新条：默认停在最后一条，不停在旧页。
    const current = this.state.letter;
    const grew =
      current !== null &&
      current.threadId === letter.threadId &&
      letter.notes.length > current.notes.length;
    if (!grew && saved && saved.threadId === letter.threadId) {
      const at = letter.notes.findIndex((note) => note.id === saved.noteId);
      if (at >= 0) index = at;
    }
    this.wake();
    sound.clearVoice();
    this.showLetterNote({ ...letter, index });
  }

  /** 一条留话停在的表情（末句情绪）；未知值回落平静。 */
  private letterEmotion(note: LetterNote): Emotion {
    return (EMOTIONS as readonly string[]).includes(note.emotion)
      ? (note.emotion as Emotion)
      : "neutral";
  }

  private showLetterNote(letter: Letter) {
    const note = letter.notes[letter.index];
    if (!note) return;
    // 每次呈现（进门、翻页、删条停到相邻条）停留重新起算，
    // 排队开场继续等这一趟渐隐走完。
    this.letterFadeDone = false;
    this.shownTurnId = note.id;
    this.silenceSince = Date.now();
    this.set({
      letter,
      mood: "idle",
      waitingFor: null,
      speakingTurn: null,
      emotion: this.letterEmotion(note),
      resting: false,
      rested: false,
      lines: note.segments.map((seg) => seg.text),
      notice: null,
    });
    saveLetterView({ threadId: letter.threadId, noteId: note.id });
    // 与普通气泡同一套回落：停留约 2.5 秒表情平滑转平静，
    // 气泡停留略长再渐隐（Stage 按留话用重读档计时）。
    this.scheduleRest();
    if (!note.readAt) {
      void api
        .markNoteRead({ turnId: note.id, ...this.localTime() })
        .then((result) => {
          // 读完闭合也留着呈现（他还没回话）；回话后服务端不再给串。
          this.openLetter = result.letter;
        })
        .catch(() => {});
    }
  }

  /** 小字翻页：前一条/后一条，表情随条切换，翻到哪条读过哪条。 */
  flipLetter(direction: -1 | 1) {
    const letter = this.state.letter;
    if (!letter) return;
    const index = letter.index + direction;
    if (index < 0 || index >= letter.notes.length) return;
    sound.clearVoice();
    this.showLetterNote({ ...letter, index });
  }

  /** 点气泡播当前条语音：懒合成＋缓存，沿用现有语音通路。
   *  点播重置停留：表情先回到这条留话时的情绪，语音播完再
   *  停留回落平静、气泡重新停满再渐隐（Stage 同步重置）；声
   *  音关着没语音可播时，停留也照样从点按起重新算。 */
  playLetterVoice() {
    const letter = this.state.letter;
    const note = letter?.notes[letter.index];
    if (!note) return;
    // 点播重置停留，排队开场继续等。
    this.letterFadeDone = false;
    this.wake();
    this.set({ emotion: this.letterEmotion(note) });
    sound.enqueue(
      note.segments.map((seg) => seg.text),
      `note:${note.id}:1`,
      { trace: { label: `note:${note.id}:1`, replySeenAt: Date.now() } },
    );
    // 语音还在排队/播放时计时到点也不回落（scheduleRest 看
    // voiceActive），播完的通知会重新起算；没语音时这趟就是
    // 点按后的停留。
    this.scheduleRest();
  }

  /** 离开信件呈现（他开口、重播、清空、删光）：小字与存档一并收。 */
  private exitLetter() {
    if (!this.state.letter) return;
    this.set({ letter: null });
    saveLetterView(null);
  }

  /** 面板开关报进来：在场档检查认它（他在看面板不发起）；
   *  留话已渐隐、排队开场欠着的，面板关上就释放播放。 */
  notePanelOpen(open: boolean) {
    this.panelOpen = open;
    if (!open) {
      this.silenceSince = Date.now();
      this.tryReleaseQueuedOpening();
    }
  }

  /**
   * 在场档心跳（本地每 2 分钟，零请求）：他沉默够久、没在输
   * 入/说话、她没在生成/播放、渴望超过自我调节，闸门全过才
   * 调服务端 startInitiation（服务端复核比较线、沉默与冷却）。
   * 一段沉默至多发起一次；发起后冷却在服务端记。
   */
  private presenceCheck() {
    const state = this.state;
    if (!state.loaded || state.letter || this.panelOpen) return;
    if (document.visibilityState !== "visible") return;
    if (state.mood !== "idle" || state.waitingFor !== null || state.voiceActive) return;
    if (this.round || this.openingGenerating || this.playingJob || this.playQueue.length)
      return;
    if (this.draftActive || state.userBubbles.some((b) => b.status !== "leaving")) return;
    const line = state.desireLine;
    if (!line || line.desire <= line.restraint) return;
    if (Date.now() - this.silenceSince < PRESENCE_SILENCE_MS) return;
    if (this.initiatedSilenceAt === this.silenceSince) return;
    this.initiatedSilenceAt = this.silenceSince;
    void this.initiation();
  }

  /** 当面主动发起：服务端成立就走开场通路逐句播放。 */
  private async initiation() {
    if (this.openingGenerating || this.round) return;
    const epoch = this.epoch;
    this.openingGenerating = true;
    this.openingPlaybackStopped = false;
    this.openingSentAt = Date.now();
    this.openingGateToken = this.sendSeq;
    this.wake();
    try {
      const { opening } = await api.startInitiation(this.localTime());
      if (epoch !== this.epoch) return;
      if (!opening) {
        this.openingGenerating = false;
        return;
      }
      await this.playOpening(opening, epoch);
    } catch {
      if (epoch !== this.epoch) return;
      this.openingGenerating = false;
    }
  }

  /** 开场记入历史后把最新记录拉回来，历史面板立刻能看到、能重播。
   *  已翻出的更早页原样留着（与新窗口重叠的轮次面板合并时去重）。 */
  private async refreshTurns() {
    const state = await api.getState({}).catch(() => null);
    if (state) {
      this.openLetter = state.letter;
      this.set({
        turns: state.turns as Turn[],
        adjustments: mergeMarkers(this.state.adjustments, state.adjustments),
        ...(this.state.olderLoaded ? {} : { hasOlderTurns: state.hasOlderTurns }),
        characterName: state.character.name,
        greeting: state.character.greeting,
        desireLine: state.desireLine,
      });
    }
  }

  /**
   * 「聊过的话」往前翻一页：以已加载的最早一轮为游标，取它
   * 之前的一页拼到 olderTurns 前面。失败只标 olderFailed，
   * 已显示的内容不动，入口原地重试。成功返回 true。
   */
  async loadOlderTurns(limit = 40): Promise<boolean> {
    if (this.state.olderLoading) return false;
    const cursor = this.state.olderTurns[0]?.id ?? this.state.turns[0]?.id;
    if (cursor === undefined) return false;
    this.set({ olderLoading: true, olderFailed: false });
    const page = await api.getOlderTurns({ beforeTurnId: cursor, limit }).catch(() => null);
    if (!page) {
      this.set({ olderLoading: false, olderFailed: true });
      return false;
    }
    const known = new Set(this.state.olderTurns.map((t) => t.id));
    const fresh = (page.turns as Turn[]).filter((t) => !known.has(t.id));
    this.set({
      olderTurns: [...fresh, ...this.state.olderTurns].sort((a, b) => a.id - b.id),
      adjustments: mergeMarkers(this.state.adjustments, page.adjustments),
      hasOlderTurns: page.hasMore,
      olderLoaded: true,
      olderLoading: false,
    });
    return true;
  }

  /**
   * 刷新恢复：把页补齐到上次翻到的最早一轮（oldestId）为止，
   * 大页连取、到最早或取完为止；上次已翻到最早（更早的可能
   * 只有调整标记、oldestId 不变）时补到没有更早为止。中途
   * 失败停在已补齐的部分，入口留着可重试。补的页数上限防存
   * 档异常时无限拉取。
   */
  async restoreOlderTurns(oldestId: number, toEarliest = false): Promise<void> {
    for (let pages = 0; pages < 25; pages++) {
      const current = this.state.olderTurns[0]?.id ?? this.state.turns[0]?.id;
      if (current === undefined || !this.state.hasOlderTurns) return;
      if (!toEarliest && current <= oldestId) return;
      if (!(await this.loadOlderTurns(100))) return;
    }
  }

  /** 设置里刚保存一笔手动调整：标记立刻进时间线，不等下次读记录。 */
  noteAdjustment(marker: DesireAdjustmentMarker) {
    this.set({ adjustments: mergeMarkers(this.state.adjustments, [marker]) });
  }

  /**
   * 删掉一条手动调整标记：服务端删条目并重放账本回退，页面
   * 这边只把标记从时间线移除，列表位置不动。成功返回 true。
   */
  async deleteDesireAdjustment(id: number): Promise<boolean> {
    const result = await api.deleteDesireAdjustment({ id }).catch(() => null);
    if (!result?.ok) return false;
    this.set({ adjustments: this.state.adjustments.filter((marker) => marker.id !== id) });
    return true;
  }

  private openingFallback() {
    // 生成失败：聊过就停在角色上一轮的最后一句，只有从没说过话才用档案里那句兜底。
    const turn = [...this.state.turns].reverse().find((t) => t.segments && t.segments.length > 0);
    if (turn?.segments) {
      this.showLastBubble(turn);
      return;
    }
    this.set({
      mood: "idle",
      waitingFor: null,
      emotion: "angry",
      lines: [this.state.greeting],
    });
    this.scheduleRest();
  }

  // ----- 说话（连续对话） -----

  private newRound(texts: string[]): Round {
    return {
      id: this.nextRoundId++,
      turnId: null,
      lines: texts.map((text) => ({ id: this.nextBubbleId++, text, sentAt: Date.now() })),
      clearedCount: 0,
      dispatchedCount: 0,
      responses: [],
      pendingInterrupted: [],
      holdLinesForDispatch: false,
      nextSeq: 1,
      attempt: null,
      generating: null,
      pendingStopped: false,
      stoppedAttempts: 0,
      blocked: false,
      stopped: false,
    };
  }

  private newAttempt(round: Round, kind: DispatchKind, includedCount: number, seqStart: number): Attempt {
    return {
      id: this.nextAttemptId++,
      round,
      kind,
      includedCount,
      seqStart,
      sentAt: Date.now(),
      generationDone: false,
      playbackStarted: false,
      playbackDone: false,
      enqueuedSeqs: new Set(),
      jobsTotal: 0,
      jobsDone: 0,
      listening: null,
      responseText: "",
      presentedText: "",
      responseRecorded: false,
      responseIndex: null,
      interrupted: false,
      interruptedNoteFinalized: false,
      interruptedNotes: [],
      playbackStopped: false,
      failed: false,
      gateToken: this.sendSeq,
    };
  }

  /**
   * 刷新/重进恢复未说完的一轮：按本地存档恢复用户行与积压，
   * 再和服务端记录对账——响应在离开期间到了就接着播，在途就
   * 接着等，短应答已播完就按规则发「用户停下来了」或合并
   * 积压。这一轮已被删掉（记录不在了）就放弃恢复，走开场。
   * 返回是否接上了这一轮。
   */
  private async restoreRound(): Promise<boolean> {
    const persisted = this.persistedRound;
    if (!persisted) return false;
    this.persistedRound = null;
    const round = this.newRound(persisted.texts);
    round.turnId = persisted.turnId;
    round.clearedCount = Math.min(persisted.clearedCount, persisted.texts.length);
    round.dispatchedCount = Math.min(persisted.dispatchedCount, persisted.texts.length);
    round.responses = persisted.responses;
    round.pendingInterrupted = persisted.pendingInterrupted ?? [];
    round.holdLinesForDispatch = persisted.holdLinesForDispatch === true;
    round.nextSeq = persisted.nextSeq;
    round.pendingStopped = persisted.pendingStopped;
    round.stoppedAttempts = persisted.stoppedAttempts;
    round.blocked = persisted.blocked;
    this.round = round;
    this.set({
      userBubbles: round.lines.slice(round.clearedCount).map((line) => ({
        id: line.id,
        text: line.text,
        status: round.blocked ? ("queued" as const) : ("active" as const),
      })),
    });
    let turn = round.turnId !== null ? this.state.turns.find((t) => t.id === round.turnId) : undefined;
    if (round.turnId !== null && !turn) {
      const result = await api.getTurn({ turnId: round.turnId }).catch(() => null);
      if (result?.turn) {
        turn = result.turn as Turn;
        this.putTurn(turn);
      }
    }
    if (round.turnId !== null && !turn) {
      // 这一轮的记录已经不在了（被删掉）：行一并清掉，走开场。
      this.endRound(round);
      this.set({ userBubbles: [] });
      return false;
    }
    if (round.turnId === null && persisted.attempt) {
      // 派发请求没回来就离开了：服务端若已记下这一轮，认领它，
      // 不重复派一份。
      const last = this.state.turns.at(-1);
      if (last && last.kind !== "opening" && last.userText === persisted.texts.join("\n")) {
        round.turnId = last.id;
        turn = last;
      }
    }
    this.wake();
    if (persisted.attempt) {
      const attempt = this.newAttempt(
        round,
        persisted.attempt.kind,
        persisted.attempt.includedCount,
        persisted.attempt.seqStart,
      );
      attempt.generationDone = persisted.attempt.generationDone;
      attempt.playbackDone = persisted.attempt.playbackDone;
      attempt.listening = persisted.attempt.listening;
      attempt.responseText = persisted.attempt.responseText;
      attempt.presentedText = persisted.attempt.presentedText ?? "";
      attempt.interrupted = persisted.attempt.interrupted === true;
      attempt.responseRecorded = attempt.generationDone && attempt.responseText.length > 0;
      // 已记进 responses 的那一位：被打断后改写呈现部分靠它。
      // 存档里 responses 最后一项就是这次响应（派发串行，后面
      // 还没有下一次），生成完才记过。
      attempt.responseIndex =
        attempt.responseRecorded && round.responses.length ? round.responses.length - 1 : null;
      round.attempt = attempt;
      if (turn) this.syncAttemptFromTurn(attempt, turn);
      if (attempt.interrupted && !attempt.generationDone && round.turnId !== null) {
        // 离开前被打断、补条还没生成完：气泡不再呈现，接着等
        // 生成完，尾巴记成打断说明后合并派发积压。
        round.generating = attempt;
        this.set({
          mood: "waiting",
          waitingFor: "reply",
          emotion: "thinking",
          lines: attempt.presentedText ? [attempt.presentedText] : [],
          notice: null,
        });
        void this.pollAttempt(attempt, this.epoch, turn);
        this.persistRound();
        return true;
      }
      if (attempt.playbackDone) {
        // 响应离开前已播完：全文留在气泡里，按播完的规则往下走
        // （短应答发停下来了/合并积压，正式回复清行结束）。它接
        // 住的行响应到达时本已清掉，这里再清一次兜住旧存档，刷
        // 新不把已回复过的文字带回来。被打断的不全文呈现——没
        // 播的尾巴不能刷新一下就全亮出来，只按播完的规则合并派
        // 发，打断说明随派发带上。
        this.clearUserLines(round, attempt.includedCount);
        if (attempt.interrupted) {
          this.finalizeInterruptedAttempt(attempt);
          this.set({
            mood: "waiting",
            waitingFor: "reply",
            emotion: "thinking",
            lines: attempt.presentedText ? [attempt.presentedText] : [],
            notice: null,
          });
        } else if (turn?.segments) this.showLastBubble(turn);
        this.transitionAfterPlayback(attempt);
        return true;
      }
      if (round.turnId === null) {
        // 派发没递到服务端：重新派这一轮。
        round.attempt = null;
        this.dispatchAttempt(round, round.responses.length ? "merge" : "first");
        return true;
      }
      round.generating = attempt.generationDone ? null : attempt;
      this.set({ mood: "waiting", waitingFor: "reply", emotion: "thinking", lines: [], notice: null });
      if (turn) this.enqueueAttemptBubbles(attempt, turn);
      if (!attempt.generationDone) void this.pollAttempt(attempt, this.epoch, turn);
      else if (attempt.jobsTotal === 0 && turn) {
        // 生成完但气泡没对上（记录被改过）：按已播完收尾，不卡住；
        // 响应已到，接住的行照样清掉不带回来。
        this.clearUserLines(round, attempt.includedCount);
        attempt.playbackDone = true;
        if (turn.segments) this.showLastBubble(turn);
        this.transitionAfterPlayback(attempt);
      }
      this.persistRound();
      return true;
    }
    if (round.blocked) {
      if (turn?.segments) this.showLastBubble(turn);
      this.set({ mood: "idle", waitingFor: null, notice: pack.copy.replyTimeout });
      return true;
    }
    if (round.pendingStopped) {
      if (turn?.segments) this.showLastBubble(turn);
      this.set({ mood: "idle", waitingFor: null, listening: true, notice: null });
      return true;
    }
    // 还没派出去的段落（开场生成期间堆积、旧版本排队消息）：
    // 直接派给她，不另开场。
    this.maybeDispatchRound();
    return true;
  }

  /**
   * 用户说一段：第一段立刻派给她；她生成期间的新段在客户端
   * 堆积、不发，响应开始播放时合并重发。正式回复播放期间开
   * 口，就打断她让位，累积段落立刻合并派发，不等播完；短应
   * 答播放期间的新段照旧堆积，播完合并。输入不锁，这段进用
   * 户气泡多行里，她的响应到了就移除。触发只认这一段定稿文字
   * （语音识别的 final 段或打字发送），识别中的半句不打断，
   * 回声过滤在皮肤层照旧先行。
   */
  send(text: string) {
    const userText = text.trim();
    if (!userText) return;
    // 用户开口：此前在途的决策门补条过期，后台轮询不再追加。
    // 正在看留话串就离开信件呈现，串随回话在服务端闭合。
    this.sendSeq += 1;
    this.silenceSince = Date.now();
    this.exitLetter();
    this.wake();
    let round = this.round;
    if (!round) {
      round = this.newRound([]);
      this.round = round;
    }
    const line: RoundLine = { id: this.nextBubbleId++, text: userText, sentAt: Date.now() };
    round.lines.push(line);
    round.stoppedAttempts = 0;
    round.pendingStopped = false;
    this.set({
      userBubbles: [...this.state.userBubbles, { id: line.id, text: userText, status: "active" }],
      listening: false,
      notice: null,
    });
    this.persistRound();
    // 排队等留话渐隐的开场还没播他就开口：作废不播，没播的
    // 全文记成没听见随回复派发带上（连续对话打断同一套）。
    // 生成完了立刻记、回复马上派；还在生成就等全文到齐补记
    // 再派（playOpening 收尾），舞台先转等待他的回复。
    if (this.queuedOpening && !this.queuedOpening.released) {
      const queued = this.queuedOpening;
      this.openingPlaybackStopped = true;
      this.letterFadeDone = false;
      if (queued.generationDone) {
        this.queuedOpening = null;
        this.openingGenerating = false;
        this.recordInterruptedNote(round, "", this.openingText);
        this.persistRound();
      } else {
        this.pendingOpeningInterrupt = {
          openingId: queued.openingId,
          presentedText: "",
          round,
        };
        this.set({
          mood: "waiting",
          waitingFor: "reply",
          emotion: "thinking",
          lines: [],
          speakingTurn: null,
        });
      }
    }
    // 开口打断：正式回复/开场/重播正在播放或排队就让位。打断
    // 本身可能已经走 transitionAfterPlayback 把累积段落合并派
    // 出去了（下面 generating 检查会拦住重复派发）；下一条响应
    // 已在生成时只停播放，这段堆积，等它开始播放时合并。
    this.interruptPlaybackForSend(round);
    if (round.blocked && !round.generating) {
      // 上次生成失败暂停着：新段说出口就把整轮合并重试。
      round.blocked = false;
      this.dispatchAttempt(round, round.turnId !== null ? "merge" : "first");
      return;
    }
    if (round.generating || this.openingGenerating) return; // 堆积，等合并重发
    const attempt = round.attempt;
    if (!attempt || attempt.playbackDone || attempt.failed) {
      this.dispatchAttempt(round, round.turnId !== null ? "merge" : "first");
    }
    // 短应答正在播放或排队播放：不打断，这段是积压，播完合并。
  }

  /**
   * 用户开口发来新段时打断播放：正在播放或排队的是正式回复
   * （listening === false）、开场或重播，就取消当前与排队的
   * 正式气泡、停掉语音。短应答（listening === true）正在播
   * 放时不打断——那本来就是她在让话轮，新段照旧堆积。
   *
   * 打断不等于手动停止：不置 round.stopped、不结束这一轮、
   * 不清掉未被接住的用户行。正式回复已生成完且没有下一条在
   * 生成时，直接走 transitionAfterPlayback 的行清理与合并派
   * 发，累积段落立刻发；下一条响应已在生成时只停当前播放，
   * 新段堆积，它开始播放时照旧合并（生成串行，不叠派）。被
   * 打断的这条本身还在生成补条时，后面到的气泡不再呈现，生
   * 成完再合并派发。开场还在生成时同理，生成完补打断说明。
   */
  private interruptPlaybackForSend(round: Round): boolean {
    const playing = this.playingJob;
    const playingInterruptible =
      !!playing &&
      (playing.gateSupplement === true ||
        playing.kind !== "reply" ||
        playing.attempt?.listening === false);
    if (playing && !playingInterruptible) return false; // 短应答在播，不打断
    const shouldCancel = (job: PlayJob): boolean => {
      if (job === playing) return true;
      if (job.gateSupplement) return true; // 决策门补条让位，不串新一轮
      if (job.kind !== "reply") return true; // 排队的开场/重播一并让位
      const attempt = job.attempt;
      if (!attempt || attempt.listening !== false) return false; // 短应答留着播
      // 下一条响应已在生成：它的气泡留着开始播放时合并积压；
      // 正在播的这条本身在生成补条则取消，后到的也不再呈现。
      return round.generating !== attempt || attempt === playing?.attempt;
    };
    const queuedTargets = this.playQueue.filter(shouldCancel);
    if (!playingInterruptible && !queuedTargets.length) return false;
    const targets = [...(playingInterruptible && playing ? [playing] : []), ...queuedTargets];
    const targetSet = new Set(targets);
    this.playQueue = this.playQueue.filter((job) => !targetSet.has(job));
    const targetAttempts = new Map<number, Attempt>();
    let interruptedOpeningId: number | null = null;
    for (const job of targets) {
      job.cancelled = true;
      if (job.attempt) targetAttempts.set(job.attempt.id, job.attempt);
      if (job.kind === "opening" && job.openingId !== undefined && !job.gateSupplement)
        interruptedOpeningId = job.openingId;
    }
    // 语音立刻停：当前句与排队的句子信号全部放行，播放循环
    // 靠 job.cancelled 退出，不等播完、也不等字幕停留走完。
    sound.clearVoice();
    round.holdLinesForDispatch = true;
    if (interruptedOpeningId !== null) {
      this.openingPlaybackStopped = true; // 后面到的开场补条也不再呈现
      if (this.openingGenerating) {
        this.pendingOpeningInterrupt = {
          openingId: interruptedOpeningId,
          presentedText: this.openingPresentedText,
          round,
        };
      } else {
        this.recordInterruptedNote(round, this.openingPresentedText, this.openingText);
      }
    }
    const attempts = [...targetAttempts.values()].sort((a, b) => a.seqStart - b.seqStart);
    for (const attempt of attempts) {
      attempt.interrupted = true;
      attempt.playbackDone = true;
      // 已生成完的立刻把没播的尾巴记成打断说明；还在生成补
      // 条的等生成完（onAttemptGenerationDone）再记，尾巴才全。
      if (attempt.generationDone) this.finalizeInterruptedAttempt(attempt);
    }
    this.set({ listening: false, mood: "waiting", waitingFor: "reply", emotion: "thinking" });
    this.persistRound();
    // 最新一条已生成完的正式回复走现有的播完转移：清掉它接住
    // 的行；没有下一条在生成就立刻合并派发累积段落，有生成
    // 中的就只清行、新段继续堆积。还在生成补条的这条等生成完
    // 由 onAttemptGenerationDone 合并派发。
    const latest = attempts.at(-1);
    if (latest?.generationDone) this.transitionAfterPlayback(latest);
    return true;
  }

  /** 记一条打断说明：实际呈现的部分算说出口，没播的尾巴标明
   *  他没听见。尾巴为空（说到最后一句才被打断）就不记。 */
  private recordInterruptedNote(round: Round, spoken: string, fullText: string) {
    const unheard = fullText.startsWith(spoken) ? fullText.slice(spoken.length) : fullText;
    if (!unheard.trim()) return;
    const note = { spoken, unheard };
    const duplicate = round.pendingInterrupted.some(
      (n) => n.spoken === note.spoken && n.unheard === note.unheard,
    );
    if (!duplicate) round.pendingInterrupted.push(note);
  }

  /**
   * 被打断的正式回复收尾：responses 里只留实际呈现的部分，
   * 没播的尾巴记成打断说明随下一派发带上。生成完时调用（打
   * 断当下已生成完的立刻调，还在生成补条的等生成完调）。
   */
  private finalizeInterruptedAttempt(attempt: Attempt) {
    if (attempt.interruptedNoteFinalized) return;
    attempt.interruptedNoteFinalized = true;
    const round = attempt.round;
    if (attempt.responseRecorded && attempt.responseIndex !== null) {
      round.responses[attempt.responseIndex] = attempt.presentedText;
    } else if (attempt.presentedText) {
      attempt.responseIndex = round.responses.length;
      round.responses.push(attempt.presentedText);
      attempt.responseRecorded = true;
    }
    this.recordInterruptedNote(round, attempt.presentedText, attempt.responseText);
    this.persistRound();
  }

  /** 开场生成完后补记打断说明：全文到齐，尾巴才算得准。 */
  private finalizePendingOpeningInterrupt() {
    const pending = this.pendingOpeningInterrupt;
    if (!pending) return;
    this.pendingOpeningInterrupt = null;
    if (pending.round.stopped || this.round !== pending.round) return;
    this.recordInterruptedNote(pending.round, pending.presentedText, this.openingText);
    this.persistRound();
  }

  /** 输入框打字状态：短应答播完时若有正在打的字，先不发
   *  「用户停下来了」——字发出来就合并重发，删空了就发停下
   *  来了。皮肤每次按键都报，只记私有字段不触发渲染。 */
  noteTyping(hasDraft: boolean) {
    this.draftActive = hasDraft;
    if (hasDraft) {
      this.silenceSince = Date.now();
      return;
    }
    const round = this.round;
    if (round?.pendingStopped && !round.generating && !this.openingGenerating) {
      round.pendingStopped = false;
      this.dispatchAttempt(round, "stopped");
    }
  }

  /** 能派就派：开场生成完、播放队列空了时接上堆积的话。 */
  private maybeDispatchRound() {
    const round = this.round;
    if (!round || round.stopped || round.generating || round.blocked || this.openingGenerating) return;
    if (!this.state.loaded) return;
    if (round.pendingStopped) {
      if (!this.draftActive) {
        round.pendingStopped = false;
        this.dispatchAttempt(round, "stopped");
      }
      return;
    }
    if (round.lines.length > round.dispatchedCount) {
      const attempt = round.attempt;
      if (!attempt || attempt.playbackDone || attempt.failed) {
        this.dispatchAttempt(round, round.turnId !== null ? "merge" : "first");
      }
    }
  }

  /**
   * 派一次生成：把这一轮全部段落（原请求加积压）带上她已说
   * 出口的响应派给她。生成与播放重叠——响应播放时派下一次，
   * 下一次生成期间上一条照常朗读；同一时间只有一个生成。
   */
  private dispatchAttempt(round: Round, kind: DispatchKind) {
    if (round.stopped || round.generating || this.openingGenerating || this.round !== round) return;
    const includedCount = kind === "stopped" ? round.dispatchedCount : round.lines.length;
    const attempt = this.newAttempt(round, kind, includedCount, round.nextSeq);
    // 攒着的打断说明随这次派发带上，标明哪部分他没听见；
    // 派发失败时 failAttempt 还回来，下一派发再带。
    attempt.interruptedNotes = round.pendingInterrupted;
    round.pendingInterrupted = [];
    round.attempt = attempt;
    round.generating = attempt;
    round.dispatchedCount = includedCount;
    round.pendingStopped = false;
    round.blocked = false;
    this.setBubbleStatus(
      round.lines.slice(round.clearedCount).map((line) => line.id),
      "active",
    );
    this.wake();
    this.persistRound();
    // 刚打断过播放时，她说到一半的气泡留在画面上句末小点，
    // 不清空成等待小点；其余新一轮照旧清掉上一条。
    const holdLines = round.holdLinesForDispatch;
    round.holdLinesForDispatch = false;
    if (!this.playingJob && !this.playQueue.length) {
      // 她没在说话：新一轮先清掉上一条的补播语音、转等待小点；
      // 合并/停下来了时上一条响应留在气泡里、句末小点。
      if (kind === "first" && !holdLines) sound.clearVoice();
      this.set({
        listening: false,
        mood: "waiting",
        waitingFor: "reply",
        emotion: "thinking",
        lines: kind === "first" && !holdLines ? [] : this.state.lines,
        speakingTurn: null,
        notice: null,
      });
    } else {
      this.set({ listening: false, waitingFor: "reply", notice: null });
    }
    void this.runDispatch(attempt, this.epoch);
  }

  private async runDispatch(attempt: Attempt, epoch: number) {
    const round = attempt.round;
    try {
      const texts = round.lines.map((line) => line.text);
      const { turn } = await api.talk({
        text: texts[0] ?? "",
        texts,
        turnId: round.turnId ?? undefined,
        dispatchKind: attempt.kind,
        priorResponses: [...round.responses],
        interrupted: attempt.interruptedNotes,
        seqStart: attempt.seqStart,
        stoppedAgain: attempt.kind === "stopped" && round.stoppedAttempts >= 1,
        ...this.localTime(),
      });
      if (epoch !== this.epoch || round.stopped) return;
      round.turnId = turn.id;
      this.putTurn(turn as Turn);
      this.persistRound();
      if (!turn.dispatched) {
        this.failAttempt(attempt, turn.error ?? "这句话没能递出去，再发一次试试。");
        return;
      }
      await this.pollAttempt(attempt, epoch, turn as Turn);
    } catch {
      if (epoch === this.epoch && !round.stopped) this.failAttempt(attempt, "没发出去，检查一下网络再试。");
    }
  }

  /** 这次派发的响应气泡（编号从 seqStart 起）。 */
  private attemptBubbles(turn: Turn, attempt: Attempt): Bubble[] {
    return bubblesOf(turn).filter((bubble) => bubble.seq >= attempt.seqStart);
  }

  /** 把服务端记录里的响应对到这次派发上（在听标志、全文、编号）。 */
  private syncAttemptFromTurn(attempt: Attempt, turn: Turn): Bubble[] {
    const bubbles = this.attemptBubbles(turn, attempt);
    if (!bubbles.length) return bubbles;
    attempt.listening = bubbles.at(-1)?.listening ?? false;
    attempt.responseText = bubbles.flatMap((bubble) => bubble.segments.map((seg) => seg.text)).join("");
    const maxSeq = Math.max(...bubbles.map((bubble) => bubble.seq));
    attempt.round.nextSeq = Math.max(attempt.round.nextSeq, maxSeq + 1);
    return bubbles;
  }

  /**
   * 响应气泡到了就入播放队列（短应答和正式回复一样逐句播、
   * 带语音），已入队的不重复。回复一到就先清掉它接住的那几
   * 行用户气泡，不等开始播、更不等播完：话已经递到了，自己
   * 的文字还挂着容易误触重发。生成期间积压的新行不在这次派
   * 发的 includedCount 里，原样留着。返回这次新入队的气泡数。
   */
  private enqueueAttemptBubbles(attempt: Attempt, turn: Turn): number {
    const round = attempt.round;
    const bubbles = this.syncAttemptFromTurn(attempt, turn);
    if (!bubbles.length) return 0;
    this.clearUserLines(round, attempt.includedCount);
    // 已到的气泡全部句子先并行预热合成，轮到时直接出声。
    const seenAt = Date.now();
    sound.warm(bubbles.flatMap((bubble) => bubble.segments.map((seg) => seg.text)));
    let added = 0;
    for (const bubble of bubbles) {
      if (attempt.enqueuedSeqs.has(bubble.seq)) continue;
      attempt.enqueuedSeqs.add(bubble.seq);
      attempt.jobsTotal += 1;
      added += 1;
      // 被打断的正式回复后面到的补条不再呈现，只记全文算尾巴。
      if (!attempt.playbackStopped && !attempt.interrupted && !round.stopped && round.turnId !== null) {
        this.enqueueJob({
          kind: "reply",
          group: `turn:${round.turnId}`,
          segments: bubble.segments,
          turnId: round.turnId,
          voiceKey: `turn:${round.turnId}:${bubble.seq}`,
          trace: {
            label: `turn:${round.turnId}:${bubble.seq}`,
            sendAt: attempt.sentAt,
            replySeenAt: seenAt,
          },
          attempt,
          gapBefore: bubble.seq > attempt.seqStart,
        });
      } else {
        attempt.jobsDone += 1;
      }
    }
    if (attempt.listening && !round.stopped) this.set({ listening: true });
    this.persistRound();
    return added;
  }

  /**
   * 等一次派发的响应生成：气泡逐条轮询到、逐条入播放队列，
   * 自判补条接着播；第一条迟迟不来才算失败（行留着，下一段
   * 合并重试），自判补条超时就停在已到的气泡上。快段落下、
   * 只剩决策门后台核验时生成即算完成（不占思考态，补条转后
   * 台静默轮询）。文字全到那一刻，若响应已在播放且有积压，
   * 立刻合并重发下一次。
   */
  private async pollAttempt(attempt: Attempt, epoch: number, initial?: Turn) {
    const round = attempt.round;
    let current = initial;
    let deadline = Date.now() + REPLY_TIMEOUT;
    while (Date.now() < deadline) {
      if (current) {
        const added = this.enqueueAttemptBubbles(attempt, current);
        if (added > 0) deadline = Date.now() + MORE_TIMEOUT;
        const bubbles = this.attemptBubbles(current, attempt);
        if (bubbles.length && !awaitingMore(current)) break;
        if (current.error && !bubbles.length) break;
      }
      await sleep(POLL_REPLY);
      if (epoch !== this.epoch || round.stopped) return;
      if (round.turnId === null) return;
      const reply = await api.getTurn({ turnId: round.turnId }).catch(() => null); // 漏掉一次轮询就再问
      if (epoch !== this.epoch || round.stopped) return;
      if (reply?.turn) {
        current = reply.turn as Turn;
        this.putTurn(current);
      }
    }
    if (epoch !== this.epoch || round.stopped) return;
    const bubbles = current ? this.attemptBubbles(current, attempt) : [];
    if (!bubbles.length) {
      this.failAttempt(attempt, pack.copy.replyTimeout);
      return;
    }
    this.onAttemptGenerationDone(attempt);
    // 决策门还在后台核验：静默轮询补条。用户已开口（计数变
    // 了）或还有积压待合并时不追加——过期补条服务端作废。
    if (
      current &&
      round.turnId !== null &&
      isGatePending(current) &&
      !attempt.interrupted &&
      !round.generating &&
      round.lines.length <= round.dispatchedCount
    ) {
      this.watchGateSupplement({
        kind: "turn",
        id: round.turnId,
        knownSeqs: new Set(bubblesOf(current).map((bubble) => bubble.seq)),
        token: attempt.gateToken,
      });
    }
  }

  /**
   * 刷新/恢复时决策门还在后台核验：静默接着等补条，不恢复思
   * 考态。还有积压待合并或响应在生成时不看——那条通路会让
   * 过期补条作废。
   */
  private maybeWatchGateTurn(turn: Turn) {
    if (!isGatePending(turn)) return;
    if (this.round?.generating) return;
    if (this.round && this.round.lines.length > this.round.dispatchedCount) return;
    this.watchGateSupplement({
      kind: "turn",
      id: turn.id,
      knownSeqs: new Set(bubblesOf(turn).map((bubble) => bubble.seq)),
      token: this.sendSeq,
      voiceKeyFor: (seq) => voiceKeyOf(turn, seq),
    });
  }

  /**
   * 决策门后台轮询：不显示思考、不锁输入，静默查补条。补条到
   * 了作为新气泡自然追加播放（追加前不预告等待）；核对无误、
   * 已作废或超时就无声结束。用户开口（发送计数变化）立刻停，
   * 过期补条不串到新一轮后面。
   */
  private watchGateSupplement(args: {
    kind: "turn" | "opening";
    id: number;
    knownSeqs: Set<number>;
    token: number;
    voiceKeyFor?: (seq: number) => string;
  }) {
    const key = `${args.kind}:${args.id}`;
    if (this.gateWatches.has(key) || args.token !== this.sendSeq) return;
    this.gateWatches.add(key);
    const epoch = this.epoch;
    const live = () => epoch === this.epoch && args.token === this.sendSeq;
    void (async () => {
      try {
        const deadline = Date.now() + MORE_TIMEOUT;
        while (Date.now() < deadline && live()) {
          await sleep(POLL_REPLY);
          if (!live()) return;
          const row =
            args.kind === "turn"
              ? ((await api.getTurn({ turnId: args.id }).catch(() => null))?.turn as
                  | Turn
                  | null
                  | undefined)
              : (await api.getOpening({ openingId: args.id }).catch(() => null))?.opening;
          if (!live() || !row) return;
          if (args.kind === "turn") this.putTurn(row as Turn);
          const supplement = bubblesOf(row as Pick<Turn, "bubbles" | "segments">).find(
            (bubble) => bubble.gate && !args.knownSeqs.has(bubble.seq),
          );
          if (supplement) {
            this.wake();
            sound.warm(supplement.segments.map((seg) => seg.text));
            const voiceKey =
              args.voiceKeyFor?.(supplement.seq) ??
              (args.kind === "opening"
                ? `opening:${args.id}:${supplement.seq}`
                : `turn:${args.id}:${supplement.seq}`);
            this.enqueueJob({
              kind: args.kind === "opening" ? "opening" : "reply",
              group: args.kind === "opening" ? `opening:${args.id}` : `turn:${args.id}`,
              segments: supplement.segments,
              turnId: args.kind === "turn" ? args.id : null,
              openingId: args.kind === "opening" ? args.id : undefined,
              voiceKey,
              trace: { label: voiceKey, replySeenAt: Date.now() },
              gateSupplement: true,
              gapBefore: true,
            });
            return;
          }
          // 核对无误静默收尾、已作废或判定失败：全程无感结束。
          if (!row.moreComing) return;
        }
      } finally {
        this.gateWatches.delete(key);
      }
    })();
  }

  /** 响应文字全到了：记下她说出口的话；已在播放且有积压就
   *  合并重发；已经播完（补条超时）就按播完往下走。被打断的
   *  只记实际呈现的部分，尾巴记成打断说明随合并派发带上。 */
  private onAttemptGenerationDone(attempt: Attempt) {
    if (attempt.generationDone) return;
    attempt.generationDone = true;
    const round = attempt.round;
    if (round.generating === attempt) round.generating = null;
    if (attempt.interrupted) {
      this.finalizeInterruptedAttempt(attempt);
    } else if (attempt.responseText && !attempt.responseRecorded) {
      attempt.responseIndex = round.responses.length;
      round.responses.push(attempt.responseText);
      attempt.responseRecorded = true;
    }
    this.persistRound();
    if (round.stopped || this.round !== round) return;
    if (
      // 被打断的这条可能还没开始播放就被取消（气泡间隔里），
      // 生成完同样立刻合并派发积压，不等一个不会来的播放开始。
      (attempt.playbackStarted || attempt.interrupted) &&
      round.attempt === attempt &&
      round.lines.length > round.dispatchedCount
    ) {
      this.dispatchAttempt(round, "merge");
      return;
    }
    if (
      attempt.interrupted &&
      attempt.playbackDone &&
      round.attempt === attempt &&
      attempt.listening === false
    ) {
      // 被打断且没有积压（积压已被别的派发带走）：按播完转移
      // 清行结束，打断说明已随那次派发带上或攒在 round 里。
      this.transitionAfterPlayback(attempt);
      return;
    }
    if (!attempt.playbackDone && attempt.jobsTotal > 0 && attempt.jobsDone >= attempt.jobsTotal) {
      attempt.playbackDone = true;
      this.persistRound();
      this.transitionAfterPlayback(attempt);
      return;
    }
    if (this.state.mood === "waiting") this.set({ waitingFor: this.nextWaitingFor() });
  }

  /**
   * 响应开始播放：生成期间堆积的新段在这一刻与原请求合并、
   * 带上她的响应重发，下一次生成与这次朗读重叠。补条还在
   * 生成时等文字全到再派（onAttemptGenerationDone）。
   */
  private onAttemptPlaybackStarted(attempt: Attempt) {
    if (attempt.playbackStarted) return;
    attempt.playbackStarted = true;
    const round = attempt.round;
    if (round.stopped || this.round !== round || round.attempt !== attempt || round.generating) return;
    if (attempt.generationDone && round.lines.length > round.dispatchedCount) {
      this.dispatchAttempt(round, "merge");
    }
  }

  /**
   * 一次响应播完往下走：接住的行响应到达时已清掉（这里再清
   * 一次兜底），正式回复有积压合并重发、无积压结束这一轮；
   * 短应答有积压合并重发，无积压发「用户停下来了」（正在打
   * 字就先在听等着）。
   */
  private transitionAfterPlayback(attempt: Attempt) {
    const round = attempt.round;
    if (round.stopped || this.round !== round) return;
    const isLatest = round.attempt === attempt;
    if (attempt.listening === false) {
      this.clearUserLines(round, attempt.includedCount);
      this.set({ listening: false });
      if (!isLatest || round.generating) return;
      if (round.lines.length > round.dispatchedCount) {
        this.dispatchAttempt(round, "merge");
      } else {
        this.endRound(round);
        this.maybeFinish();
      }
      return;
    }
    // 短应答：接住的行已在响应到达时清掉，她在听后文。
    if (!isLatest || round.generating) return;
    if (attempt.kind === "stopped") {
      round.stoppedAttempts += 1;
      if (round.stoppedAttempts >= 2) {
        // 发了两次「用户停下来了」她还带标记应答：不再循环，
        // 清行结束这一轮，短应答已记在聊天记录里。
        this.clearUserLines(round, attempt.includedCount);
        this.endRound(round);
        this.maybeFinish();
        return;
      }
    }
    if (round.lines.length > round.dispatchedCount) {
      this.dispatchAttempt(round, "merge");
      return;
    }
    if (this.draftActive) {
      round.pendingStopped = true;
      this.persistRound();
      this.set({ listening: true, mood: "idle", waitingFor: null, speakingTurn: null });
      return;
    }
    this.dispatchAttempt(round, "stopped");
  }

  /** 一次派发失败：行留着不淡出，暂停派发等用户下一段合并
   *  重试，不自动连环重试；正在朗读的上一条不受影响。 */
  private failAttempt(attempt: Attempt, notice: string) {
    if (attempt.failed) return;
    attempt.failed = true;
    const round = attempt.round;
    if (round.generating === attempt) round.generating = null;
    if (round.attempt === attempt) round.attempt = null;
    // 这次派发没递到她手里：带上的打断说明还回去，下一派发
    // 再带；这条本身被打断过、尾巴已知的也一并记下。
    if (attempt.interruptedNotes.length) {
      round.pendingInterrupted = [...attempt.interruptedNotes, ...round.pendingInterrupted];
      attempt.interruptedNotes = [];
    }
    if (attempt.interrupted) this.finalizeInterruptedAttempt(attempt);
    round.blocked = true;
    round.pendingStopped = false;
    this.setBubbleStatus(
      round.lines.slice(round.clearedCount).map((line) => line.id),
      "queued",
    );
    this.persistRound();
    if (this.playingJob || this.playQueue.length) {
      this.set({ listening: false, notice, waitingFor: this.nextWaitingFor() });
    } else {
      this.set({
        listening: false,
        mood: "idle",
        waitingFor: null,
        speakingTurn: null,
        emotion: "troubled",
        notice,
      });
      this.scheduleRest();
    }
  }

  /** 历史里手动重播：把一轮旧回复再逐句呈现一遍（进入不重播，
   *  只有这里明说要再看才逐句演）。正在连续对话（她在说、在
   *  生成、还有没被接住的话）时不重播，面板里按钮也禁用；
   *  重播期间用户照样可以说话排队，回复排在重播后面读。 */
  replay(turnId: number) {
    // 翻出来的更早轮次同样能重播，与最近轮次同待遇。
    const turn =
      this.state.turns.find((t) => t.id === turnId) ??
      this.state.olderTurns.find((t) => t.id === turnId);
    if (!turn?.segments) return;
    if (this.playingJob || this.playQueue.length || this.round?.generating || this.openingGenerating) return;
    if (this.state.userBubbles.some((b) => b.status !== "leaving")) return;
    this.exitLetter();
    const bubbles = bubblesOf(turn);
    if (!bubbles.length) return;
    this.wake();
    sound.clearVoice();
    // 先同步清掉舞台上的全文、转等待小点，面板关掉那一帧看到
    // 的就是小点，不会先闪一下完整文字再从第一句播起。第一句
    // 语音出声那一刻字幕才出现（playBubble 的音画对齐）。
    this.set({
      mood: "waiting",
      waitingFor: "replay",
      emotion: "neutral",
      lines: [],
      speakingTurn: turn.id,
      notice: null,
    });
    sound.warm(bubbles.flatMap((bubble) => bubble.segments.map((seg) => seg.text)));
    for (const bubble of bubbles) {
      this.enqueueJob({
        kind: "replay",
        group: `replay:${turn.id}`,
        segments: bubble.segments,
        turnId: turn.id,
        voiceKey: voiceKeyOf(turn, bubble.seq),
        trace: { label: `${voiceKeyOf(turn, bubble.seq)}:重播`, replySeenAt: Date.now() },
        gapBefore: bubble.seq > 1,
      });
    }
  }

  /**
   * 停下正在朗读的这一轮：整轮跳过（在途生成到了也只记
   * 历史），用户行淡出、这一轮结束，不再自动派发。她短应答
   * 时停读也一样——用户叫停就不追着正式回复。
   */
  stop() {
    const job = this.playingJob;
    if (!job) return;
    // 同一轮还没读的气泡一并跳过。
    const skipped = this.playQueue.filter((j) => j.group === job.group);
    this.playQueue = this.playQueue.filter((j) => j.group !== job.group);
    for (const j of skipped) j.cancelled = true;
    job.cancelled = true;
    if (job.kind === "opening") this.openingPlaybackStopped = true;
    const round = job.attempt?.round;
    if (round && this.round === round) {
      round.stopped = true;
      if (round.attempt) round.attempt.playbackStopped = true;
      this.clearUserLines(round, round.lines.length);
      this.endRound(round);
    }
    sound.clearVoice();
    // 播放循环里 playBubble 的 live 检查会让它退出并接着读
    // 下一轮；没有下一轮时循环收尾。
    if (!this.playQueue.length && !this.round?.generating && !this.openingGenerating && !this.round) {
      this.set({ mood: "idle", waitingFor: null, speakingTurn: null, listening: false });
      this.scheduleRest();
    } else if (!this.playQueue.length) {
      this.set({ mood: "waiting", waitingFor: this.nextWaitingFor(), emotion: "thinking", speakingTurn: null });
    }
  }

  /** 开关声音（顶栏静音键与设置开关共用）：立刻生效，选择记下，
   *  下次进入默认这次的。关掉时正在播的语音立刻停。 */
  setSoundEnabled(enabled: boolean) {
    sound.setEnabled(enabled);
    // 刚打开声音，合成通道可能还是凉的，先静默预热。
    if (enabled) sound.warmUpChannel();
    void api.setSoundEnabled({ enabled }).catch(() => {});
  }

  /** 档案保存/恢复后，页面上的名字和兜底开场白立刻跟着变。 */
  setCharacter(name: string, greeting: string) {
    this.set({ characterName: name, greeting });
  }

  /**
   * 按勾选范围清空（设置面板确认后调用）：默认只清聊天记录。
   * 勾了聊天记录才停播、清舞台并在清完后重新开场；只清她记
   * 住的事 / 共享近况与背景时舞台原样不动，下一句
   * 回复自然按清完的状态来。成功返回 true；没清掉返回 false，
   * 面板留着勾选让用户再试（清聊天记录失败时把服务端还留着
   * 的记录读回来、舞台回到最后一句，不假装已清）。
   */
  async clearHistory(
    scope: ClearScope = { history: true, memories: false, shared: false },
  ): Promise<boolean> {
    if (!scope.history) {
      const result = await api.clearHistory(scope).catch(() => null);
      return result?.ok === true;
    }
    this.epoch += 1;
    for (const job of this.playQueue) job.cancelled = true;
    if (this.playingJob) this.playingJob.cancelled = true;
    this.playQueue = [];
    this.playingJob = null;
    this.playbackRunning = false;
    if (this.round) this.round.stopped = true;
    this.round = null;
    this.persistedRound = null;
    this.openingGenerating = false;
    this.queuedOpening = null;
    this.letterFadeDone = false;
    this.pendingOpeningInterrupt = null;
    this.gateWatches.clear();
    this.draftActive = false;
    this.shownTurnId = null;
    try {
      localStorage.removeItem(OUTBOX_KEY);
    } catch {
      // 存档清不掉也无妨。
    }
    sound.clearVoice();
    this.openLetter = null;
    this.exitLetter();
    this.wake();
    this.set({
      mood: "idle",
      waitingFor: null,
      speakingTurn: null,
      lines: [],
      userBubbles: [],
      listening: false,
      emotion: "neutral",
      notice: null,
    });
    const result = await api.clearHistory(scope).catch(() => null);
    if (!result?.ok) {
      await this.refreshTurns();
      this.restoreLastTurn();
      return false;
    }
    // 记录清空，翻出的更早页与面板位置存档一并清，不留指向
    // 已删轮次的锚点。
    clearLogView();
    this.set({
      turns: [],
      olderTurns: [],
      hasOlderTurns: false,
      adjustments: [],
      olderLoaded: false,
      olderFailed: false,
    });
    void this.opening();
    return true;
  }

  /**
   * 删掉「聊过的话」里的一轮（确认在面板里做）：服务端删用户
   * 文字与她的回应（开场轮连开场记录一起），源自这一轮的
   * 记忆、引用它的近况与语音缓存一并清理。页面这边：记录
   * 移除；若正是进行中的这一轮或舞台上呈现的那轮，停播、
   * 清行、清气泡，不再派发。删最新开场不触发新开场，舞台
   * 回到安静状态；删旧开场不动舞台上正在呈现的内容。
   */
  async deleteTurn(turnId: number): Promise<boolean> {
    // 翻出来的更早轮次同样能删，级联走服务端同一通路。
    const turn =
      this.state.turns.find((t) => t.id === turnId) ??
      this.state.olderTurns.find((t) => t.id === turnId);
    const openingId = turn?.kind === "opening" ? turn.openingId : null;
    const wasLast = this.state.turns.at(-1)?.id === turnId;
    const result = await api.deleteTurn({ turnId }).catch(() => null);
    if (!result?.ok) return false;
    this.set({
      turns: this.state.turns.filter((t) => t.id !== turnId),
      olderTurns: this.state.olderTurns.filter((t) => t.id !== turnId),
    });
    // 删的是正在呈现的留话串里的一条：串里移除，停到相邻一条；
    // 删光了就离开信件呈现，排队开场随即释放播放（没删光停留
    // 重新起算，开场继续等）。
    const letter = this.state.letter;
    if (letter && letter.notes.some((note) => note.id === turnId)) {
      const notes = letter.notes.filter((note) => note.id !== turnId);
      if (!notes.length) {
        this.openLetter = null;
        this.exitLetter();
        this.shownTurnId = null;
        this.set({ mood: "idle", waitingFor: null, speakingTurn: null, lines: [] });
        this.letterFadeDone = true;
        this.tryReleaseQueuedOpening();
      } else {
        const index = Math.min(letter.index, notes.length - 1);
        this.openLetter = { threadId: letter.threadId, notes };
        this.showLetterNote({ threadId: letter.threadId, notes, index });
      }
      return true;
    }
    const round = this.round;
    if (round && round.turnId === turnId) {
      round.stopped = true;
      if (round.attempt) round.attempt.playbackStopped = true;
      for (const job of this.playQueue) if (job.group === `turn:${turnId}`) job.cancelled = true;
      this.playQueue = this.playQueue.filter((job) => job.group !== `turn:${turnId}`);
      if (this.playingJob?.group === `turn:${turnId}`) this.playingJob.cancelled = true;
      sound.clearVoice();
      this.clearUserLines(round, round.lines.length);
      this.endRound(round);
      this.set({ mood: "idle", waitingFor: null, speakingTurn: null, listening: false, lines: [] });
      this.shownTurnId = null;
      return true;
    }
    // 开场气泡的播放任务 turnId 为空、靠 openingId 对应（重播
    // 任务带 turnId），两种都认，删掉的那轮不再出声、不再呈现。
    const matches = (job: PlayJob) =>
      job.turnId === turnId || (openingId !== null && job.openingId === openingId);
    const playingMatches = this.playingJob ? matches(this.playingJob) : false;
    const queuedMatches = this.playQueue.some(matches);
    for (const job of this.playQueue) if (matches(job)) job.cancelled = true;
    this.playQueue = this.playQueue.filter((job) => !matches(job));
    if (playingMatches && this.playingJob) this.playingJob.cancelled = true;
    // 这次进入的开场被删：后面的补条不再呈现，被打断时记下的
    // 呈现文字也不再带进回复提示，免得删掉的话又被引用回来。
    const currentOpening = openingId !== null && this.openingId === openingId;
    if (openingId !== null && this.pendingOpeningInterrupt?.openingId === openingId)
      this.pendingOpeningInterrupt = null;
    if (currentOpening) {
      this.openingPlaybackStopped = true;
      this.openingText = "";
      this.openingPresentedText = "";
      this.openingId = null;
    }
    // 删的是排队等留话渐隐的开场：排队作废，留话呈现原样不
    // 动；生成完了就把生成标志一并放下，还在生成的轮询会认
    // 记录没了收尾。
    const queuedDeleted =
      openingId !== null &&
      this.queuedOpening?.openingId === openingId &&
      !this.queuedOpening.released;
    if (queuedDeleted) {
      if (this.queuedOpening?.generationDone) this.openingGenerating = false;
      this.queuedOpening = null;
      this.letterFadeDone = false;
    }
    // 舞台上呈现的正是被删的这轮才清气泡：重进时全文呈现的
    // 开场（shownTurnId）、重播中（speakingTurn）、刚开场正在
    // 播或播完停留在舞台上的最新开场。删旧开场时舞台原样。
    const stageShowsDeleted =
      !queuedDeleted &&
      (this.shownTurnId === turnId ||
        this.state.speakingTurn === turnId ||
        playingMatches ||
        queuedMatches ||
        (currentOpening && wasLast));
    if (stageShowsDeleted) {
      sound.clearVoice();
      this.shownTurnId = null;
      if (this.round) {
        // 用户已经开口、这一轮在走：只清掉被删的气泡，等待态
        // 按进行中的对话算，不把舞台打回安静。
        this.set({ lines: [], speakingTurn: null, waitingFor: this.nextWaitingFor() });
      } else {
        this.set({ mood: "idle", waitingFor: null, speakingTurn: null, lines: [] });
      }
    }
    return true;
  }

  // ----- 播放队列 -----

  private enqueueJob(job: Omit<PlayJob, "id" | "cancelled">) {
    this.playQueue.push({ ...job, id: this.nextJobId++, cancelled: false });
    void this.runPlayback();
  }

  /** 开场占着舞台生成/播放中；排队等留话渐隐的开场不占舞台，
   *  留话呈现的回落与渐隐照常走，等待态也不显示开场。 */
  private openingOnStage(): boolean {
    return (
      this.openingGenerating && !(this.queuedOpening && !this.queuedOpening.released)
    );
  }

  /** 等待态该显示什么：响应在生成、开场在生成、还是队列里
   *  下一条气泡的种类。 */
  private nextWaitingFor(): WaitingFor {
    if (this.round?.generating) return "reply";
    if (this.openingOnStage()) return "opening";
    // 决策门补条排队/播放不算等待：它自然追加，不显示思考。
    const next = this.playQueue.find((job) => !job.gateSupplement) ??
      (this.playingJob?.gateSupplement ? undefined : this.playingJob);
    if (next) return next.kind === "reply" ? "reply" : next.kind;
    return null;
  }

  /** 一条气泡播完：这次响应的气泡都播完且生成完了，就是响应
   *  播完，按短应答/正式回复往下走（合并、停下来了）。 */
  private countJobDone(job: PlayJob) {
    const attempt = job.attempt;
    if (!attempt) return;
    attempt.jobsDone += 1;
    if (
      attempt.generationDone &&
      !attempt.playbackDone &&
      attempt.jobsTotal > 0 &&
      attempt.jobsDone >= attempt.jobsTotal
    ) {
      attempt.playbackDone = true;
      this.persistRound();
      this.transitionAfterPlayback(attempt);
    }
  }

  /** 播放循环：气泡一条一条读，读完一条接着下一条（回复、
   *  开场、重播同队）。队列空了就收尾或转等待生成。 */
  private async runPlayback() {
    if (this.playbackRunning) return;
    this.playbackRunning = true;
    const epoch = this.epoch;
    try {
      while (this.playQueue.length) {
        const job = this.playQueue.shift();
        if (!job) break;
        this.playingJob = job;
        // 气泡间隔的等待也能被打断取消，不拖住下一条。
        if (job.gapBefore && !job.cancelled)
          await this.sleepWhileLive(BUBBLE_GAP, () => epoch === this.epoch && !job.cancelled);
        if (epoch !== this.epoch) return;
        if (!job.cancelled) await this.playBubble(job, epoch);
        if (epoch !== this.epoch) return;
        this.playingJob = null;
        this.countJobDone(job);
        if (!this.playQueue.length) {
          // 她说完了这一条：有积压还没派的接上派（响应播完的
          // 合并/停下来了已在 countJobDone 里处理，这里兜底）。
          this.maybeDispatchRound();
          const round = this.round;
          if (round?.generating || this.openingGenerating) {
            // 下一条还在生成（补条/合并重发/开场）：上一条留在
            // 气泡里句末小点，她想一下接着说；积压的行在下部叠着。
            this.set({
              mood: "waiting",
              waitingFor: this.nextWaitingFor(),
              emotion: "thinking",
              speakingTurn: null,
            });
          } else if (round?.pendingStopped) {
            // 短应答播完、用户正在打字：她在听，气泡留着不渐隐。
            this.set({ mood: "idle", waitingFor: null, speakingTurn: null, listening: true });
          } else if (round?.blocked) {
            // 生成失败暂停派发时不装等待，停在提示上。
            this.set({ mood: "idle", waitingFor: null, speakingTurn: null });
            this.scheduleRest();
          } else {
            this.maybeFinish();
          }
        }
      }
    } finally {
      if (epoch === this.epoch) {
        this.playbackRunning = false;
        this.playingJob = null;
      }
    }
  }

  /** 全都忙完了：气泡里是最后一号气泡全文，表情停留片刻再
   *  回落平静。还有排队/生成/播放就什么都不做。 */
  private maybeFinish() {
    if (this.playingJob || this.playQueue.length) return;
    if (this.round?.generating || this.openingGenerating) return;
    if (this.round && !this.round.blocked) return;
    // 她说完了：沉默从这里起算（在场档认它）。
    this.silenceSince = Date.now();
    if (this.state.mood === "idle" && this.state.waitingFor === null) {
      this.scheduleRest();
      return;
    }
    this.set({ mood: "idle", waitingFor: null, speakingTurn: null });
    this.scheduleRest();
  }

  /**
   * 播一条气泡：句子逐句追加、整条都留在气泡里，表情随当前句
   * 切换；新一条气泡从空泡开始（上一条留在历史里）。播完不停
   * 表情——收尾（回落平静）由 maybeFinish 在全忙完后做。
   */
  private async playBubble(job: PlayJob, epoch: number) {
    const live = () => epoch === this.epoch && !job.cancelled;
    // 整条气泡的句子同时入队、各自并行合成，拿回每句的开始
    // 与播完信号。逐句放行：呈现到这一句才放行它出声（语音
    // 不抢在上一句字幕的最短停留前面），字幕等这一句真正
    // 开始出声才出现（不等预加载好就先亮字），然后停在当前
    // 句等它播完，与最短阅读时长取长，播完才进下一句，音画
    // 对齐。没点按解锁时语音排队、字幕停在上一句（第一句还
    // 没出现时是等待小点），第一次点按后开播、字幕同一刻
    // 出现。声音关闭时信号为空，不等待，照常按阅读节奏走；
    // 中途静音/打断/合成失败信号立刻放行，字幕照常出现；
    // 合成迟迟不来也有超时兜底，先出字幕。整条播完后 sound
    // 按 voiceKey 记进播过名单。
    const voice = sound.enqueue(job.segments.map((segment) => segment.text), job.voiceKey, {
      paced: true,
      trace: job.trace,
    });
    const shown: string[] = [];
    for (const [i, segment] of job.segments.entries()) {
      if (!live()) return;
      voice.release(i);
      const started = voice.started[i];
      if (started) await this.waitVoiceStart(started, live);
      if (!live()) return;
      shown.push(segment.text);
      // 字幕出现才算呈现过：被打断时只有呈现过的部分算说出
      // 口，没轮到的句子是他没听见的尾巴。
      if (job.attempt) job.attempt.presentedText += segment.text;
      if (job.kind === "opening" && job.openingId === this.openingId)
        this.openingPresentedText += segment.text;
      const shownAt = Date.now();
      this.shownTurnId = job.turnId;
      this.set({
        mood: "speaking",
        waitingFor: this.nextWaitingFor(),
        emotion: segment.emotion,
        lines: [...shown],
        speakingTurn: job.turnId,
        notice: null,
      });
      // 响应开始播放的这一刻：生成期间堆积的新段与原请求合并
      // 重发，下一次生成与这次朗读重叠。
      if (i === 0 && job.attempt) this.onAttemptPlaybackStarted(job.attempt);
      // 先等语音播完（事件驱动），再补足字幕最短停留的剩余
      // 时间：语音本身比阅读时长还长时，播完立刻进下一句、
      // 放行下一句出声，不再被一个从头计的 sleep 定时器拖住
      // （页面切后台时定时器会被系统推迟，实测句间因此多等
      // 数秒，语音明明早合成好了却不出声）。
      const waitVoice = voice.done[i];
      if (waitVoice) await waitVoice;
      const remaining = shownAt + readingTime(segment.text) - Date.now();
      // 字幕最短停留的等待能被打断取消：声音停了，下一条气泡
      // 不被旧等待拖住。
      if (remaining > 0) await this.sleepWhileLive(remaining, live);
      if (!live()) return;
    }
  }

  /** 睡到时长走完或这条气泡被取消为止：打断/停止后立刻醒，
   *  不让字幕停留、气泡间隔的旧等待拖住下一条。 */
  private async sleepWhileLive(ms: number, live: () => boolean) {
    const deadline = Date.now() + ms;
    while (live()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await sleep(Math.min(50, remaining));
    }
  }

  /**
   * 等一句语音真正开始出声（或失败/静音/打断放行）：字幕在
   * 这一刻才出现。还没点按解锁时语音在排队，不计超时——等
   * 第一次点按开播，字幕与声音同一刻开始，不先把字亮出来
   * 等声音；已解锁却迟迟不出声（合成卡住）才超时先出字幕，
   * 不让合成卡住整条回复，声音到了后续句子重新对齐。
   */
  private async waitVoiceStart(started: Promise<boolean>, live: () => boolean) {
    let settled = false;
    void started.then(() => {
      settled = true;
    });
    const deadline = Date.now() + VOICE_START_TIMEOUT;
    while (!settled && live()) {
      if (Date.now() >= deadline && !sound.awaitingUnlock) return;
      await sleep(50);
    }
  }

  /** 回落：说完停留约 2.5 秒，然后表情平滑渐变回平静（和
   *  逐句切换同一套，只渐变不眨眼，800ms）；气泡全亮停满
   *  5 秒再用 2 秒渐隐，由 Stage 自己计时，不跟表情同刻。
   *  末句本就是平静也走同一套停留与回落，
   *  气泡渐隐的时刻不因末句表情而变。留话呈现同此：表情先
   *  停在留话那一刻，停留后回落，气泡停留略长（Stage 用重
   *  读档）再渐隐。还有没被接住的话、正在生成或朗读时不回
   *  落；生成失败留着的话不挡表情回落。 */
  private scheduleRest() {
    if (this.state.mood !== "idle" || this.state.resting || this.state.rested) return;
    if (this.playingJob || this.playQueue.length || this.round?.generating || this.openingOnStage()) return;
    if (this.round && !this.round.blocked) return;
    clearTimeout(this.restTimer);
    this.restTimer = setTimeout(() => {
      if (this.state.mood !== "idle" || this.state.resting || this.state.rested) return;
      if (this.playingJob || this.playQueue.length || this.round?.generating || this.openingOnStage()) return;
      if (this.round && !this.round.blocked) return;
      // 语音还在播（或排队等解锁）就不回落，她还在说话；
      // 播完时 sound 的通知会重新起算这个计时。
      if (sound.voiceActive) return;
      this.set({ emotion: "neutral", resting: true });
      this.restTimer = setTimeout(
        () => this.set({ resting: false, rested: true }),
        EXPRESSION_FADE,
      );
    }, REST_AFTER);
  }
}

export const talk = new TalkStore();

export function useTalk(): TalkState {
  return useSyncExternalStore(talk.subscribe, talk.get, talk.get);
}
