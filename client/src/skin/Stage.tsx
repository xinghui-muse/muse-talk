// 角色正在说的话。呈现继承 worldsim 聊聊，展开方向是本空间
// 自己的：气泡槽高固定（从前向上长时的最大高度）、槽底贴
// 输入框，她的气泡顶边钉在槽顶——就是从前最大显示时的
// 顶边，停在下巴下方留一截脖子和胸口——从上向下展开，
// 刚开口尾巴也贴近她；句子逐句追加、整段都留在泡里，播完
// 能看全；只有极长回复才在气泡内滚动，最新一句自动滚到可见
// 处。
//
// 连续对话时用户的话在她的气泡下方、输入框上方靠右小一号的
// 一个气泡里逐行累积，上下分开不挡脸；她带标记短应答时行不
// 移除，正式回复播完才移除它接住的那几行，没被接住的留着，
// 整泡都接住了才整泡淡出。
// 两个气泡的尖尾巴都和泡体是同一条轮廓线一体成型（她的朝上
// 指向她、用户的朝下指向输入框）：轮廓按气泡实际尺寸现算
// （见下面两个 path 函数），材质、边线、阴影都跟着轮廓走，
// 没有贴上去的三角、没有接缝。
//
// 长高和泡内滚动由同一个动画驱动（同一时长、同一缓动、同一帧
// 里一起推进）：文字刚超过气泡最大高度、开始泡内滚动的那一刻，
// 气泡一边长到封顶、文字一边逐行平滑上移，两边同步，不跳变。
// 若分开动画（高度动画 + scrollTo smooth），高度变化会让可见
// 区域跟着变、滚动位置被浏览器钳制回跳，看上去就是抖动。
//
// 聊天完成、气泡全亮停留 5 秒后，再用 2 秒渐隐（表情先在
// 2.5 秒停留后转平静，气泡多留一会儿让人读完，2026-12-28
// 用户定），画面只剩角色本人；点一下舞台气泡就回来重读
// （这次停留更久再淡），鼠标停在气泡上、手指摸着它滚动时
// 不渐隐。渐隐只是视觉上的退场，文字仍留在 DOM 里（读屏
// 照常），历史面板里也能重播。留话呈现同一套节奏，只是全
// 文一次呈现、没有语音领读，气泡停留用重读档（10 秒）够
// 读完两三句再淡；翻页、重新呈现、点气泡播语音都重置停
// 留。留话小字行（时间·上一条/下一条）是气泡组件的一部
// 分，普通聊天气泡只是不显示这一行；渐隐、唤回与停留计时
// 都随气泡本体走，小字与气泡同一节奏一起淡、一起回来。
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Letter, Mood, UserBubble, WaitingFor } from "../core/talk";
import { pack } from "../pack";

/** 留话时刻的小字说法：今天只给时分，隔天带日期。 */
function letterTimeLabel(iso: string): string {
  const at = new Date(iso);
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return clock;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const isYesterday =
    at.getFullYear() === yesterday.getFullYear() &&
    at.getMonth() === yesterday.getMonth() &&
    at.getDate() === yesterday.getDate();
  if (isYesterday) return `昨天 ${clock}`;
  return `${at.getMonth() + 1}月${at.getDate()}日 ${clock}`;
}

const COUNT_WORD = ["", "一", "两", "三", "四", "五", "六", "七", "八", "九", "十"];
function countWord(n: number): string {
  return COUNT_WORD[n] ?? String(n);
}

// 说完（语音也播完）后气泡全亮停留这么久，再开始渐隐
// （渐隐时长在样式里，2 秒）；点回来或摸过之后是重读，
// 停留更久再渐隐。留话全文一次呈现、呈现即算读过，停留
// 直接用重读档，别在他看清前淡掉。
const FADE_HOLD = 5_000;
const FADE_HOLD_REREAD = 10_000;
// 渐隐本身的时长（样式里 .bubble-unit.faded 同值）：留话气
// 泡渐隐走完才报核心释放排队开场。
const FADE_DURATION = 2_000;

