// 对话核心，皮肤层看到的样子：一个 store，负责发送用户的话、等角色的
// 回复，再把回复逐句呈现，表情跟着每一句的心情切换。纯文字，没有语音。
// 名字、代词相关文案与本地存储键取自角色包（client/src/pack.ts）。
// 逐句呈现与回落平静的节奏与 worldsim-web 聊聊同构，时序常量从
// 共用移植的 chat/timing 引（边界见 client/src/chat/SYNC.md）。
//
// 皮肤层用 useTalk() 读状态，用 talk 的方法操作。
import { useSyncExternalStore } from "react";
import { api } from "../api";
import { EXPRESSION_FADE, REPLAY_MIN_GAP, REST_AFTER, readingTime } from "../chat/timing";
import { EMOTIONS, type Bubble, type Emotion, type Segment } from "../../../server/src/talk";
import { pack } from "../pack";

export { EMOTIONS };
export type { Bubble, Emotion, Segment };

export type Turn = {
  id: number;
  /** turn 是用户说的一轮，opening 是角色先开口的开场（userText 为空）。 */
  kind: string;
  openingId: number | null;
  userText: string;
  createdAt: string;
  dispatched: boolean;
  segments: Segment[] | null;
  /** 多条气泡（seq/moreComing）；旧记录为 null，按单条处理。 */
  bubbles: Bubble[] | null;
  moreComing: boolean;
  repliedAt: string | null;
  error: string | null;
};

/** 一轮的气泡列表：新记录用 bubbles，旧记录把 segments 当单条。 */
export function bubblesOf(turn: Pick<Turn, "bubbles" | "segments">): Bubble[] {
  if (turn.bubbles?.length) return [...turn.bubbles].sort((a, b) => a.seq - b.seq);
  return turn.segments?.length ? [{ seq: 1, moreComing: false, segments: turn.segments }] : [];
}

export type Mood = "idle" | "waiting" | "speaking";

/** 在等什么：角色先开口的开场，还是角色对一句话的回复。等开场时用户可以先说话。 */
export type WaitingFor = "opening" | "reply" | null;

export type TalkState = {
  loaded: boolean;
  turns: Turn[];
  mood: Mood;
  waitingFor: WaitingFor;
  emotion: Emotion;
  /** 表情正在回落到平静（停留后平滑渐变，和逐句切换同一节奏）。 */
  resting: boolean;
  /** 这一轮已经呈现的句子，逐句追加、整段都留在气泡里；
   *  播完就是全文，表情在最后一句停留片刻再回落到平静。 */
  lines: string[];
  /** 正在呈现回复的那一轮。 */
  speakingTurn: number | null;
  /** 出了什么问题，写给用户看。 */
  notice: string | null;
  /** 档案里的名字（设置里改档案后跟着变）。 */
  characterName: string;
  /** 档案里的开场白，只在开场生成失败、又从没说过话时兜底。 */
  greeting: string;
};

const POLL_REPLY = 1_000;
const REPLY_TIMEOUT = 120_000;
const MORE_TIMEOUT = 90_000; // 第一条到了之后，补条最久再等这么久；超时就停在已播的气泡，不报错
const BUBBLE_GAP = 700; // 两条气泡之间的停顿，像她想起来接着说
const RESUME_WITHIN = 3 * 60_000; // 打开页面时还没到的回复，若在这么久内发出就继续等
const REOPEN_AFTER = 30 * 60_000; // 页面被宿主保活时，离开超过这么久回来，重新问服务端要不要新开场
const LAST_SEEN_KEY = pack.storageKeys.lastSeen; // 上次还在这个空间里的时间，估离开了多久
const LAST_UNLOAD_KEY = pack.storageKeys.lastUnload; // 上次页面卸载的时刻（下拉刷新/重挂载几秒内会再进来）

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 这次进入是不是用户主动刷新（下拉刷新 / 重新加载页面），而不是
 * 普通进入。主动刷新时逐句重播角色最后一轮完整内容，不受极短间隔
 * 不重播的规则限制；普通进入仍按离开时长判定。
 *
 * 两种信号任一命中即算刷新：
 * 1) Navigation Timing 的类型是 reload（浏览器下拉刷新、手动刷新）；
 * 2) 上次页面卸载就在 20 秒内——宿主下拉刷新若是重挂载页面，
 *    导航类型只是 navigate，且 visibilityState 在部分 webview 里
 *    不可靠，只能靠「刚卸载又立刻进来」判断。代价是普通离开后
 *    20 秒内回来也会完整重播；20 秒外仍按极短间隔规则不重播。
 */
