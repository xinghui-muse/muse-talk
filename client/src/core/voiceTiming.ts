// 语音耗时打点：从用户发出一句话（或进入空间）到角色开始出声，
// 中间每一步都记时刻——回复生成、气泡到达页面、逐片合成请求
// 发出、每片合成返回（含服务端自报的合成耗时与是否命中缓存）、
// 音频预加载好、开始出声、播完。一条气泡播完（或被打断）就
// 汇总成一份报告：打到控制台，并存回服务端（recordVoiceTiming，
// 设置面板里能看最近一轮的分解）。慢在哪一步，看报告就知道，
// 不靠猜。
//
// 长句分片也在这里：一句超过约 36 字就按标点切成小片并行合成
// （合成时长随字数涨，48 字实测约 6.7 秒、19 字约 3.6 秒，
// 短片有约 4 秒的地板），第一片回来就先出声，后面的片在播放
// 时继续合成；字幕仍按整句出现，片与片之间在标点处自然停顿。

/** 一片音频在合成侧的时刻（sound 的 Clip 带着它）。 */
export type ClipTiming = {
  /** 合成请求发出的时刻。 */
  requestedAt: number;
  /** 合成请求返回的时刻（拿到音频地址）。 */
  respondedAt?: number;
  /** 服务端自报：真合成花了多久（命中缓存为 0）。 */
  serverSynthMs?: number;
  /** 服务端自报：整个动作在服务端花了多久。 */
  serverTotalMs?: number;
  /** 是否命中服务端缓存（没真合成）。 */
  cached?: boolean;
  /** 音频预加载到可播（canplay）的时刻。 */
  preloadReadyAt?: number;
};

/** 一片的完整打点（合成侧时刻在汇总时从 Clip 读进来）。 */
export type ChunkMark = {
  seg: number;
  chunk: number;
  chars: number;
  /** 入队时这片的合成请求已经在路上或已回来（warm 预热过）。 */
  reused: boolean;
  reqAt: number;
  respAt?: number;
  serverSynthMs?: number;
  serverTotalMs?: number;
  cached?: boolean;
  preloadAt?: number;
  /** 闸门放行、轮到这一片的时刻。 */
  gateAt?: number;
  /** 第一次调用 play() 的时刻（与返回时刻差大 = 在队列里等）。 */
  attemptAt?: number;
  /** 调用 play() 的时刻（换元素重试时是最后一次）。 */
  playAt?: number;
  /** play() 被浏览器拦下（NotAllowedError）的首次时刻与次数：
   *  拦下→出声的间隔就是等解锁/换元素花的时间。 */
  blockedAt?: number;
  blockedCount?: number;
  /** 被系统打断的次数（录音切音频会话时 play() 抛 AbortError
   *  或播到一半被系统暂停）：重试后出声的也记在这里，录音
   *  与朗读打架时耗时分解能直接看出来。 */
  interruptedCount?: number;
  /** 真正开始出声（playing）的时刻。 */
  playingAt?: number;
  endedAt?: number;
  outcome?: string;
};

/** talk 传给 sound 的一轮上下文：发出与气泡到达的时刻。 */
export type VoiceTraceContext = {
  label: string;
  /** 用户发出这句话（或进入空间问开场）的时刻。 */
  sendAt?: number;
  /** 这条气泡被页面轮询到的时刻。 */
  replySeenAt?: number;
};

export type VoiceReport = {
  at: string;
  label: string;
  outcome: string;
  sendAt?: number;
  replySeenAt?: number;
  enqueueAt: number;
  firstPlayingAt?: number;
  finishedAt?: number;
  chunks: ChunkMark[];
  summary: string[];
};

const CHUNK_TARGET = 36; // 一片的目标字数：再短也省不掉合成的固定地板
const CHUNK_MIN = 10; // 尾片太短就并回上一片，免得碎成单个词

/**
 * 把一句切成合成小片：优先在标点后断（，。！？；、,.!?;:…—），
 * 没有标点的长串在空格处断，再不行硬切。短句原样一片。
 */