// 尖尾巴探出泡体的高度。她的玻璃层向上多占这一截、用户的
// 气泡向下多留这一截，轮廓线把泡体和尾巴画成一个形状。
const HER_TAIL = 11;
const USER_TAIL = 10;

/** 她的气泡轮廓：圆角矩形顶边长出一个尖，尖朝上、尖端对着
 *  她的脸（tipX 由调用方按脸心锚点在画面里的位置换算到
 *  气泡坐标，见下面轮廓 effect）。两侧是凹曲线、与顶边相切
 *  地接出来，尖端带一点圆——尾巴是从泡体里长出来的，不是
 *  贴上去的三角。坐标系是玻璃层的盒子（宽 w、高
 *  bodyH + HER_TAIL，泡体顶边在 y = HER_TAIL）。 */
function herBubblePath(w: number, bodyH: number, tipX: number): string {
  const top = HER_TAIL;
  const h = bodyH + HER_TAIL;
  const r = 18;
  const baseL = tipX - 10;
  const baseR = tipX + 18;
  const tipY = 1.2;
  return [
    `M ${r} ${top}`,
    `L ${baseL} ${top}`,
    `C ${baseL + 5} ${top - 1}, ${tipX - 4} ${top - 6}, ${tipX - 1.6} ${tipY + 2.2}`,
    `Q ${tipX} ${tipY} ${tipX + 2.2} ${tipY + 2.6}`,
    `C ${tipX + 6} ${top - 5}, ${baseR - 6} ${top - 1.5}, ${baseR} ${top}`,
    `L ${w - r} ${top}`,
    `Q ${w} ${top} ${w} ${top + r}`,
    `L ${w} ${h - r}`,
    `Q ${w} ${h} ${w - r} ${h}`,
    `L ${r} ${h}`,
    `Q 0 ${h} 0 ${h - r}`,
    `L 0 ${top + r}`,
    `Q 0 ${top} ${r} ${top}`,
    "Z",
  ].join(" ");
}

/** 用户气泡轮廓：圆角矩形底边靠右长出一个尖，尖朝下指向输入
 *  框。坐标系是气泡盒子（高含尾巴那一截，泡体底边在
 *  y = h - USER_TAIL）。窄气泡（就几个字）时尖的根部收窄，
 *  不和左下圆角打架。 */
function userBubblePath(w: number, h: number): string {
  const bottom = h - USER_TAIL;
  const r = 16;
  const baseR = w - 18;
  const baseL = Math.max(20, w - 48);
  const tipX = baseL + (baseR - baseL) * 0.74;
  const tipY = h - 1.2;
  return [
    `M ${r} 0`,
    `L ${w - r} 0`,
    `Q ${w} 0 ${w} ${r}`,
    `L ${w} ${bottom - 14}`,
    `Q ${w} ${bottom} ${w - 14} ${bottom}`,
    `L ${baseR} ${bottom}`,
    `C ${baseR - 3} ${bottom + 2}, ${tipX + 5} ${bottom + 6}, ${tipX + 1.8} ${tipY - 2.4}`,
    `Q ${tipX} ${tipY} ${tipX - 2} ${tipY - 2.2}`,
    `C ${tipX - 6} ${bottom + 5}, ${baseL + 8} ${bottom + 1.5}, ${baseL} ${bottom}`,
    `L ${r} ${bottom}`,
    `Q 0 ${bottom} 0 ${bottom - r}`,
    `L 0 ${r}`,
    `Q 0 0 ${r} 0`,
    "Z",
  ].join(" ");
}

/** 气泡渐隐的阶段（皮肤按对话状态算好传入）：active 说话/等待/
 *  语音还没播完，全亮；holding 说完停留（气泡停满 5 秒的
 *  计时从这里起算）；resting 表情转平静（气泡还停着）；
 *  calm 已平静（可点回重读）。 */
export type BubblePhase = "active" | "holding" | "resting" | "calm";

