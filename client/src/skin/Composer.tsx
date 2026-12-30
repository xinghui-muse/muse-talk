// 跟角色说话的地方：输入框、左边的麦克风圆钮和右边的发送
// 圆钮同在一个玻璃胶囊里，两个圆钮左右对应。聚焦高亮加在
// 整个胶囊的外边缘，文本框本身不带边框。
// 连续对话：她生成或朗读期间输入不锁，照样打字连着发，段落
// 在用户气泡里逐行累积、生成期间堆积；她没在说话、只在等
// 回复时占位是角色包的等待文案，她说话时占位照常邀你接着
// 说。角色说话且没打字时右圆钮是停止，打了字就变回发送。
// 输入框草稿存本地、刷新恢复；文字一经发出当下就从输入框
// 和存档里一起移掉，输入框回到空的待输入状态，她回复到达
// 时不会还挂着已发文字让人误触重发。等待期间新打的未发草
// 稿是另一段，回复到达不动它，刷新后照常恢复。
// 语音输入：点麦克风开始录音、再点结束，浏览器自带识别
// 切段转写，转好一段就作为一段文字进用户气泡、走连续对话
// 派给她（和打字连发同一条路），不进输入框、也不动框里未
// 发的草稿；正在识别的半句只占位预览。
// 录音期间和打字一样顶住「用户停下来了」——她短应答后在听
// 时，用户还在说就先不发停下来了。
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Actions } from "../../../server/src/actions";
import { talk, type TalkState } from "../core/talk";
import { VoiceInput, voiceInputSupported, type VoiceInputState } from "../core/voiceInput";
import { pack } from "../pack";
import { ICONS } from "./icons";

const FIELDS = actionFields<typeof Actions>();

/** 一段转写超过服务端单段上限时在标点处切开，逐段派。 */
const SEGMENT_LIMIT = 480;

