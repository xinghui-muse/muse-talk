// 语音输入：浏览器自带语音识别（Web Speech API）切段转写。
// 点麦克风开始、再点结束；识别器一句话一段地给 final 结果，
// 每段立刻作为一段文字走连续对话派给她（和打字连发同一条
// 路，见 talk.send），interim 只作输入框占位预览，不发送。
// iOS Safari 的识别器说一句就停，靠 onend 自动重启续上，
// 直到用户点结束；重启时重新取识别语言（对话切到英文时
// 跟着切）。识别在浏览器厂商的云端做（苹果/谷歌），空间
// 自己没有转写通道，用的是浏览器自带的识别。
//
// active 与 recording 分开：recording 是按钮的样子（点了
// 结束立刻熄），active 是识别会话还活着（含点结束后的尾段
// 转写送达）。皮肤用 active 顶住「用户停下来了」——尾段
// 还没到就先发停下来了，会把刚说完的话拆成两轮。
//
// 录音不能把她的朗读弄没声：开始识别之前先声明音频会话
// 是 play-and-record，彻底结束（尾段送达后）切回 playback，
// 见 core/audioSession。识别一句一停的自动重启不反复切换
// 会话类型，整段录音只在开始和结束各声明一次。
import { setRecordingAudioSession } from "./audioSession";

type RecognitionResultItem = {
  isFinal: boolean;
  0: { transcript: string };
};

type RecognitionEvent = {
  resultIndex: number;
  results: ArrayLike<RecognitionResultItem>;
};

type RecognitionErrorEvent = { error: string };

type Recognition = {
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  lang: string;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: RecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
};

type RecognitionCtor = new () => Recognition;