function isRefreshEntry(): boolean {
  let justUnloaded = false;
  try {
    const raw = localStorage.getItem(LAST_UNLOAD_KEY);
    localStorage.removeItem(LAST_UNLOAD_KEY); // 标记只用这一次
    const at = raw ? Number(raw) : NaN;
    justUnloaded = Number.isFinite(at) && Date.now() - at < 20_000;
  } catch {
    // 存不了就只看导航类型。
  }
  if (justUnloaded) return true;
  try {
    const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
    return nav?.type === "reload" || performance.navigation?.type === 1;
  } catch {
    return false;
  }
}

class TalkStore {
  private state: TalkState = {
    loaded: false,
    turns: [],
    mood: "idle",
    waitingFor: null,
    emotion: "neutral",
    resting: false,
    lines: [],
    speakingTurn: null,
    notice: null,
    characterName: pack.identity.name,
    greeting: pack.copy.fallbackGreeting,
  };
  private listeners = new Set<() => void>();
  private opened = false;
  /** 数角色被要求做的事；只有最新的一次继续。 */
  private run = 0;
  private restTimer: ReturnType<typeof setTimeout> | undefined;
  /** 进入时读到的上次在场时间；这次进入的判断用它，之后持续刷新。 */
  private lastSeenAt: number | null = null;
  private seenTimer: ReturnType<typeof setInterval> | undefined;
  /** 页面切到后台的时刻；回到前台时据此判断离开了多久。 */
  private hiddenAt: number | null = null;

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

  /** 结束正在进行的事，开始新的一次。返回它是否仍是最新的一次。
   *  新消息、新一轮播放都从这里开始，顺带取消表情回落的计时，
   *  表情直接跟随新的一轮。 */
  private begin(): () => boolean {
    const run = ++this.run;
    clearTimeout(this.restTimer);
    if (this.state.resting) this.set({ resting: false });
    return () => run === this.run;
  }