function chunkSegment(text: string): string[] {
  const chunks: string[] = [];
  let rest = text.trim();
  while (rest.length > SEGMENT_LIMIT) {
    const window = rest.slice(0, SEGMENT_LIMIT);
    const cut = Math.max(
      window.lastIndexOf("。"),
      window.lastIndexOf("！"),
      window.lastIndexOf("？"),
      window.lastIndexOf(". "),
      window.lastIndexOf(" "),
    );
    const at = cut > SEGMENT_LIMIT / 2 ? cut + 1 : SEGMENT_LIMIT;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

/** 比对用：小写、去掉标点和空白，只留文字本身。 */
function normalizeForEcho(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * 她朗读时麦克风会把她自己的声音也转写进来。段落定稿时她
 * 正在出声（或刚停一秒内）、且文字和她这条气泡的话对得上，
 * 就当回声丢掉；她说完之后用户复述她的话不受影响——练
 * 英文时跟着念正是要派给她的。戴耳机没有回声，这条也不
 * 误伤：用户插话的内容不会和她的话逐字重合。
 */
function isEcho(segment: string, herLines: string[]): boolean {
  const seg = normalizeForEcho(segment);
  if (seg.length < 3) return false;
  const hers = normalizeForEcho(herLines.join(""));
  return hers.includes(seg) || (hers.length >= 3 && seg.includes(hers));
}

/** 识别语言跟对话走：她这条气泡主要是英文就用英文识别
 *  （练英文时），否则中文。识别器每次重启重新取，切换
 *  对话语言后下一段就跟上。 */
function recognitionLang(herLines: string[]): string {
  const text = herLines.join("");
  const latin = (text.match(/[A-Za-z]/g) ?? []).length;
  const cjk = (text.match(/[㐀-鿿]/g) ?? []).length;
  return latin > cjk * 2 && latin >= 8 ? "en-GB" : "zh-CN";
}

const DRAFT_KEY = pack.storageKeys.composerDraft;

/** 未发草稿的本地存档：读不出来就当没有，不挡输入。 */
function loadDraft(): string {
  try {
    return localStorage.getItem(DRAFT_KEY) ?? "";
  } catch {
    return "";
  }
}

function persistDraft(text: string) {
  try {
    if (text) localStorage.setItem(DRAFT_KEY, text);
    else localStorage.removeItem(DRAFT_KEY);
  } catch {
    // 存不了就只在本次页面内保持。
  }
}

export function Composer({ state }: { state: TalkState }) {
  const [draft, setDraft] = useState(loadDraft);
  const hasDraft = draft.trim() !== "";
  const canStop = state.mood === "speaking" && !hasDraft;
  const waiting = state.waitingFor !== null && state.mood !== "speaking";

  const [voice, setVoice] = useState<VoiceInputState>({
    recording: false,
    active: false,
    interim: "",
    error: null,
  });
  const [micSupported] = useState(voiceInputSupported);

  // 识别回调里读最新状态，不靠闭包里的旧值。
  const stateRef = useRef(state);
  stateRef.current = state;
  /** 她出声到什么时候为止（停声后再留一秒回声余量）。 */
  const echoUntilRef = useRef(0);
  useEffect(() => {
    if (state.mood === "speaking" && state.soundEnabled) {
      echoUntilRef.current = Number.POSITIVE_INFINITY;
    } else if (echoUntilRef.current === Number.POSITIVE_INFINITY) {
      echoUntilRef.current = Date.now() + 1_000;
    }
  }, [state.mood, state.soundEnabled]);

  const voiceRef = useRef<VoiceInput | null>(null);
  if (voiceRef.current === null) {
    voiceRef.current = new VoiceInput({
      onSegment: (text) => {
        if (Date.now() < echoUntilRef.current && isEcho(text, stateRef.current.lines)) return;
        for (const chunk of chunkSegment(text)) talk.send(chunk);
      },
      lang: () => recognitionLang(stateRef.current.lines),
      onChange: setVoice,
    });
  }
  useEffect(() => () => voiceRef.current?.dispose(), []);

  // 她短应答后在听时，有正在打的字或正在录音就先不发「用户
  // 停下来了」；字发出来、录音尾段到了就合并重发，都没了
  // 再发。录音的 active 含点结束后的尾段送达。
  useEffect(() => {
    talk.noteTyping(hasDraft || voice.active);
  }, [hasDraft, voice.active]);

  // 等待文案后面的点一颗颗走，不用额外的等待胶囊。
  const [dots, setDots] = useState(3);
  useEffect(() => {
    if (!waiting) return;
    setDots(3);
    const timer = setInterval(() => setDots((d) => (d % 3) + 1), 450);
    return () => clearInterval(timer);
  }, [waiting]);

  // 改草稿与存档同步走：发出当下先把已发文字从框里和存档
  // 里移掉再派给她，刷新/重进也不会把已发的带回来重发；等
  // 待期间新打的草稿走同一条路存着，回复到达不碰它。
  function updateDraft(text: string) {
    setDraft(text);
    persistDraft(text);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!hasDraft) return;
    const text = draft;
    updateDraft("");
    talk.send(text);
  }

  const placeholder = voice.recording
    ? voice.interim || "在听你说…"
    : state.listening
      ? pack.copy.composerListeningPlaceholder
      : waiting
        ? `${pack.copy.thinking}${".".repeat(dots)}`
        : pack.copy.composerPlaceholder.replace("{{name}}", state.characterName);

  return (
    <footer className="composer">
      {voice.error && !voice.recording && (
        <p className="note mic-note" role="status">
          {voice.error}
        </p>
      )}
      <form onSubmit={submit} className={micSupported ? "has-mic" : undefined}>
        {micSupported && (
          <button
            type="button"
            className={`round mic${voice.recording ? " recording" : ""}`}
            aria-label={voice.recording ? "结束录音" : "语音输入"}
            aria-pressed={voice.recording}
            data-blip="none"
            onClick={() => voiceRef.current?.toggle()}
          >
            {ICONS.mic}
          </button>
        )}
        <input
          {...FIELDS.talk.text}
          value={draft}
          onChange={(e) => updateDraft(e.target.value)}
          onKeyDown={(e) => {
            // 输入法选词的回车不发送。
            if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
          }}
          placeholder={placeholder}
          aria-label={pack.copy.composerAria.replace("{{name}}", state.characterName)}
          enterKeyHint="send"
          autoComplete="off"
        />
        {canStop ? (
          <button key="stop" type="button" className="round act" aria-label={pack.copy.stopLabel} onClick={() => talk.stop()}>
            {ICONS.stop}
          </button>
        ) : (
          <button
            key="send"
            type="submit"
            className="round act"
            data-blip="send"
            aria-label="发送"
            disabled={!hasDraft}
          >
            {ICONS.send}
          </button>
        )}
      </form>
    </footer>
  );
}