export function splitSpeechChunks(text: string): string[] {
  const trimmed = text.trim();
  if (trimmed.length <= CHUNK_TARGET) return [trimmed];
  const pieces: string[] = [];
  let rest = trimmed;
  while (rest.length > CHUNK_TARGET) {
    // 切口不能太靠后：剩下的尾巴至少 CHUNK_MIN 字，免得句末
    // 标点把整句当成一片、根本没切开。
    const maxCut = Math.min(rest.length - CHUNK_MIN, CHUNK_TARGET + 8);
    let cut = -1;
    for (let i = maxCut - 1; i >= CHUNK_MIN; i--) {
      if ("，。！？；、,.!?;:…".includes(rest[i] ?? "")) {
        cut = i + 1;
        break;
      }
    }
    if (cut < 0) {
      const space = rest.slice(0, maxCut).lastIndexOf(" ");
      cut = space >= CHUNK_MIN ? space + 1 : CHUNK_TARGET;
    }
    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) {
    const last = pieces.at(-1);
    if (last !== undefined && rest.length < CHUNK_MIN) pieces[pieces.length - 1] = last + rest;
    else pieces.push(rest);
  }
  return pieces.filter(Boolean);
}

function secs(ms: number | undefined): string {
  return ms === undefined || !Number.isFinite(ms) ? "—" : `${(ms / 1000).toFixed(1)} 秒`;
}

function diff(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined || b === undefined ? undefined : a - b;
}

/** 把一份报告汇总成人话分解：每一段花了多久，慢段一眼可见。 */
export function summarizeVoiceReport(report: Omit<VoiceReport, "summary">): string[] {
  const lines: string[] = [];
  const first = report.chunks[0];
  const replyGen = diff(report.replySeenAt, report.sendAt);
  if (replyGen !== undefined) lines.push(`回复生成（发出→气泡到达页面）：${secs(replyGen)}`);
  if (first) {
    const toReq = diff(first.reqAt, report.replySeenAt);
    if (toReq !== undefined)
      lines.push(`气泡到达→首片合成请求发出：${secs(toReq)}${first.reused ? "（预热过）" : ""}`);
    const synth = diff(first.respAt, first.reqAt);
    lines.push(
      `首片合成（请求→返回，${first.chars} 字）：${secs(synth)}` +
        (first.cached
          ? "（命中缓存）"
          : first.serverSynthMs !== undefined
            ? `（服务端合成 ${secs(first.serverSynthMs)}）`
            : ""),
    );
    const preload = diff(first.preloadAt, first.respAt);
    if (preload !== undefined) lines.push(`首片返回→预加载可播：${secs(preload)}`);
    const toAttempt = diff(first.attemptAt, first.respAt);
    if (toAttempt !== undefined && toAttempt > 1_500)
      lines.push(`首片返回→尝试播放（队列等待）：${secs(toAttempt)}`);
    if (first.blockedAt !== undefined) {
      const blockedWait = diff(first.playingAt, first.blockedAt);
      lines.push(
        `首片播放被浏览器拦下 ${first.blockedCount ?? 1} 次，拦下→开始出声：${secs(blockedWait)}`,
      );
    }
    const interrupted = report.chunks.reduce((sum, c) => sum + (c.interruptedCount ?? 0), 0);
    if (interrupted > 0)
      lines.push(`播放被系统打断 ${interrupted} 次（录音切音频会话），已重试同一片`);
    const toSound = diff(first.playingAt, first.respAt);
    if (toSound !== undefined) lines.push(`首片返回→开始出声：${secs(toSound)}`);
  }
  const total = diff(report.firstPlayingAt, report.sendAt ?? report.enqueueAt);
  lines.push(
    `${report.sendAt ? "发出" : "入队"}→开始出声：${secs(total)}（共 ${report.chunks.length} 片）`,
  );
  const synthTimes = report.chunks
    .map((c) => diff(c.respAt, c.reqAt))
    .filter((v): v is number => v !== undefined);
  if (synthTimes.length > 1)
    lines.push(
      `每片合成请求→返回：${synthTimes.map((v) => secs(v)).join(" / ")}`,
    );
  const playSpan = diff(report.finishedAt, report.firstPlayingAt);
  if (playSpan !== undefined) lines.push(`出声→播完：${secs(playSpan)}`);
  if (report.outcome !== "ended") lines.push(`结果：${report.outcome}`);
  return lines;
}
