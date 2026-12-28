// 声音：按钮音效（WebAudio 合成，不带音频文件）加角色逐句朗读
// （服务端合成并缓存，这里只排队播放；长句按标点分片并行合成，
// 首片回来就出声）。每条气泡全程打点记耗时（core/voiceTiming），
// 播完汇总存回服务端，设置里能看慢在哪一步。声音可开可关，选择记在
// 本地并同步服务端，下次进入默认上次的选择（见 talk 的 load 与
// toggleSound）。
//
// 浏览器不许没点按就出声：进页面时开场语音先排队，等第一次点按
// （任意位置）解锁后再补播。解锁要真解锁：点按当下让一个共用
// 播放元素播一小段静音（unlockMedia），之后每片预加载元素若被
// 浏览器拦下（NotAllowedError——实测每轮首片在闲置后异步 play()
// 常被拦，曾放回队首等下一次点按，一等近 20 秒），立刻换这个
// 已解锁的共用元素播同一片，不等点按、不等后面的片；换过去
// 先等这一片在共用元素上缓冲到可播再 play()——刚换 src 就
// play()，还没缓冲好会被 iOS 快速打回失败，首片就这么被烧掉
// 没声、后面的片才出声（2026-12-28 耗时打点实测：首片被拦后
// 约 0.37 秒失败跳过）。换共用元素仍失败的也不烧片，放回队首
// 等下一次点按真解锁后重播这一片（次数有上限，真播不了的
// 不无限等）。连共用元素也被拦（还没点按过）同样放回队首。
// 合成迟迟不回也不堵队列：等满 SYNTH_WAIT_TIMEOUT 就跳过
// 这一片往下走。
// 声音开着时气泡逐句节奏跟语音走
// （talk 的 playBubble 等每句的开始信号与播完信号）：每句单独
// 向服务端要语音、整条气泡的句子同时发出并行合成，第一句回来
// 就先播，后面的句子在播放时继续合成并预加载，不等整条合成
// 完。字幕等这一句真正开始出声（playing 事件）才出现，不等
// 「预加载好了」就先亮字；语音队列也不自己抢跑——talk 没放行
// 下一句（上一句字幕的最短停留还没走完），下一句的音频就停在
// 队里不出声。两边都卡在同一个开始时刻，音画对齐；合成失败、
// 静音、打断都会放行，文字照常按阅读节奏走。下一条气泡的句子
// 可以先 warm 预热合成，轮到它时不用再等一轮。
//
// 每条气泡带一个语音键（talk 按轮次与气泡序号给）：整条播完才记
// 进「播过」名单（本地存），没播完就离开、静音、没等到点按解锁
// 的都不算播过。重新进入时 talk 查最近一条，没播过的补播，
// 播过的不重复；历史里手动重播不受名单限制，照常出声。
//
// 录音与朗读共用系统音频通道（见 core/audioSession）：麦克风
// 打开时系统切通话模式，play() 会被打断（AbortError）或播到
// 一半被系统暂停。打断不是失败——这一片等会话稳一稳换共用
// 元素重试几次，还不行就放回队首等录音结束/下一次点按接着
// 播，绝不一片片快速失败把整条气泡烧掉（2026-12-28 实测
// 就是这么没声的：录音后每片约 0.4 秒失败一片，字幕照走）。
import { api } from "../api";
import { pack } from "../pack";
import {
  assertPlaybackAudioSession,
  onRecordingAudioSessionEnd,
} from "./audioSession";
import {
  splitSpeechChunks,
  summarizeVoiceReport,
  type ChunkMark,
  type ClipTiming,
  type VoiceReport,
  type VoiceTraceContext,
} from "./voiceTiming";

const SOUND_KEY = pack.storageKeys.sound;
const PLAYED_KEY = pack.storageKeys.voicePlayed;
const PLAYED_CAP = 100; // 播过名单只留最近这么多条，够判最近一条即可
const CLIP_CAP = 240; // 本次页面内记住的句子音频上限，超了丢最旧的（服务端还有缓存）
const SYNTH_WAIT_TIMEOUT = 20_000; // 一片合成等满这么久还没回来就跳过它，不堵住整条队列（与字幕等待超时对齐）
const PLAY_STUCK_TIMEOUT = 4_000; // 音频已预加载好、play() 后这么久还没出声也没报错，算卡住，换共用元素重试
const INTERRUPTED_RETRIES = 2; // 被系统打断（录音切会话等）时换共用元素重试的次数，间隔递增等会话稳下来
const INTERRUPTED_RETRY_DELAY = 600; // 打断重试的基准间隔，之后每次翻倍
const SHARED_CANPLAY_TIMEOUT = 4_000; // 换共用元素播一片时等它缓冲到可播的上限，到了还没可播也试着 play()，不无限等
const BLOCKED_REQUEUE_CAP = 3; // 一片被拦/打断放回队首等点按的次数上限，超过就放行字幕，不让真播不了的片堵住整条气泡
/** 解锁共用播放元素用的极短静音（44 字节 WAV），点按当下播它不出声。 */
const SILENT_CLIP = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA=";

