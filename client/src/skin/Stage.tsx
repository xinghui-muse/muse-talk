// 角色正在说的话。呈现继承 worldsim 聊聊：气泡槽高固定、底边
// 贴输入框，气泡底边锚定向上长高，顶边最高也停在下巴下方
// （留一截脖子和胸口）；句子逐句追加、整段都留在泡里，播完
// 能看全；只有极长回复才在气泡内滚动，最新一句自动滚到可见
// 处。等角色回复时先不显示角色的气泡：你刚说的话以点缀色气泡
// 独立显示在槽里右侧，回复一开始角色的气泡再衔接进来，两者
// 不重叠。
//
// 长高和泡内滚动由同一个动画驱动（同一时长、同一缓动、同一帧
// 里一起推进）：文字刚超过气泡最大高度、开始泡内滚动的那一刻，
// 气泡一边长到封顶、文字一边逐行平滑上移，两边同步，不跳变。
// 若分开动画（高度动画 + scrollTo smooth），高度变化会让可见
// 区域跟着变、滚动位置被浏览器钳制回跳，看上去就是抖动。
import { useEffect, useLayoutEffect, useRef } from "react";
import type { Mood, WaitingFor } from "../core/talk";
import { pack } from "../pack";

export function Stage({
  mood,
  lines,
  name,
  loaded,
  waitingFor,
  pendingText,
  notice,
}: {
  mood: Mood;
  lines: string[];
  name: string;
  loaded: boolean;
  waitingFor: WaitingFor;
  pendingText: string | null;
  notice: string | null;
}) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  // 上一次呈现的句子内容：只有句子真的变了（新一句追加、重播、
  // 全文直达）才自动滚到底；心情切换（说完停下）不打扰用户
  // 自己往上翻看前文的位置。
  const linesKeyRef = useRef<string | null>(null);

  useEffect(
    () => () => {
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
    },
    [],
  );

  const showPending = waitingFor === "reply" && pendingText !== null;
  // 还没开口才只显示小点；已经说了（补条在途）就把上一条留
  // 在气泡里、句末加小点，开场和回复同一套，不整块换掉。
  const showDots = !showPending && lines.length === 0 && (!loaded || waitingFor === "opening");
  // 补条在途：上一条留在气泡里，句末小点表示她还在想、接着说。
  const showMoreDots = !showPending && waitingFor !== null && lines.length > 0;
  const showBubble = showDots || lines.length > 0;

  // 内容变了（新一句、等角色开口、开始说话）：在绘制前量好起点和
  // 终点，再用一个 rAF 循环同时推进气泡高度和泡内滚动。气泡
  // 底边锚定，高度变化只动顶边——向上长高，已呈现的文字底边
  // 位置不动。起点是上一刻真实的视觉状态（含动画中途的高度和
  // 滚动位置），所以中途被新一句打断也不会跳。
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    if (!bubble) return;
    const text = textRef.current;
    const key = lines.join("");
    const linesChanged = linesKeyRef.current !== key;
    linesKeyRef.current = key;

    // 先记下当前视觉状态，再取消进行中的动画、回到自然高度量终点。
    const fromHeight = bubble.getBoundingClientRect().height;
    const fromScroll = text?.scrollTop ?? 0;
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    }
    bubble.style.height = "";
    const toHeight = bubble.offsetHeight;
    // 滚到底的目标位置按终点高度量；动画中途可见区域更小、
    // 可滚动范围更大，插值出的滚动位置始终在合法范围内，
    // 不会被浏览器钳制回跳。
    const toScroll = linesChanged && text ? Math.max(0, text.scrollHeight - text.clientHeight) : fromScroll;

    const heightDelta = toHeight - fromHeight;
    const scrollDelta = toScroll - fromScroll;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced || (Math.abs(heightDelta) < 1 && Math.abs(scrollDelta) < 1)) {
      if (linesChanged && text) text.scrollTop = toScroll;
      return;
    }

    // 绘制前先把画面摆回起点：新一句已在 DOM 里，但还在折叠线
    // 下面，用户看到的第一帧和上一刻完全一致，然后才开始动。
    bubble.style.height = `${fromHeight}px`;
    if (text) text.scrollTop = fromScroll;

    const distance = Math.max(Math.abs(heightDelta), Math.abs(scrollDelta));
    const duration = Math.min(520, Math.max(280, 240 + distance * 1.1));
    const start = performance.now();
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration);
      // easeOutCubic：起步快、落点稳，高度和滚动共用同一进度。
      const eased = 1 - Math.pow(1 - t, 3);
      bubble.style.height = `${fromHeight + heightDelta * eased}px`;
      if (text) text.scrollTop = fromScroll + scrollDelta * eased;
      if (t < 1) {
        frameRef.current = requestAnimationFrame(step);
      } else {
        frameRef.current = null;
        // 回到自然高度，封顶和泡内滚动照常；滚动停在终点。
        bubble.style.height = "";
        if (text) text.scrollTop = toScroll;
      }
    };
    frameRef.current = requestAnimationFrame(step);
  }, [lines, mood, loaded, showBubble]);

  return (
    <main className="stage">
      <span className="sr-only" role="img" aria-label={name} />
      <div className="speech">
        {notice && !showPending && (
          <p className="note" role="status">
            {notice}
          </p>
        )}
        {showPending ? (
          <div key="pending" className="pending" role="status">
            <p className="said">{pendingText}</p>
          </div>
        ) : showBubble ? (
          <div key="reply" className="bubble" ref={bubbleRef} aria-live="polite">
            {showDots ? (
              <span className="dots" role="img" aria-label={pack.copy.thinking}>
                <i />
                <i />
                <i />
              </span>
            ) : (
              <p ref={textRef}>
                {lines.map((line, i) => (
                  // 已播放淡化（与 worldsim 聊聊同构）：正在说的
                  // 那句全亮，前面播过的退一档；补条在途时整条
                  // 都播过了、全部退档，等新一条从全亮开始；播
                  // 完回到全文全亮。
                  <span
                    key={i}
                    className={`seg${mood === "speaking" ? (i < lines.length - 1 ? " played" : "") : showMoreDots ? " played" : ""}`}
                  >
                    {line}
                  </span>
                ))}
                {showMoreDots && (
                  <span className="more-dots" role="img" aria-label={pack.copy.thinking}>
                    <i />
                    <i />
                    <i />
                  </span>
                )}
              </p>
            )}
          </div>
        ) : null}
      </div>
    </main>
  );
}