  private fail(notice: string) {
    this.set({ mood: "idle", waitingFor: null, emotion: "troubled", notice });
    this.scheduleRest();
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

  /** 记下「现在还在」：离开时（切后台、关页面）和在场期间定期刷新，
   *  下次进入就能估离开了多久。存不下也不影响聊天。 */
  private stampSeen() {
    try {
      localStorage.setItem(LAST_SEEN_KEY, String(Date.now()));
    } catch {
      // 存不了就下次按最后一轮活动时间估。
    }
  }

  private watchSeen() {
    try {
      const raw = localStorage.getItem(LAST_SEEN_KEY);
      const at = raw ? Number(raw) : NaN;
      this.lastSeenAt = Number.isFinite(at) && at <= Date.now() ? at : null;
    } catch {
      this.lastSeenAt = null;
    }
    this.stampSeen();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        this.hiddenAt = Date.now();
        this.stampSeen();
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
      this.stampSeen();
    });
    window.addEventListener("pagehide", () => {
      this.stampSeen();
      // 记下卸载时刻：下拉刷新/重挂载会在几秒内重新进入，
      // isRefreshEntry 据此完整重播最后一轮。
      try {
        localStorage.setItem(LAST_UNLOAD_KEY, String(Date.now()));
      } catch {
        // 同上，存不了就只靠导航类型判断。
      }
    });
    clearInterval(this.seenTimer);
    this.seenTimer = setInterval(() => {
      if (document.visibilityState === "visible") this.stampSeen();
    }, 15_000);
  }

  /**
   * 回到前台：宿主可能一直保活着这个页面，回来时并不会重新
   * 加载、也就不会走 load()。离开超过 30 分钟且角色正闲着，就
   * 和重新进入一样问服务端要不要角色重新开口（生成与否仍由
   * 服务端按间隔判定）；短暂切走切回什么都不做。
   */
  private backInView() {
    const hiddenAt = this.hiddenAt;
    this.hiddenAt = null;
    this.stampSeen();
    if (!hiddenAt || Date.now() - hiddenAt < REOPEN_AFTER) return;
    if (!this.state.loaded || this.state.mood !== "idle" || this.state.waitingFor) return;
    void this.opening();
  }

  // ----- 打开页面 -----

  /** 皮肤挂载时调用一次。 */
  async load() {
    if (this.opened) return;
    this.opened = true;
    this.watchSeen();
    try {
      const state = await api.getState({});
      this.set({
        loaded: true,
        turns: state.turns as Turn[],
        characterName: state.character.name,
        greeting: state.character.greeting,
      });
    } catch {
      this.fail("之前的对话没能读出来，刷新一下试试。");
      return;
    }
    const last = this.state.turns.at(-1);
    const due = last && last.kind !== "opening" && last.dispatched && (!last.segments || last.moreComing);
    if (due && this.state.mood === "idle" && Date.now() - Date.parse(last.createdAt) < RESUME_WITHIN) {
      // 上次的话角色还没回完，先接上那一句，不另开场。
      const live = this.begin();
      this.set({ mood: "waiting", waitingFor: "reply", emotion: "thinking" });
      await this.waitForReply(last.id, live);
      return;
    }
    // 是否需要角色先开口由服务端按间隔判定：距上次互动（开场或
    // 聊天）不到 30 分钟就不生成，直接回到上次对话状态；超过
    // 就现生成新开场。用户主动下拉/刷新进入时，不生成新开场
    // 就完整重播最后一轮。
    await this.opening(isRefreshEntry());
  }

  /**
   * 进入时问服务端要不要角色先开口：需要（首次、久别、时段明显变化）
   * 就现生成并逐句呈现；不需要（刚聊过不久）就把角色最后一轮
   * 逐句重播一遍（极短间隔除外；用户主动下拉/刷新
   * 进入时 forceReplay 为真，极短间隔也完整重播），不再生成。
   */
  private async opening(forceReplay = false) {
    const live = this.begin();
    try {
      const { opening } = await api.startOpening(this.localTime());
      if (!live()) return;
      if (!opening) {
        await this.restoreLastTurn(forceReplay);
        return;
      }
      if (!opening.dispatched && !opening.segments) {
        this.openingFallback();
        return;
      }
      this.set({ mood: "waiting", waitingFor: "opening", emotion: "neutral", lines: [], notice: null });
      // 开场也走多条气泡：逐条轮询到、逐条播放，补条接着播；
      // 等待态保持到末条（moreComing 为 false）或超时。
      let current = opening;
      const played = new Set<number>();
      let deadline = Date.now() + REPLY_TIMEOUT;
      while (Date.now() < deadline) {
        const bubbles = bubblesOf(current as Pick<Turn, "bubbles" | "segments">);
        for (const bubble of bubbles) {
          if (played.has(bubble.seq)) continue;
          played.add(bubble.seq);
          await this.playBubble(bubble.segments, null, live);
          if (!live()) return;
          deadline = Date.now() + MORE_TIMEOUT;
        }
        if (bubbles.length && !current.moreComing) {
          this.finishSpeaking();
          await this.refreshTurns();
          return;
        }
        if (played.size && current.moreComing) {
          this.set({ mood: "waiting", waitingFor: "opening", emotion: "thinking" });
        }
        if (current.error && !bubbles.length) break;
        await sleep(POLL_REPLY);
        const result = await api.getOpening({ openingId: opening.id }).catch(() => null);
        if (!live()) return;
        if (result?.opening) current = result.opening;
      }
      if (!live()) return;
      if (played.size) {
        this.finishSpeaking();
        await this.refreshTurns();
      } else {
        this.openingFallback();
      }
    } catch {
      if (live()) this.openingFallback();
    }
  }

  /**
   * 不生成新开场时回到上次对话：把角色最后一轮（开场白或上次回复）
   * 逐句累积重播一遍，表情随句切换，播完整段留在气泡里。
   * 离开不足约 3 分钟的极短间隔再进则不重播，整段全文直接呈现，
   * 免得进进出出角色反复演；但用户主动下拉/刷新（forceReplay）是
   * 明说要再看一遍，极短间隔也逐句重播完整一轮。离开时长按上次
   * 在场时间估；没有记录（第一次来、存不下）时退回最后一轮活动时间。
   */
  private async restoreLastTurn(forceReplay = false) {
    const turn = [...this.state.turns].reverse().find((t) => t.segments && t.segments.length > 0);
    if (!turn?.segments) {
      this.set({ mood: "idle", waitingFor: null, emotion: "neutral", lines: [], notice: null });
      return;
    }
    const lastActivity = Math.max(
      ...this.state.turns.flatMap((t) => [Date.parse(t.createdAt), t.repliedAt ? Date.parse(t.repliedAt) : 0]),
    );
    const awaySince = this.lastSeenAt ?? lastActivity;
    if (!forceReplay && Date.now() - awaySince < REPLAY_MIN_GAP) {
      this.showLastBubble(turn);
      return;
    }
    await this.say(turn);
  }

  /** 不播放：最后一号气泡全文直接留在气泡里，表情先停在最后一句，
   *  片刻后同样回落到平静，不一直卡在那张脸上。 */
  private showLastBubble(turn: Turn) {
    const bubble = bubblesOf(turn).at(-1);
    const last = bubble?.segments.at(-1);
    if (!bubble || !last) return;
    this.set({
      mood: "idle",
      waitingFor: null,
      speakingTurn: null,
      emotion: last.emotion,
      lines: bubble.segments.map((seg) => seg.text),
      notice: null,
    });
    this.scheduleRest();
  }

  /** 开场记入历史后把最新记录拉回来，历史面板立刻能看到、能重播。 */
  private async refreshTurns() {
    const state = await api.getState({}).catch(() => null);
    if (state)
      this.set({ turns: state.turns as Turn[], characterName: state.character.name, greeting: state.character.greeting });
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

  // ----- 说话 -----

  async send(text: string) {
    const userText = text.trim();
    if (!userText || this.state.waitingFor === "reply") return;
    const live = this.begin();
    this.set({ mood: "waiting", waitingFor: "reply", emotion: "thinking", lines: [], speakingTurn: null, notice: null });
    try {
      const turn = (await api.talk({ text: userText, ...this.localTime() })).turn as Turn;
      if (!live()) return;
      this.putTurn(turn);
      if (turn.dispatched) await this.waitForReply(turn.id, live);
      else this.fail(turn.error ?? "这句话没能递出去，再发一次试试。");
    } catch {
      if (live()) this.fail("没发出去，检查一下网络再试。");
    }
  }

  private async waitForReply(turnId: number, live: () => boolean) {
    // 多条气泡：逐条轮询到、逐条播放，补条接着播；等待态保持到
    // 末条（moreComing 为 false）或超时。第一条迟迟不来才算失败；
    // 补条超时就停在已播的气泡上，不报错、不清掉她说过的话。
    const played = new Set<number>();
    let deadline = Date.now() + REPLY_TIMEOUT;
    while (Date.now() < deadline) {
      const reply = await api.getTurn({ turnId }).catch(() => null); // 漏掉一次轮询就再问
      if (!live()) return;
      const turn = reply?.turn as Turn | null | undefined;
      if (turn) {
        this.putTurn(turn);
        const bubbles = bubblesOf(turn);
        for (const bubble of bubbles) {
          if (played.has(bubble.seq)) continue;
          played.add(bubble.seq);
          await this.playBubble(bubble.segments, turnId, live);
          if (!live()) return;
          deadline = Date.now() + MORE_TIMEOUT;
        }
        if (bubbles.length && !turn.moreComing) {
          this.finishSpeaking();
          return;
        }
        if (played.size && turn.moreComing) {
          // 补条在途：上一条留在气泡里，表情转思考，等待态保持。
          this.set({ mood: "waiting", waitingFor: "reply", emotion: "thinking" });
        }
      }
      await sleep(POLL_REPLY);
      if (!live()) return;
    }
    if (!live()) return;
    if (played.size) this.finishSpeaking();
    else this.fail(pack.copy.replyTimeout);
  }

  /** 把一轮旧回复再逐句呈现一遍。 */
  replay(turnId: number) {
    const turn = this.state.turns.find((t) => t.id === turnId);
    if (!turn?.segments || this.state.waitingFor === "reply") return;
    void this.say(turn);
  }

  /** 停下正在呈现的回复。 */
  stop() {
    if (this.state.mood !== "speaking") return;
    this.begin();
    this.rest();
  }

  /** 档案保存/恢复后，页面上的名字和兜底开场白立刻跟着变。 */
  setCharacter(name: string, greeting: string) {
    this.set({ characterName: name, greeting });
  }

  async clearHistory() {
    this.begin();
    this.rest();
    this.set({ lines: [], emotion: "neutral", notice: null });
    await api.clearHistory({});
    this.set({ turns: [] });
    void this.opening();
  }

  // ----- 逐句呈现回复 -----

  /** 重播/恢复一轮：气泡逐条播，每条逐句累积，条间停顿一下。 */
  private async say(turn: Turn) {
    const live = this.begin();
    const bubbles = bubblesOf(turn);
    for (const [i, bubble] of bubbles.entries()) {
      if (i > 0) await sleep(BUBBLE_GAP);
      if (!live()) return;
      await this.playBubble(bubble.segments, turn.id, live);
      if (!live()) return;
    }
    if (live()) this.finishSpeaking();
  }

  /**
   * 播一条气泡：句子逐句追加、整条都留在气泡里，表情随当前句
   * 切换；新一条气泡从空泡开始（上一条留在历史里）。播完不停
   * 表情——收尾（回落平静）由 finishSpeaking 在末条后做。
   */
  private async playBubble(segments: Segment[], turnId: number | null, live: () => boolean) {
    const shown: string[] = [];
    for (const segment of segments) {
      if (!live()) return;
      shown.push(segment.text);
      this.set({
        mood: "speaking",
        waitingFor: null,
        emotion: segment.emotion,
        lines: [...shown],
        speakingTurn: turnId,
        notice: null,
      });
      await sleep(readingTime(segment.text));
      if (!live()) return;
    }
  }

  /** 末条播完：气泡里是最后一号气泡全文，表情停留片刻再回落平静。 */
  private finishSpeaking() {
    this.set({ mood: "idle", waitingFor: null, speakingTurn: null });
    this.scheduleRest();
  }

  private rest() {
    this.set({ mood: "idle", waitingFor: null, speakingTurn: null });
    this.scheduleRest();
  }

  /** 表情回落：当前表情停留约 2.5 秒，然后平滑渐变回平静
   *  （和逐句切换同一套，只渐变不眨眼）。期间用户发新
   *  消息或新一轮播放开始，begin() 会取消计时。已是平静则
   *  什么都不做。 */
  private scheduleRest() {
    clearTimeout(this.restTimer);
    if (this.state.emotion === "neutral") return;
    this.restTimer = setTimeout(() => {
      if (this.state.emotion === "neutral" || this.state.mood !== "idle") return;
      this.set({ emotion: "neutral", resting: true });
      this.restTimer = setTimeout(() => this.set({ resting: false }), EXPRESSION_FADE + 100);
    }, REST_AFTER);
  }
}

export const talk = new TalkStore();

export function useTalk(): TalkState {
  return useSyncExternalStore(talk.subscribe, talk.get, talk.get);
}