type BlipKind = "click" | "send" | "on";

/** 一句的播放结果：自然播完 / 出错或被打断 / 被浏览器拦下已放回队首 / 合成超时跳过。 */
type PlayOutcome = "ended" | "failed" | "blocked" | "synth-timeout";

/** 一次 play() 尝试的结果；timeout 是已可播却迟迟不出声，换元素重试；
 *  interrupted 是被系统打断（录音开/关切音频会话时 play() 抛
 *  AbortError、或播到一半被系统暂停），等一等重试同一片。 */
type AttemptOutcome = "ended" | "failed" | "blocked" | "timeout" | "interrupted";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 一片的音频：合成请求（同文只发一次，warm 与入队共用）加预加载好的元素，
 *  附带合成侧打点（请求/返回/预加载时刻，见 voiceTiming）。 */
type Clip = ClipTiming & {
  url: Promise<string | null>;
  audio?: HTMLAudioElement;
};

/** 一条气泡的耗时追踪：逐片打点，播完汇总上报（见 voiceTiming）。 */
type Trace = {
  context: VoiceTraceContext;
  enqueueAt: number;
  marks: (ChunkMark & { clip: Clip })[];
  finalized: boolean;
};

type QueueItem = {
  /** 这一片属于第几句、第几片；字幕信号只认首片开始、末片播完。 */
  segIndex: number;
  isFirstChunk: boolean;
  isLastChunk: boolean;
  trace: Trace;
  mark: ChunkMark & { clip: Clip };
  /** 这一句的音频地址，合成到了才有；null 是这句没合成出来，跳过。 */
  url: Promise<string | null>;
  clip: Clip;
  generation: number;
  /** 这句所属气泡的语音键；整条播完时据此记「播过」。 */
  key?: string;
  /** 是不是这条气泡的最后一句：只有它自然播完才算整条播过。 */
  isLast?: boolean;
  /** 这一句的播完信号：播完、合成失败、静音、打断都 resolve，
   *  文字呈现等它（音画同步）；被浏览器拦下放回队首时不 resolve，
   *  等真正播完或被打断。 */
  resolveDone: () => void;
  /** 这一句的开始信号：音频真正开始出声（playing）为 true，
   *  合成失败、静音、打断为 false。字幕等它才出现这一句，
   *  预加载好了不算开始，不先把文字晾在气泡里等声音。 */
  resolveStarted: (started: boolean) => void;
  /** 放行闸门：talk 呈现到这一句才放行，语音不抢在字幕前面
   *  出声（上一句字幕的最短停留走完才轮到它）；不跟字幕走的
   *  补播入队时就放行。 */
  gate: Promise<void>;
  releaseGate: () => void;
  /** 这一片已被拦/打断放回队首几次了（上限见 BLOCKED_REQUEUE_CAP）。 */
  blockedRequeues?: number;
};