function recognitionCtor(): RecognitionCtor | null {
  const w = window as unknown as {
    SpeechRecognition?: RecognitionCtor;
    webkitSpeechRecognition?: RecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function voiceInputSupported(): boolean {
  return recognitionCtor() !== null;
}

export type VoiceInputState = {
  /** 按钮的样子：用户点了开始还没点结束。 */
  recording: boolean;
  /** 识别会话还活着（含点结束后的尾段送达）。 */
  active: boolean;
  /** 正在识别的半句，只作占位预览。 */
  interim: string;
  /** 出了问题写给用户看；下次点开始时清掉。 */
  error: string | null;
};

const IDLE: VoiceInputState = { recording: false, active: false, interim: "", error: null };

/** 点结束后台识别器迟迟不收尾时，强制放行，不无限顶住。 */
const STOP_FLUSH_TIMEOUT = 2_500;
/** 识别器一句一停，重启前留一口气，免得 start 撞上未收尾的会话。 */
const RESTART_DELAY = 150;
/** 连不上识别服务的错误连着来几次就停下来告诉用户，不空转。 */
const NETWORK_ERROR_LIMIT = 3;

export class VoiceInput {
  private state: VoiceInputState = IDLE;
  private want = false;
  private recognition: Recognition | null = null;
  private generation = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private networkErrors = 0;
  private disposed = false;

  constructor(
    private opts: {
      /** 转好的一段文字。 */
      onSegment: (text: string) => void;
      /** 每次（重）启动识别时取语言，对话语言变了下一段就跟上。 */
      lang: () => string;
      onChange: (state: VoiceInputState) => void;
    },
  ) {}

  toggle() {
    if (this.want) this.stop();
    else this.start();
  }

  private start() {
    if (!recognitionCtor()) return;
    this.disposed = false;
    this.want = true;
    this.networkErrors = 0;
    // 先声明音频会话再开麦克风：顺序反了，系统切会话的那
    // 一下会把她的朗读压到听筒/打断（见 audioSession）。
    setRecordingAudioSession(true);
    this.set({ recording: true, active: true, interim: "", error: null });
    this.launch();
  }

  private stop() {
    this.want = false;
    this.clearRestart();
    this.set({ ...this.state, recording: false, interim: "" });
    // stop() 后尾段转写还会送达，onend 到了才放行 active；
    // 识别器不收尾就超时强制放行。
    try {
      this.recognition?.stop();
    } catch {
      /* 已经停了 */
    }
    this.clearFlush();
    this.flushTimer = setTimeout(() => this.finish(), STOP_FLUSH_TIMEOUT);
  }

  dispose() {
    this.disposed = true;
    this.want = false;
    this.clearRestart();
    this.clearFlush();
    try {
      this.recognition?.abort();
    } catch {
      /* 已经停了 */
    }
    this.recognition = null;
    // 组件卸载时识别也停了，会话切回播放，别把朗读留在
    // 通话模式里。
    setRecordingAudioSession(false);
  }

  private launch() {
    const Ctor = recognitionCtor();
    if (!Ctor || !this.want || this.disposed) return;
    const generation = ++this.generation;
    const recognition = new Ctor();
    this.recognition = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.maxAlternatives = 1;
    recognition.lang = this.opts.lang();
    recognition.onresult = (event) => {
      if (generation !== this.generation) return;
      this.networkErrors = 0;
      let interim = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result) continue;
        const text = result[0].transcript.trim();
        if (!text) continue;
        if (result.isFinal) this.opts.onSegment(text);
        else interim = interim ? `${interim} ${text}` : text;
      }
      if (this.want) this.set({ ...this.state, interim });
    };
    recognition.onerror = (event) => {
      if (generation !== this.generation) return;
      this.onError(event.error);
    };
    recognition.onend = () => {
      if (generation !== this.generation) return;
      this.recognition = null;
      if (this.want && !this.disposed) {
        // 一句说完识别器自己停了：续上，接着听下一段。
        this.set({ ...this.state, interim: "" });
        this.clearRestart();
        this.restartTimer = setTimeout(() => this.launch(), RESTART_DELAY);
      } else {
        this.finish();
      }
    };
    try {
      recognition.start();
    } catch {
      // 上一会话还没收尾就 start 会抛：等一口气再续。
      this.clearRestart();
      this.restartTimer = setTimeout(() => {
        if (this.want && !this.disposed) this.launch();
      }, RESTART_DELAY * 2);
    }
  }

  private onError(error: string) {
    // 没说话、被主动停掉：onend 会续上或收尾，不打扰用户。
    if (error === "no-speech" || error === "aborted") return;
    if (error === "network") {
      this.networkErrors += 1;
      if (this.networkErrors < NETWORK_ERROR_LIMIT) return;
      this.fail("语音识别连不上，检查一下网络再点麦克风。");
      return;
    }
    if (error === "not-allowed" || error === "service-not-allowed") {
      this.fail("麦克风没打开，在浏览器设置里允许这个页面用麦克风再试。");
      return;
    }
    if (error === "audio-capture") {
      this.fail("没找到可用的麦克风。");
      return;
    }
    if (error === "language-not-supported") {
      this.fail("这个浏览器不支持当前对话语言的语音识别。");
      return;
    }
    this.fail("语音识别出了点问题，再点一次麦克风试试。");
  }

  /** 致命错误：停下来，把原因留在输入框上方。onend 随后到，
   *  want 已关，只会走 finish 收尾，不会把 error 冲掉。 */
  private fail(message: string) {
    this.want = false;
    this.clearRestart();
    this.set({ recording: false, active: this.state.active, interim: "", error: message });
    try {
      this.recognition?.abort();
    } catch {
      /* 已经停了 */
    }
    this.clearFlush();
    this.flushTimer = setTimeout(() => this.finish(), STOP_FLUSH_TIMEOUT);
  }

  private finish() {
    this.clearFlush();
    this.clearRestart();
    this.recognition = null;
    // 识别彻底结束（尾段已送达或超时放行）：会话切回播放，
    // 录音期间被打断排队的朗读由 sound 借这个通知接着播。
    setRecordingAudioSession(false);
    if (this.state.active || this.state.recording || this.state.interim) {
      this.set({ ...this.state, recording: false, active: false, interim: "" });
    }
  }

  private set(state: VoiceInputState) {
    this.state = state;
    if (!this.disposed) this.opts.onChange(state);
  }

  private clearRestart() {
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  private clearFlush() {
    if (this.flushTimer !== null) clearTimeout(this.flushTimer);
    this.flushTimer = null;
  }
}