/**
 * 她的气泡组件：泡体加可选的小字行。留话呈现时小字行显示
 * 时间与上一条/下一条（点按一条一条翻，不同条不同时呈现，
 * 小字是唯一控件）；普通聊天气泡只是不显示这一行。渐隐类
 * 落在组件本体上，泡体与小字同一节奏一起淡、点画面一起唤
 * 回；停留计时在 Stage 里按组件本体算。轮廓、长高动画的
 * ref 由 Stage 持有并传入（effect 在那边）。
 */
function HerBubble({
  lines,
  mood,
  showDots,
  showMoreDots,
  letter,
  faded,
  bubbleRef,
  glassRef,
  outlineRef,
  textRef,
  onPlayLetter,
  onFlipLetter,
  onPointerEnter,
  onPointerLeave,
  onPointerCancel,
}: {
  lines: string[];
  mood: Mood;
  showDots: boolean;
  showMoreDots: boolean;
  letter: Letter | null;
  faded: boolean;
  bubbleRef: RefObject<HTMLDivElement | null>;
  glassRef: RefObject<HTMLDivElement | null>;
  outlineRef: RefObject<SVGPathElement | null>;
  textRef: RefObject<HTMLParagraphElement | null>;
  onPlayLetter: () => void;
  onFlipLetter: (direction: -1 | 1) => void;
  onPointerEnter: () => void;
  onPointerLeave: () => void;
  onPointerCancel: () => void;
}) {
  const note = letter?.notes[letter.index];
  const before = letter?.index ?? 0;
  const after = letter ? letter.notes.length - letter.index - 1 : 0;
  return (
    <div className={`bubble-unit${faded ? " faded" : ""}`}>
      <div
        className="bubble"
        ref={bubbleRef}
        aria-live="polite"
        {...(letter
          ? {
              role: "button" as const,
              tabIndex: 0,
              "aria-label": pack.copy.letter.playLabel,
              onKeyDown: (event: React.KeyboardEvent) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onPlayLetter();
                }
              },
            }
          : {})}
        // 信件呈现时点气泡播当前条语音（懒合成，停留重置在
        // Stage 的 playLetter）；普通气泡点按不做事（渐隐后
        // 点舞台唤回在 main 上）。
        onClick={() => {
          if (letter) onPlayLetter();
        }}
        // 鼠标停在气泡上、手指摸着它滚动时不渐隐，松开后
        // 按重读的时长再停留一会儿（Stage 计时）。
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onPointerCancel={onPointerCancel}
      >
        {/* 玻璃层和描边共用同一条轮廓（泡体+尖尾巴一体，
            轮廓在 Stage 的 effect 里按实际尺寸写入）：材质、
            边线、阴影都跟着轮廓走，没有接缝。 */}
        <div className="bubble-glass" ref={glassRef} aria-hidden="true" />
        <svg className="bubble-outline" aria-hidden="true">
          <path ref={outlineRef} />
        </svg>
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
      {/* 小字行：气泡组件的一部分，留话时才显示，随组件本
          体一起渐隐与唤回。 */}
      {letter && note && (
        <p className="letter-meta">
          {before > 0 && (
            <button
              type="button"
              className="letter-flip"
              aria-label={pack.copy.letter.before.replace("{{count}}", countWord(before))}
              onClick={() => onFlipLetter(-1)}
            >
              ‹ {pack.copy.letter.before.replace("{{count}}", countWord(before))}
            </button>
          )}
          <span>
            {pack.copy.letter.leftAt.replace("{{time}}", letterTimeLabel(note.createdAt))}
          </span>
          {after > 0 && (
            <button
              type="button"
              className="letter-flip"
              aria-label={pack.copy.letter.after.replace("{{count}}", countWord(after))}
              onClick={() => onFlipLetter(1)}
            >
              {pack.copy.letter.after.replace("{{count}}", countWord(after))} ›
            </button>
          )}
        </p>
      )}
    </div>
  );
}