function loadPlayed(): string[] {
  try {
    const raw = localStorage.getItem(PLAYED_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [];
  } catch {
    return [];
  }
}

function storedEnabled(): boolean {
  try {
    const raw = localStorage.getItem(SOUND_KEY);
    if (raw !== null) return raw === "1";
  } catch {
    // 存不了就默认开，服务端偏好到了再对齐。
  }
  return true;
}

class SoundEngine {
  enabled = storedEnabled();
  /** 语音队列里还有没播完的（等合成、等解锁、正在播都算）。 */
  voiceActive = false;

  private listeners = new Set<() => void>();
  private unlocked = false;
  /** 共用播放元素在点按手势里真播过静音、拿到出声许可没有。
   *  预加载元素被浏览器拦下时换它播，首片不用等下一次点按。 */
  private mediaUnlocked = false;
  private player: HTMLAudioElement | null = null;
  /** 共用元素当前装的是哪一片的地址（静音解锁时清空）：
   *  等缓冲期间被点按的静音解锁换走 src，靠它发现并装回来。 */
  private sharedUrl: string | null = null;
  private audioCtx: AudioContext | null = null;
  private queue: QueueItem[] = [];
  private playing = false;
  private current: HTMLAudioElement | null = null;
  /** 正在播（或等合成）的那一句，打断时放行它的播完信号。 */
  private currentItem: QueueItem | null = null;
  /** 当前句的收尾回调：打断时由 clearVoice 叫醒，不等 ended/error。 */
  private currentDone: ((outcome: AttemptOutcome) => void) | null = null;
  /** 已整条播完的气泡语音键（本地持久，跨进入有效）。 */
  private played: string[] = loadPlayed();
  /** 本次页面内已要过的句子音频（按文本）：warm 预热、入队、
   *  重播同一句都共用同一份合成请求与预加载，不重复合成。 */
  private clips = new Map<string, Clip>();
  /** 每次打断（新一轮、静音、停止）加一，旧队列的句子不再出声。 */
  private generation = 0;
  /** 当前 pump 的号牌：打断后旧 pump 收尾时不碰 playing、不再起新 pump，
   *  免得和新一轮的播放重叠出声。 */
  private activePump = 0;

  constructor() {
    if (typeof window !== "undefined") {
      const unlock = () => this.unlock();
      window.addEventListener("pointerdown", unlock, { capture: true });
      // 有些 WebView 只认 touchend/click 是媒体手势，一并监听；
      // unlock 内部有守卫，重复触发不出声、不重播。
      window.addEventListener("touchend", unlock, { capture: true });
      window.addEventListener("click", unlock, { capture: true });
      window.addEventListener("keydown", unlock, { capture: true });
      // 录音彻底结束、会话切回播放：录音期间被打断放回队首
      // 的朗读立刻接着播。开始/结束录音都是用户点按，解锁
      // 许可本来就有，不必再等下一次点按。
      onRecordingAudioSessionEnd(() => {
        this.unlocked = true;
        void this.pump();
      });
    }
  }

  /** 还没等到第一次点按解锁：语音在排队，字幕等真正出声时
   *  不该超时先行（talk 的 waitVoiceStart 看它）。 */
  get awaitingUnlock(): boolean {
    return !this.unlocked;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private notify() {
    const active = this.playing || this.queue.length > 0;
    if (active !== this.voiceActive) this.voiceActive = active;
    for (const listener of this.listeners) listener();
  }

  /**
   * 点按手势解锁：恢复 AudioContext、真解锁共用播放元素，并把
   * 排队的语音（开场、被拦下放回队首的）立刻开播。每次手势都
   * 走一遍而不是只认第一次——队列若因任何原因停着没人 pump，
   * 任意一次点按都能把它重新推起来，不堵到下一次点按为止。
   */
  private unlock() {
    this.unlocked = true;
    // 没在录音时先把会话确认回播放模式：录音后系统可能还
    // 粘在通话模式，朗读会一直被压着（见 audioSession）。
    assertPlaybackAudioSession();
    this.ensureContext();
    this.unlockMedia();
    void this.pump();
  }

  private sharedPlayer(): HTMLAudioElement {
    if (!this.player) {
      this.player = new Audio();
      this.player.preload = "auto";
    }
    return this.player;
  }

  /**
   * 在手势当下让共用元素播一小段静音，拿到浏览器的出声许可：
   * 之后换 src 播真语音不再被拦（iOS/WebView 的媒体策略认
   * 「这个元素在手势里播过」，不认我们自己的 unlocked 标记——
   * 只恢复 AudioContext 解锁不了 HTMLAudioElement，这正是首片
   * 被拦、等点按近 20 秒的根源）。必须在手势处理里同步调用。
   */
  private unlockMedia() {
    if (this.mediaUnlocked) return;
    const player = this.sharedPlayer();
    if (this.current === player) {
      // 共用元素正播着（或等缓冲）一片真语音：不能拿静音把
      // 它的 src 换走，否则这一片被静音顶掉、字幕照走没声。
      // 这次点按本身就是手势，紧接着的重试 play() 吃得到；
      // 还被拦就放回队首，下一次点按时元素空着再真解锁。
      this.mediaUnlocked = true;
      return;
    }
    this.sharedUrl = null;
    player.src = SILENT_CLIP;
    // 手势里调用 play() 本身就是许可来源，先记下；真被拦
    // （NotAllowedError）再撤回，下次手势重试。因换 src 播真
    // 语音而中断的 AbortError 不撤回。
    this.mediaUnlocked = true;
    player
      .play()
      .then(() => {
        if (player.src.startsWith("data:audio/wav")) player.pause();
      })
      .catch((error: unknown) => {
        if (
          typeof error === "object" &&
          error !== null &&
          "name" in error &&
          error.name === "NotAllowedError"
        )
          this.mediaUnlocked = false;
      });
  }

  private ensureContext(): AudioContext | null {
    if (!this.audioCtx) {
      const Ctor = window.AudioContext ?? (window as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return null;
      this.audioCtx = new Ctor();
    }
    if (this.audioCtx.state === "suspended") void this.audioCtx.resume();
    return this.audioCtx;
  }

  /**
   * 开关声音。关：正在播的立刻停、队列清掉。开：这次点按本身就
   * 是解锁手势，顺带一声轻响确认。选择记本地，服务端由 talk 同步。
   */
  setEnabled(enabled: boolean, opts?: { silent?: boolean }) {
    const changed = enabled !== this.enabled;
    this.enabled = enabled;
    try {
      localStorage.setItem(SOUND_KEY, enabled ? "1" : "0");
    } catch {
      // 存不了就靠服务端偏好。
    }
    if (!enabled) this.clearVoice();
    if (enabled && !opts?.silent) {
      // 用户点按开关打开：这次点按就是解锁手势。silent 是进入时
      // 按服务端偏好对齐，不在手势里，不能假装已解锁（否则开场
      // 语音会先被拦一轮、字幕也不等点按了）。
      this.unlock();
      if (changed) this.blip("on");
    }
    this.notify();
  }

  /** 按钮音效：很轻的正弦短音，发送是上行两声。静音或未解锁时不出声。 */
  blip(kind: BlipKind) {
    if (!this.enabled || !this.unlocked) return;
    const ctx = this.ensureContext();
    if (!ctx) return;
    const notes: [number, number][] =
      kind === "send" ? [[740, 0], [990, 0.07]] : kind === "on" ? [[880, 0]] : [[660, 0]];
    for (const [freq, delay] of notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = ctx.currentTime + delay;
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.045, start + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.14);
      osc.connect(gain).connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.16);
    }
  }

  /** 这条气泡的语音整条播完过没有（重新进入补播与否看它）。 */
  hasPlayed(key: string): boolean {
    return this.played.includes(key);
  }

  private markPlayed(key: string) {
    if (this.played.includes(key)) return;
    this.played = [...this.played, key].slice(-PLAYED_CAP);
    try {
      localStorage.setItem(PLAYED_KEY, JSON.stringify(this.played));
    } catch {
      // 存不下就只在本次页面内有效，下次进入可能再补播一次。
    }
  }

  /**
   * 一句的音频：第一次要就单独向服务端发合成请求，回来立刻
   * 预加载；同一句再要（warm 过、重播、一条气泡里重复出现）
   * 直接共用同一份，不重复合成。合成失败不留记录，下次再要
   * 重新合成。
   */
  private clipFor(text: string): { clip: Clip; reused: boolean } {
    const known = this.clips.get(text);
    if (known) {
      // 刷新新旧顺序，淘汰时先丢久没用过的。
      this.clips.delete(text);
      this.clips.set(text, known);
      return { clip: known, reused: true };
    }
    const clip: Clip = { url: Promise.resolve(null), requestedAt: Date.now() };
    clip.url = api
      .synthesizeSpeech({ texts: [text] })
      .then((result) => {
        const found = result.clips[0];
        clip.respondedAt = Date.now();
        clip.serverSynthMs = found?.synthMs;
        clip.serverTotalMs = found?.totalMs;
        clip.cached = found?.cached;
        return found?.url ?? null;
      })
      .catch(() => {
        clip.respondedAt = Date.now();
        return null;
      })
      .then((url) => {
        if (!url) {
          if (this.clips.get(text) === clip) this.clips.delete(text);
          return null;
        }
        const audio = new Audio(url);
        audio.preload = "auto";
        clip.audio = audio;
        audio.addEventListener(
          "canplay",
          () => {
            clip.preloadReadyAt ??= Date.now();
          },
          { once: true },
        );
        audio.addEventListener(
          "error",
          () => {
            // 预加载就出错的音频不留着复用，轮到播放时重新取。
            if (clip.audio === audio) clip.audio = undefined;
          },
          { once: true },
        );
        audio.load();
        return url;
      });
    this.clips.set(text, clip);
    const reused = false;
    while (this.clips.size > CLIP_CAP) {
      const oldest = this.clips.keys().next().value;
      if (oldest === undefined || oldest === text) break;
      this.clips.delete(oldest);
    }
    return { clip, reused };
  }

  /**
   * 预热下一条气泡的句子：提前并行合成并预加载，轮到它播放
   * 时直接出声，不用在两条气泡之间再等一轮合成。只合成不
   * 入队、不出声；静音时不预热。
   */
  warm(texts: string[]) {
    if (!this.enabled) return;
    for (const text of texts)
      for (const chunk of splitSpeechChunks(text)) void this.clipFor(chunk).clip.url;
  }

  /**
   * 预热合成通道本身：请服务端静默合成一句极短的音并丢弃，
   * 不出声、不入队、不记播过。第一次真合成不用再付冷启动
   * （特权进程拉起、语音服务建连）的等待。进入空间、久别
   * 回来、刚打开声音时调用；服务端限频，短时间内重复调用
   * 直接跳过。声音关着时不预热。
   */
  warmUpChannel() {
    if (!this.enabled) return;
    void api.warmVoice({}).catch(() => {});
  }

  /**
   * 一条气泡的句子入队朗读：每句单独向服务端要语音、整条同时
   * 发出并行合成（缓存命中直接给，warm 过的共用同一份），哪句
   * 先回来哪句先预加载，按句序播放——第一句不等后面几句合成
   * 完就能出声。没解锁就排队等第一次点按补播。key 是这条气泡
   * 的语音键，整条播完后记进播过名单；入队本身不查名单——新
   * 回复、手动重播照常出声，查名单只在重新进入决定补不补播时
   * （talk 的 showLastBubble）。
   *
   * 返回每句的开始信号与播完信号（与 texts 同序）和放行函数：
   * 字幕等开始信号（真正出声）才出现这一句，播完信号到了才进
   * 下一句；paced 时每句还要等 release(i) 放行才出声，语音不
   * 抢在字幕节奏前面（talk 的 playBubble 逐句放行），不 paced
   * 的补播入队即放行。静音时返回空数组，文字不等待。
   */
  enqueue(
    texts: string[],
    key?: string,
    opts?: { paced?: boolean; trace?: VoiceTraceContext },
  ): { started: Promise<boolean>[]; done: Promise<void>[]; release: (index: number) => void } {
    if (!this.enabled || texts.length === 0)
      return { started: [], done: [], release: () => {} };
    const generation = this.generation;
    const trace: Trace = {
      context: opts?.trace ?? { label: key ?? "bubble" },
      enqueueAt: Date.now(),
      marks: [],
      finalized: false,
    };
    const startedSignals: Promise<boolean>[] = [];
    const doneSignals: Promise<void>[] = [];
    const segmentGates: (() => void)[] = [];
    const items: QueueItem[] = [];
    texts.forEach((text, i) => {
      let resolveDone: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      let resolveStarted: (started: boolean) => void = () => {};
      const started = new Promise<boolean>((resolve) => {
        resolveStarted = resolve;
      });
      let releaseGate: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      if (!opts?.paced) releaseGate();
      startedSignals.push(started);
      doneSignals.push(done);
      segmentGates.push(releaseGate);
      // 长句按标点分片并行合成（voiceTiming 的 splitSpeechChunks）：
      // 首片回来就出声、字幕随首片出现，后面的片播放时继续合成，
      // 末片播完才算这句播完。
      const chunks = splitSpeechChunks(text);
      chunks.forEach((chunk, j) => {
        const { clip, reused } = this.clipFor(chunk);
        const mark: ChunkMark & { clip: Clip } = {
          seg: i,
          chunk: j,
          chars: chunk.length,
          reused,
          reqAt: clip.requestedAt,
          clip,
        };
        trace.marks.push(mark);
        items.push({
          segIndex: i,
          isFirstChunk: j === 0,
          isLastChunk: j === chunks.length - 1,
          trace,
          mark,
          generation,
          key,
          isLast: i === texts.length - 1,
          resolveDone,
          resolveStarted,
          gate,
          releaseGate,
          clip,
          url: clip.url,
        });
      });
    });
    this.queue.push(...items);
    this.notify();
    void this.pump();
    this.watchTrace(trace);
    return {
      started: startedSignals,
      done: doneSignals,
      release: (index) => segmentGates[index]?.(),
    };
  }

  /** 兜底汇总：正常播完由 pump 收尾时汇总；卡住（合成迟迟不回、
   *  播放没了下文）也要把已有的打点报出来，慢段才看得见。等
   *  点按解锁时不算卡住，解锁后再起算。 */
  private watchTrace(trace: Trace) {
    const check = () => {
      if (trace.finalized) return;
      if (!this.unlocked) {
        setTimeout(check, 30_000);
        return;
      }
      this.finalizeTrace(trace, "timeout");
    };
    setTimeout(check, 90_000);
  }

  /** 汇总一条气泡的耗时：控制台一份，服务端存一份（设置面板
   *  看最近一轮分解）。只汇总一次，打断/超时也汇总。 */
  private finalizeTrace(trace: Trace, outcome: string) {
    if (trace.finalized) return;
    trace.finalized = true;
    const chunks: ChunkMark[] = trace.marks.map(({ clip, ...mark }) => ({
      ...mark,
      respAt: clip.respondedAt,
      serverSynthMs: clip.serverSynthMs,
      serverTotalMs: clip.serverTotalMs,
      cached: clip.cached,
      preloadAt: clip.preloadReadyAt,
    }));
    const base: Omit<VoiceReport, "summary"> = {
      at: new Date().toISOString(),
      label: trace.context.label,
      outcome,
      sendAt: trace.context.sendAt,
      replySeenAt: trace.context.replySeenAt,
      enqueueAt: trace.enqueueAt,
      firstPlayingAt: chunks.find((c) => c.playingAt !== undefined)?.playingAt,
      finishedAt: chunks.at(-1)?.endedAt,
      chunks,
    };
    const report: VoiceReport = { ...base, summary: summarizeVoiceReport(base) };
    console.info("[voice-timing]", report.label, report.summary.join("；"));
    void api.recordVoiceTiming({ report: JSON.stringify(report) }).catch(() => {});
  }

  /** 打断朗读：新一轮开始、用户发送、停止、静音时清队列停当前句。 */
  clearVoice() {
    this.generation += 1;
    this.activePump += 1;
    // 排队与正在播的句子全部放行开始与播完信号、打开闸门：
    // 等语音的文字不再停在当前句，照常往下走；停在闸门前的
    // pump 也被叫醒，按代号作废退出（静音、发送、停止都从
    // 这里过）。
    const interrupted = new Set<Trace>();
    for (const item of this.queue) {
      item.resolveStarted(false);
      item.resolveDone();
      item.releaseGate();
      interrupted.add(item.trace);
    }
    this.queue = [];
    if (this.currentItem) interrupted.add(this.currentItem.trace);
    for (const trace of interrupted) this.finalizeTrace(trace, "interrupted");
    this.currentItem?.resolveStarted(false);
    this.currentItem?.resolveDone();
    this.currentItem?.releaseGate();
    this.currentItem = null;
    if (this.current) {
      // 只暂停不摘 src：音频元素是按句共用的预加载份，摘掉
      // 下次重播同一句就没了；重播前 playUrl 会把进度归零。
      this.current.pause();
      this.current = null;
    }
    // 被打断的这句不算播完：叫醒 pump 继续下一代队列，
    // 也不记进播过名单，下次进入还会补播这一条。
    const done = this.currentDone;
    this.currentDone = null;
    done?.("failed");
    this.playing = false;
    this.notify();
  }

  private async pump() {
    if (this.playing || !this.enabled || !this.unlocked) return;
    const item = this.queue.shift();
    if (!item) {
      this.notify();
      return;
    }
    this.playing = true;
    const pumpToken = ++this.activePump;
    this.currentItem = item;
    this.notify();
    let outcome: PlayOutcome = "failed";
    try {
      // 合成请求迟迟不回不能堵住整条队列（后面的片早合成好了
      // 也轮不到）：等满上限就跳过这一片，字幕信号照常放行，
      // 后面的片接着播。正常合成 4–7 秒，20 秒是真卡住才触发。
      const url = await Promise.race([
        item.url,
        sleep(SYNTH_WAIT_TIMEOUT).then(() => "synth-timeout" as const),
      ]);
      if (url === "synth-timeout") {
        outcome = "synth-timeout";
        return;
      }
      if (!url || item.generation !== this.generation || !this.enabled) return;
      // 字幕节奏没放行就不出声：上一句字幕的最短停留走完、
      // talk 呈现到这一句，闸门才开，声音和字幕同一刻开始。
      await item.gate;
      item.mark.gateAt = Date.now();
      if (item.generation !== this.generation || !this.enabled) return;
      outcome = await this.playUrl(url, item);
      // 整条气泡的最后一句的最后一片自然播完，才算这一条的
      // 语音播过；中途打断、出错、被浏览器拦下都不算，下次
      // 进入补播。
      if (
        outcome === "ended" &&
        item.isLast &&
        item.isLastChunk &&
        item.key &&
        item.generation === this.generation
      ) {
        this.markPlayed(item.key);
      }
    } finally {
      if (this.currentItem === item) this.currentItem = null;
      // 被拦下放回队首的句子还没播，开始与播完信号继续等真正
      // 出声播完（或被打断时由 clearVoice 放行）；其余情况都
      // 放行文字——已经出过声的开始信号早已 settled，这里补的
      // false 不生效，没出声的（合成失败、出错、被打断）靠它
      // 让字幕照常出现。
      if (outcome !== "blocked") {
        item.mark.outcome = outcome;
        item.mark.endedAt ??= Date.now();
        // 字幕信号按句走：首片没出声就放行字幕，末片收尾才
        // 算这句播完进下一句。
        if (item.isFirstChunk) item.resolveStarted(false);
        if (item.isLastChunk) item.resolveDone();
        // 整条气泡最后一片收尾，汇总这一轮的耗时打点。
        if (item.isLast && item.isLastChunk) this.finalizeTrace(item.trace, outcome);
      }
      // 已被打断（号牌换了）的旧 pump 到此为止，playing 与
      // 下一句归新一轮的 pump 管。
      if (pumpToken !== this.activePump) return;
      this.playing = false;
      this.notify();
      void this.pump();
    }
  }

  /**
   * 播一片：先用预加载好的元素直接播（最快）；被浏览器拦下或
   * 已可播却迟迟不出声时，立刻换点按时真解锁过的共用元素播
   * 同一片——首片可播就出声，不等下一次点按、更不等后面的片
   * （旧行为是放回队首等点按，实测一等近 20 秒）。换过去先等
   * 共用元素把这一片缓冲到可播再 play()：刚换 src 就 play()，
   * 还没缓冲好会被 iOS 快速打回失败，首片没声、后面的片才
   * 出声（2026-12-28 打点实测就是这个形状）。被系统打断
   * （录音开/关切音频会话）时等会话稳一稳、换共用元素重试
   * 同一片，间隔递增；重试用尽还打断/被拦、或被拦后换共用
   * 元素仍失败的，放回队首等录音结束或下一次点按接着播
   * （次数有上限）——字幕停在这一句等真正出声，不一片片
   * 快速失败把整条气泡烧掉。已被打断（新一轮/静音）的不放回。
   */
  private async playUrl(url: string, item: QueueItem): Promise<PlayOutcome> {
    // 用预加载好的那份直接播；预加载出错过的重新取。
    let audio = item.clip.audio;
    if (!audio || audio.error) {
      audio = new Audio(url);
      item.clip.audio = audio;
    }
    let outcome = await this.attemptPlay(audio, item);
    let sawBlocked = outcome === "blocked";
    for (let retry = 0; retry <= INTERRUPTED_RETRIES; retry++) {
      if (outcome !== "blocked" && outcome !== "timeout" && outcome !== "interrupted") break;
      if (item.generation !== this.generation || !this.enabled) break;
      // 还没点按解锁过：换哪个元素都会被拦，直接放回队首等
      // 点按，不白等重试间隔。打断则先等会话稳一稳再重试。
      if (outcome === "blocked" && !this.mediaUnlocked) break;
      // 卡住（timeout）换一次共用元素就够，再卡是真播不了，
      // 不反复等满卡住超时堵住队列。
      if (outcome === "timeout" && retry > 0) break;
      if (outcome === "interrupted" || retry > 0) {
        await sleep(INTERRUPTED_RETRY_DELAY * 2 ** retry);
        if (item.generation !== this.generation || !this.enabled) return "failed";
      }
      const player = this.sharedPlayer();
      if (player === audio && outcome === "timeout") break;
      const ready = await this.waitSharedCanPlay(player, url, item);
      if (item.generation !== this.generation || !this.enabled) return "failed";
      audio = player;
      if (!ready) {
        // 共用元素装这一片就出错（地址取不到等）：按失败收，
        // 被拦过的走下面放回队首，不直接烧掉这一片。
        outcome = "failed";
        break;
      }
      outcome = await this.attemptPlay(player, item);
      if (outcome === "blocked") sawBlocked = true;
    }
    const requeues = item.blockedRequeues ?? 0;
    if (
      (outcome === "blocked" ||
        outcome === "interrupted" ||
        (outcome === "failed" && sawBlocked)) &&
      item.generation === this.generation &&
      this.enabled &&
      requeues < BLOCKED_REQUEUE_CAP
    ) {
      // 还没拿到出声许可、系统会话还没稳、或被拦后换共用
      // 元素仍没播起来：放回队首等录音结束/点按，解锁状态
      // 一并撤回，下次手势重新真解锁共用元素再开播这一片。
      // 这一句的开始/播完信号不放行，字幕和声音一起等，
      // 不先亮字幕把声音丢在后面。放回次数到了上限就不再
      // 等，放行字幕往下走。
      this.unlocked = false;
      this.mediaUnlocked = false;
      this.queue.unshift({
        ...item,
        url: Promise.resolve(url),
        blockedRequeues: requeues + 1,
      });
      return "blocked";
    }
    return outcome === "timeout" || outcome === "blocked" || outcome === "interrupted"
      ? "failed"
      : outcome;
  }

  /**
   * 把这一片装进共用元素并等它缓冲到可播（canplay）再返回，
   * 调用方随后才 play()。等缓冲期间先占住 current，点按的
   * 静音解锁不会把 src 换走；真被换走（sharedUrl 变了）就
   * 装回来继续等。装载出错返回 false；等满上限还没可播也
   * 返回 true 试着 play()，不无限等。已被打断（新一轮/静音）
   * 返回 false，调用方按代号收尾。
   */
  private async waitSharedCanPlay(
    player: HTMLAudioElement,
    url: string,
    item: QueueItem,
  ): Promise<boolean> {
    this.current = player;
    const deadline = Date.now() + SHARED_CANPLAY_TIMEOUT;
    for (;;) {
      if (item.generation !== this.generation || !this.enabled) {
        if (this.current === player) this.current = null;
        return false;
      }
      if (this.sharedUrl !== url) {
        this.sharedUrl = url;
        player.src = url;
        player.load();
      }
      if (player.readyState >= 3) return true;
      if (Date.now() >= deadline) return true;
      const waited = await new Promise<"ready" | "error" | "slice">((resolve) => {
        const cleanup = () => {
          clearTimeout(timer);
          player.removeEventListener("canplay", onReady);
          player.removeEventListener("error", onError);
        };
        const onReady = () => {
          cleanup();
          resolve("ready");
        };
        const onError = () => {
          cleanup();
          resolve("error");
        };
        const timer = setTimeout(
          () => {
            cleanup();
            resolve("slice");
          },
          Math.min(500, Math.max(0, deadline - Date.now())),
        );
        player.addEventListener("canplay", onReady);
        player.addEventListener("error", onError);
      });
      if (waited === "error" && this.sharedUrl === url) {
        // 装载出错不留着：清掉占用与地址，下次重试重新装载，
        // 点按解锁也不会被这个 current 挡住。
        this.sharedUrl = null;
        if (this.current === player) this.current = null;
        return false;
      }
      if (waited === "ready" && this.sharedUrl === url) return true;
      // slice 到期或 src 被换走：回循环顶重新检查/装回。
    }
  }

  /** 在一个元素上尝试播这一片；被拦、卡住都如实报给 playUrl 换元素。 */
  private attemptPlay(audio: HTMLAudioElement, item: QueueItem): Promise<AttemptOutcome> {
    return new Promise((resolve) => {
      if (audio.currentTime > 0) {
        try {
          audio.currentTime = 0;
        } catch {
          // 还没加载出时长时归零会抛，播起来自然从头走。
        }
      }
      this.current = audio;
      let settled = false;
      let stuckTimer: ReturnType<typeof setTimeout> | undefined;
      // 真正开始出声才报开始信号，字幕在这一刻出现；play()
      // 的 promise 兑现同样表示已开始，两个信号取先到的。
      const started = () => {
        clearTimeout(stuckTimer);
        item.mark.playingAt ??= Date.now();
        if (item.isFirstChunk) item.resolveStarted(true);
      };
      const onEnded = () => done("ended");
      const onError = () => done("failed");
      // 播到一半被系统暂停（录音开/关切音频会话）：不是播完
      // 也不是出错，报打断让 playUrl 等一等重试同一片。我们
      // 自己停的（打断朗读、卡住换元素）先 settled，这个
      // 监听随后响也进不来。还没出声就暂停的由 play() 的
      // AbortError 报，同样算打断。
      const onPause = () => {
        if (settled || audio.ended) return;
        item.mark.interruptedCount = (item.mark.interruptedCount ?? 0) + 1;
        done("interrupted");
      };
      const done = (outcome: AttemptOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(stuckTimer);
        if (outcome !== "blocked" && outcome !== "timeout" && outcome !== "interrupted")
          item.mark.endedAt = Date.now();
        // 元素按句共用，监听摘干净，免得下次重播同一句时
        // 旧监听先响。
        audio.removeEventListener("playing", started);
        audio.removeEventListener("ended", onEnded);
        audio.removeEventListener("error", onError);
        audio.removeEventListener("pause", onPause);
        if (this.current === audio) this.current = null;
        if (this.currentDone === done) this.currentDone = null;
        resolve(outcome);
      };
      // clearVoice 打断时叫醒这里（outcome 按 failed 收尾）。
      this.currentDone = done;
      audio.addEventListener("playing", started, { once: true });
      audio.addEventListener("ended", onEnded, { once: true });
      audio.addEventListener("error", onError, { once: true });
      audio.addEventListener("pause", onPause);
      // 音频早已预加载好、play() 后却迟迟不出声也不报错：算
      // 卡住，停掉这个元素换共用元素，不让它堵住整条队列。
      // 还在缓冲（没 canplay 过）的不设限，慢网 legit 等待。
      if (item.clip.preloadReadyAt !== undefined) {
        stuckTimer = setTimeout(() => {
          if (settled || item.mark.playingAt !== undefined) return;
          audio.pause();
          done("timeout");
        }, PLAY_STUCK_TIMEOUT);
      }
      item.mark.attemptAt ??= Date.now();
      item.mark.playAt = Date.now();
      audio
        .play()
        .then(started)
        .catch((error: unknown) => {
          const name =
            typeof error === "object" && error !== null && "name" in error
              ? error.name
              : undefined;
          if (name === "NotAllowedError") {
            // 打点记下被拦的时刻与次数，设置里的耗时分解能
            // 直接看出慢是拦下等解锁、还是队列/合成等待。
            item.mark.blockedAt ??= Date.now();
            item.mark.blockedCount = (item.mark.blockedCount ?? 0) + 1;
            done("blocked");
          } else if (name === "AbortError") {
            // play() 被系统打断（录音切音频会话、识别重启）：
            // 不是这片播不了，等会话稳一稳重试同一片。
            item.mark.interruptedCount = (item.mark.interruptedCount ?? 0) + 1;
            done("interrupted");
          } else {
            done("failed");
          }
        });
    });
  }
}

export const sound = new SoundEngine();
