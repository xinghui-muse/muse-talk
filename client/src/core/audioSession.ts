// 音频会话协调：录音（voiceInput）与朗读（sound）共用一条
// 系统音频通道，iOS 上麦克风一开，系统就把会话切到通话模式
// （playAndRecord）：朗读被压到听筒音量、甚至被打断，录音
// 结束后会话还粘在通话模式不放，之后的朗读也跟着没声
// （2026-12-28 实测：录音可用，她的声音没了；语音耗时打点
// 里录音期间与之后 play() 连片被拦/被打断快速失败，重新
// 进入才恢复）。
//
// 修法是把意图说在前面（WebKit bug 218012 的既定解法）：
// 开始识别之前先把 navigator.audioSession.type 设为
// "play-and-record"，识别彻底结束后设回 "playback"；没在
// 录音时朗读解锁也先确认是 "playback"，不让会话粘在通话
// 模式。浏览器不支持 Audio Session API 时什么都不做，靠
// sound 的打断重试兜底。
//
// 录音状态只在这里记一份：voiceInput 开始/结束时报进来，
// sound 订阅「录音结束」把排队等着的朗读重新推起来——
// 录音期间被系统打断放回队首的句子，录音一结束就接着播，
// 不用等用户再点一下。

type AudioSessionLike = { type: string };

function audioSession(): AudioSessionLike | null {
  if (typeof navigator === "undefined") return null;
  const session = (navigator as { audioSession?: AudioSessionLike }).audioSession;
  return session && typeof session.type === "string" ? session : null;
}

function applyType(type: "playback" | "play-and-record") {
  const session = audioSession();
  if (!session || session.type === type) return;
  try {
    session.type = type;
  } catch {
    // 宿主不许改就保持原样，朗读侧的打断重试还在。
  }
}

let recording = false;
const recordingEndListeners = new Set<() => void>();

/** 识别开始（true）/彻底结束（false，含尾段送达之后）时调用。
 *  开始必须在 recognition.start() 之前：会话类型先声明好，
 *  系统才不会在麦克风打开的瞬间把朗读通道切走。 */
export function setRecordingAudioSession(active: boolean) {
  const was = recording;
  recording = active;
  applyType(active ? "play-and-record" : "playback");
  if (was && !active) for (const listener of recordingEndListeners) listener();
}

/** 没在录音时确认会话是播放模式：录音结束后系统可能还粘在
 *  通话模式，朗读解锁/开播前先切回来。录音中不碰——那时
 *  play-and-record 正是对的，朗读和录音同在一条通道里。 */
export function assertPlaybackAudioSession() {
  if (!recording) applyType("playback");
}

export function isRecordingAudioSession(): boolean {
  return recording;
}

/** 录音彻底结束时通知（朗读队列借此恢复被打断的句子）。 */
export function onRecordingAudioSessionEnd(listener: () => void): () => void {
  recordingEndListeners.add(listener);
  return () => {
    recordingEndListeners.delete(listener);
  };
}