export function Stage({
  mood,
  lines,
  name,
  loaded,
  waitingFor,
  userBubbles,
  notice,
  phase,
  letter,
  onFlipLetter,
  onPlayLetter,
  onLetterFaded,
}: {
  mood: Mood;
  lines: string[];
  name: string;
  loaded: boolean;
  waitingFor: WaitingFor;
  /** 用户连说的话，逐条叠在她的气泡下方。 */
  userBubbles: UserBubble[];
  notice: string | null;
  /** 气泡渐隐的阶段（见 BubblePhase）；停留计时在本文件里。 */
  phase: BubblePhase;
  /** 信件式呈现的留话串；不在呈现时为 null（小字是唯一控件）。 */
  letter: Letter | null;
  onFlipLetter: (direction: -1 | 1) => void;
  onPlayLetter: () => void;
  /** 留话气泡渐隐走完报核心：排队开场这时才释放播放。 */
  onLetterFaded: () => void;
}) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const userLinesRef = useRef<HTMLDivElement>(null);
  const userSaidRef = useRef<HTMLDivElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);
  const glassRef = useRef<HTMLDivElement>(null);
  const outlineRef = useRef<SVGPathElement>(null);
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

  // 还没开口才只显示小点：等开场、等回复、或回复/重播已到但
  // 第一句语音还没开始出声（字幕等出声才出现）时都是小点；
  // 已经说了（补条/下一批在途）就把上一条留在气泡里、句末加
  // 小点，不整块换掉。正在朗读时不加小点，她还没说完这一条。
  const showDots = lines.length === 0 && (!loaded || waitingFor !== null);
  // 下一条在途：上一条留在气泡里，句末小点表示她还在想、接着说。
  const showMoreDots = waitingFor !== null && lines.length > 0 && mood !== "speaking";
  const showBubble = showDots || lines.length > 0;

  // 气泡自己的停留计时：说完进 holding 的那一刻起算，全亮
  // 停 FADE_HOLD（5 秒）再渐隐（2 秒，时长在样式里）；表情
  // 在 2.5 秒停留后先转平静，气泡多留一会儿。fadeDeadline
  // 记这次该开始渐隐的时刻，阶段 holding→resting→calm
  // 之间流转只按它重算剩余，不重新起算。held 是鼠标停在
  // 气泡上或手指正摸着它（滚动重读），这时不淡、期限作废，
  // 松开后按重读时长重新起算；点回来重读同样按重读时长。
  // awake 记点回来的次数，用来重起停留计时。说话、等待、
  // 新一轮开始时立刻恢复全亮，停留时长也回到默认（留话呈
  // 现中回到重读档：点播语音期间 active，播完停满重读档
  // 再淡）。留话每次呈现（进门、翻页、久别回来重新呈现同
  // 一条）都是一次新停留：核心换一份 letter 对象进来，下
  // 面按它重置，哪怕上一条已经淡了也重新亮起停满。
  const [faded, setFaded] = useState(false);
  const [held, setHeld] = useState(false);
  const [restWake, setRestWake] = useState(false);
  const [holdMs, setHoldMs] = useState(FADE_HOLD);
  const [awake, setAwake] = useState(0);
  const fadeDeadlineRef = useRef<number | null>(null);
  useEffect(() => {
    if (phase === "active") {
      fadeDeadlineRef.current = null;
      setFaded(false);
      setRestWake(false);
      setHoldMs(letter ? FADE_HOLD_REREAD : FADE_HOLD);
      return;
    }
    if (phase === "holding" && restWake) {
      // 新一轮停留期：上次点回的豁免到此为止（期限已在
      // active 时作废，下面按默认停留重新起算）。
      setRestWake(false);
    }
    if (held) {
      // 摸着读时期限作废，松开后按当前停留时长重新起算
      // （翻页重置写下的期限也一并作废，不在手底下淡掉）。
      fadeDeadlineRef.current = null;
      return;
    }
    if (lines.length === 0 || faded) return;
    // 第一次进停留（或摸过松开、点回来之后期限作废）时按
    // 当前停留时长定下期限；之后阶段流转、句子变化都只
    // 按同一期限算剩余。
    fadeDeadlineRef.current ??= Date.now() + holdMs;
    const timer = setTimeout(
      () => setFaded(true),
      Math.max(0, fadeDeadlineRef.current - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [phase, lines, held, restWake, holdMs, awake, faded, letter]);
  // 留话呈现重置停留：letter 对象每次呈现都换新（进门、翻
  // 页、删掉一条停到相邻条、久别回来重新呈现），气泡重新
  // 全亮、停满重读档再渐隐。上面的计时 effect 先跑一趟也
  // 无妨：这里改了期限并递增 awake，它会按新期限重算。
  useEffect(() => {
    if (!letter) return;
    setFaded(false);
    setRestWake(false);
    setHoldMs(FADE_HOLD_REREAD);
    // 语音还在播（active）时不先写期限，播完进停留再按重
    // 读档起算，免得声音还没停期限先到了。
    fadeDeadlineRef.current =
      phase === "active" ? null : Date.now() + FADE_HOLD_REREAD;
    setAwake((n) => n + 1);
    // 只认 letter 换新这一件事；phase 是呈现那一刻的快照，
    // 阶段流转不重跑这里（不然每次流转都把停留重新拉满）。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [letter]);
  // 派生出真正生效的渐隐：期限到了才带上渐隐类；新一轮刚
  // 开始、状态还没来得及重置的那一帧也不带着旧的渐隐上场。
  const bubbleFaded = lines.length > 0 && phase !== "active" && faded;

  // 留话渐隐走完报核心释放排队开场：渐隐中途点画面唤回、
  // 翻页、点播语音都会把 faded 重置，计时随之作废，开场继
  // 续等下一趟渐隐走完。
  useEffect(() => {
    if (!letter || !bubbleFaded) return;
    const timer = setTimeout(onLetterFaded, FADE_DURATION);
    return () => clearTimeout(timer);
  }, [letter, bubbleFaded, onLetterFaded]);

  // 用户的话一行一行累积在一个气泡里，行数多到超过气泡封顶
  // 就在泡内滚动，新一句永远贴着输入框可见；移除的行不触发
  // 滚动。
  const lastUserBubbleId = userBubbles.filter((b) => b.status !== "leaving").at(-1)?.id;
  useLayoutEffect(() => {
    const linesEl = userLinesRef.current;
    if (linesEl) linesEl.scrollTop = linesEl.scrollHeight;
  }, [lastUserBubbleId]);

  // 尾巴和泡体一体：轮廓按气泡实际尺寸现算，直接写 DOM
  // （玻璃层的 clip-path 和描边 path 用同一条轮廓），不走
  // React 状态——气泡长高动画、用户行移除收起时 ResizeObserver
  // 逐帧跟上，轮廓始终贴合，不重渲染整棵树。
  useLayoutEffect(() => {
    const bubble = bubbleRef.current;
    const glass = glassRef.current;
    const outline = outlineRef.current;
    if (!bubble || !glass || !outline) return;
    const update = () => {
      // 尾巴尖对着她的脸：脸心锚在画面宽 anchorX 处
      // （角色包 framing，ChatPerson 按它定位），换算到
      // 气泡自己的坐标；钳在顶边圆角以内，窄气泡也不
      // 和圆角打架。
      const w = bubble.offsetWidth;
      const faceX = (pack.framing.anchorX ?? 0.52) * window.innerWidth;
      const tipX = Math.min(w - 40, Math.max(40, faceX - bubble.getBoundingClientRect().left));
      const d = herBubblePath(w, bubble.offsetHeight, tipX);
      glass.style.clipPath = `path("${d}")`;
      outline.setAttribute("d", d);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bubble);
    // 宽屏上气泡宽度封顶不变、脸心却随窗口宽走，窗口
    // 尺寸变化也要重算尖的位置。
    window.addEventListener("resize", update);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [showBubble]);

  const hasUserBubbles = userBubbles.length > 0;
  useLayoutEffect(() => {
    const said = userSaidRef.current;
    if (!said) return;
    const update = () => {
      said.style.clipPath = `path("${userBubblePath(said.offsetWidth, said.offsetHeight)}")`;
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(said);
    return () => observer.disconnect();
  }, [hasUserBubbles]);

  // 内容变了（新一句、等角色开口、开始说话）：在绘制前量好起点和
  // 终点，再用一个 rAF 循环同时推进气泡高度和泡内滚动。气泡
  // 顶边钉在槽顶，高度变化只动底边——向下展开，已呈现的文字
  // 位置不动，新句在下方露出来。起点是上一刻真实的视觉状态
  // （含动画中途的高度和滚动位置），所以中途被新一句打断也
  // 不会跳。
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

  const allUserLeaving = userBubbles.length > 0 && userBubbles.every((b) => b.status === "leaving");

  // 点气泡播留话语音：停留从点按重置（气泡重新全亮停满重
  // 读档）。有语音时 active 阶段会接管计时、播完再停满；
  // 声音关着没有语音状态可接管，就靠这里重置的期限。
  const playLetter = () => {
    setFaded(false);
    setRestWake(false);
    setHoldMs(FADE_HOLD_REREAD);
    fadeDeadlineRef.current = Date.now() + FADE_HOLD_REREAD;
    setAwake((n) => n + 1);
    onPlayLetter();
  };

  return (
    <main
      className="stage"
      // 气泡渐隐后点一下舞台就回来重读，这次停留更久再淡。
      onPointerDown={() => {
        if (!bubbleFaded) return;
        setFaded(false);
        setRestWake(true);
        setHoldMs(FADE_HOLD_REREAD);
        fadeDeadlineRef.current = Date.now() + FADE_HOLD_REREAD;
        setAwake((n) => n + 1);
      }}
    >
      <span className="sr-only" role="img" aria-label={name} />
      <div className="speech">
        {showBubble || letter ? (
          <HerBubble
            key="reply"
            lines={lines}
            mood={mood}
            showDots={showDots}
            showMoreDots={showMoreDots}
            letter={letter}
            faded={bubbleFaded}
            bubbleRef={bubbleRef}
            glassRef={glassRef}
            outlineRef={outlineRef}
            textRef={textRef}
            onPlayLetter={playLetter}
            onFlipLetter={onFlipLetter}
            onPointerEnter={() => {
              setHeld(true);
              setHoldMs(FADE_HOLD_REREAD);
              // 摸着读时期限作废，松开后按重读时长重新起算。
              fadeDeadlineRef.current = null;
            }}
            onPointerLeave={() => setHeld(false)}
            onPointerCancel={() => setHeld(false)}
          />
        ) : null}
        {/* 通知条排在她气泡下方、两个气泡之间的空隙里，
            出现消失都不顶动她钉死的顶边。 */}
        {notice && (
          <p className="note" role="status">
            {notice}
          </p>
        )}
        {userBubbles.length > 0 && (
          <div className="user-stack" aria-label="你刚说的话">
            {/* 一个气泡、多行累积、一个尖：她正式回复接住的那
                几行从泡里收起移除，短应答不移除、没被接住的
                留着；整泡的行都接住了时整泡一起淡出。 */}
            <div
              ref={userSaidRef}
              className={`said user-said${allUserLeaving ? " leaving" : ""}`}
            >
              <div className="user-lines" ref={userLinesRef}>
                {userBubbles.map((bubble) => (
                  <div
                    key={bubble.id}
                    className={`user-line-wrap${bubble.status === "leaving" && !allUserLeaving ? " leaving" : ""}`}
                  >
                    <div className="user-line-inner">
                      <span className={`user-line${bubble.status === "queued" ? " queued" : ""}`}>
                        {bubble.text}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}
