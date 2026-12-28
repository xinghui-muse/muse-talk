// 皮肤的样式表，以字符串形式放进 <style>。布局在这里，颜色 token
// 与角色取景在角色包主题里（pack.themeCss，先于本表插入）；时段
// 切换靠 .scene-day / .scene-evening 的 token。人物是半身近景全屏
// 铺底，气泡底边锚定在下巴下方向上长——worldsim 聊聊的呈现。
import { pack } from "../pack";

export const CSS = pack.themeCss + `
.mt {
  /* 固定在屏幕上：宿主会在页面周围加自己的边距，按视口高度排版会滑到它下面。 */
  position: fixed;
  inset: 0;
  display: grid;
  grid-template: auto minmax(0, 1fr) auto / minmax(0, 1fr);
  overflow: hidden;
  background: var(--base);
  color: var(--text);
  font: 15px/1.6 "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
  -webkit-font-smoothing: antialiased;
  -webkit-tap-highlight-color: transparent;
}
/* ---------- 基础 ---------- */
.mt *, .mt *::before, .mt *::after { box-sizing: border-box; }
/* :where 让重置弱于下面每条规则。 */
:where(.mt) :where(h1, h2, h3, p, ul) { margin: 0; padding: 0; font: inherit; list-style: none; }
:where(.mt) :where(button) { min-height: 0; margin: 0; padding: 0; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
.mt button:disabled { cursor: default; opacity: 0.45; }
.mt :focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.mt svg { width: 22px; height: 22px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
.mt svg.solid { fill: currentColor; stroke: none; }

.round { display: grid; place-items: center; flex: none; width: 44px; height: 44px; border-radius: 50%; transition: background 0.2s, color 0.2s, opacity 0.2s, transform 0.15s; }
.button {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 40px; padding: 8px 18px;
  border-radius: 999px; background: var(--fill); font-size: 14px; line-height: 1.4; white-space: nowrap; transition: background 0.2s, transform 0.15s;
}
.mt .button svg { width: 18px; height: 18px; }
.button.small { min-height: 32px; padding: 5px 12px; font-size: 12px; color: var(--muted); }
.mt .button.small svg { width: 14px; height: 14px; }
.button.primary { background: var(--accent); color: var(--on-accent); font-weight: 700; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3); }
.button.danger { background: #c9403c; color: #fff; font-weight: 700; }
.round:not(:disabled):active, .button:not(:disabled):active { transform: scale(0.95); }
.glass, .who, .note { background: var(--glass); border: 1px solid var(--line); -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); }
.said {
  width: fit-content; max-width: 84%; margin-left: auto; padding: 9px 15px; border-radius: 18px 18px 5px 18px;
  background: var(--accent); color: var(--on-accent); font-size: 14px; overflow-wrap: anywhere;
}

/* ---------- 角色本人 ---------- */
/* 共用移植 chat/ChatPerson 的样式接缝（边界见 chat/SYNC.md）：
   半身近景全屏铺底，图高贴满画面、脸心锚定（定位
   公式在 ChatPerson 里与 shader 同一份），窄屏裁两侧、宽屏整图
   落进画面、两侧由虚化底图补满（画布图外透明羽化露出它）。
   时段光用滤镜 + 光层叠加，构图不动。 */
.chat-person { position: absolute; inset: 0; z-index: 0; overflow: hidden; filter: var(--portrait-filter); transition: filter 1.6s; }
.chat-person-backdrop { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform: scale(1.12); filter: blur(34px) brightness(0.82) saturate(1.02); }
.chat-person-static { position: absolute; max-width: none; object-fit: cover; }
/* 静态回退时表情交叉淡化：与 shader 同一 800ms 平滑过渡
   （对应 worldsim-web theme.css 的 .expr-fade）。 */
@keyframes exprFade { from { opacity: 0; } to { opacity: 1; } }
.expr-fade { animation: exprFade 0.8s ease both; }
/* 画布验证画出人才淡入盖住静态图（黑帧守卫，见 ChatPerson）。 */
.chat-person-canvas { position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; transition: opacity 0.3s; }
.chat-person-canvas.live { opacity: 1; }
.light { position: absolute; inset: 0; z-index: 1; pointer-events: none; background: var(--light), var(--shade); transition: background 1.6s; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }

/* ---------- 顶栏 ---------- */
.topbar { position: relative; z-index: 3; display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: calc(12px + env(safe-area-inset-top)) 16px 8px; }
.who { display: flex; align-items: center; gap: 10px; min-width: 0; padding: 5px 18px 5px 5px; border-radius: 999px; }
/* 顶栏小头像和大图同节奏：约 800ms 交叉淡化，不硬切；
   半身图在圆框里只裁脸（裁切参数在角色包主题里）。 */
.who .avatar { position: relative; flex: none; width: 38px; height: 38px; overflow: hidden; border-radius: 50%; }
.who .avatar img { position: absolute; max-width: none; height: auto; opacity: 0; transition: opacity 0.8s ease-in-out; }
.who .avatar img.shown { z-index: 1; opacity: 1; }
.who > div { min-width: 0; }
.who h1 { overflow: hidden; font-size: 15px; font-weight: 700; line-height: 1.35; text-overflow: ellipsis; white-space: nowrap; }
.who p { display: flex; align-items: center; gap: 6px; color: var(--muted); font-size: 11px; line-height: 1.4; white-space: nowrap; }
.who p::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: #a8bfa5; transition: background 0.3s; }
.who p.is-waiting::before { background: var(--accent); animation: blink 1.2s ease-in-out infinite; }
.who p.is-speaking::before { background: var(--accent); }
@keyframes blink { 50% { opacity: 0.3; } }
.topbar nav { display: flex; gap: 6px; }
.topbar .round[aria-pressed="false"] { color: var(--muted); }
.topbar .round[aria-expanded="true"] { background: var(--accent); color: var(--on-accent); }

/* ---------- 气泡槽 ---------- */
/* 脸占上半部（下巴在画面高约 41% 处）。气泡槽高固定、底边贴
   输入框：气泡底边锚定向上长，顶边最高也停在下巴下方、留一
   截脖子和胸口；槽高足够整段完整显示，只有极长回复才在气泡
   内滚动；短回复贴着输入框，不在中间留一截空。 */
.stage { position: relative; z-index: 2; display: flex; flex-direction: column; justify-content: flex-end; min-height: 0; padding: 0 14px; transition: padding 0.3s; }
.speech { display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 8px; width: 100%; max-width: 640px; height: 28svh; margin: 0 auto; }
/* 等角色回复时你刚说的话：点缀色气泡，槽里右侧，底边与角色的
   气泡同一条线，回复开始时衔接进来。 */
.pending { display: flex; justify-content: flex-end; width: 100%; animation: appear 0.25s ease-out; }
.pending .said { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
/* 磨砂玻璃的气泡：半透明透出角色和场景的光，模糊保证文字清晰。
   没有小尾巴——玻璃尾巴透不出和本体一样的光，浮着的一片和
   顶栏、输入框是同一家人。左对齐、宽度固定（不随内容收缩）：
   逐句追加时已呈现的文字排版位置不动，泡泡底边锚定只向上
   长高，新句只接在后面。高度贴合内容（一句就一行高，
   min-height 只是等角色开口时的占位），长高由 Stage 里的同步
   动画平滑过渡；超长时槽高封顶、泡内滚动，长高与滚动同一
   动画推进，溢出那一刻不抖。 */
.bubble {
  position: relative; display: flex; flex-direction: column; justify-content: flex-start; width: 100%; min-height: 52px; max-height: 100%; overflow: hidden;
  padding: 13px 19px; border: 1px solid var(--bubble-line); border-radius: 18px;
  background: var(--bubble-sheen), var(--bubble); color: var(--on-bubble); text-align: left; box-shadow: var(--bubble-shadow);
  -webkit-backdrop-filter: blur(18px) saturate(1.12); backdrop-filter: blur(18px) saturate(1.12);
}
/* min-height: 0 让超长的话在气泡内滚动，而不是溢出到输入框后面。
   累积呈现：每句是一个 .seg，新追加的那句淡入，前面的留在原地。
   不用 text-wrap: balance，免得每追加一句整段重新排版跳动。
   开始滚动的那一刻不能重排：气泡宽度固定、滚动条隐藏，
   scrollbar-gutter 再预留滚动条空间，文字宽度始终不变；
   overflow-anchor 关掉浏览器自作主张的滚动锚定，滚动位置
   只由 Stage 的同步动画驱动，不和它打架。 */
.bubble p { min-height: 0; max-height: 100%; overflow-y: auto; overscroll-behavior: contain; scrollbar-width: none; scrollbar-gutter: stable; overflow-anchor: none; font-family: "Noto Serif SC", "Songti SC", "STSong", "SimSun", serif; font-size: 17px; letter-spacing: 0.02em; line-height: 1.75; overflow-wrap: anywhere; word-break: auto-phrase; }
.bubble p::-webkit-scrollbar { display: none; }
.bubble .seg { animation: appear 0.3s ease-out; transition: opacity 0.45s ease; }
/* 已播放淡化：播过的句子退到七成，正在说的那句全亮
   （worldsim 聊聊同款 opacity-70，这里加过渡让明暗交接
   平滑）；补条在途整条退档，播完恢复全亮。 */
.bubble .seg.played { opacity: 0.7; }
@keyframes appear { from { opacity: 0; } }
.dots { display: flex; gap: 7px; align-self: center; margin-block: auto; }
.dots i { width: 9px; height: 9px; border-radius: 50%; background: var(--muted); animation: hop 1.2s ease-in-out infinite; }
.dots i:nth-child(2) { animation-delay: 0.15s; }
.dots i:nth-child(3) { animation-delay: 0.3s; }
.more-dots { display: inline-flex; gap: 5px; margin-left: 8px; vertical-align: middle; }
.more-dots i { width: 6px; height: 6px; border-radius: 50%; background: var(--muted); animation: hop 1.2s ease-in-out infinite; }
.more-dots i:nth-child(2) { animation-delay: 0.15s; }
.more-dots i:nth-child(3) { animation-delay: 0.3s; }
@keyframes hop { 0%, 60%, 100% { opacity: 0.45; } 30% { opacity: 1; transform: translateY(-5px); } }

/* ---------- 输入区 ---------- */
.composer { position: relative; z-index: 3; width: 100%; max-width: 668px; margin: 0 auto; padding: 10px 14px calc(14px + env(safe-area-inset-bottom)); }
.note { padding: 5px 14px; border-radius: 999px; font-size: 12px; text-align: center; animation: appear 0.25s ease-out; }
/* 输入框和气泡同一块磨砂玻璃。 */
.composer form {
  display: flex; align-items: center; gap: 4px; padding: 5px; border: 1px solid var(--bubble-line); border-radius: 999px;
  background: var(--bubble-sheen), var(--bubble); box-shadow: var(--bubble-shadow);
  -webkit-backdrop-filter: blur(18px) saturate(1.12); backdrop-filter: blur(18px) saturate(1.12);
  transition: border-color 0.2s, box-shadow 0.2s;
}
.composer form:focus-within { border-color: var(--accent); box-shadow: var(--bubble-shadow), 0 0 0 3px color-mix(in srgb, var(--accent) 24%, transparent); }
/* 整个胶囊显示焦点。宿主给输入框的焦点框是矩形，和胶囊不合，要用 !important 去掉。 */
.composer input, .composer input:focus, .composer input:focus-visible {
  flex: 1; min-width: 0; height: 44px; margin: 0; padding: 0 8px 0 16px; border: 0 !important; border-radius: 999px; outline: 0 !important; box-shadow: none !important;
  background: transparent !important; color: var(--text); font: inherit; font-size: 16px; -webkit-appearance: none; appearance: none;
}
.composer input::placeholder { color: var(--muted); opacity: 1; }
.act { background: var(--accent); color: var(--on-accent); }
.act:disabled { background: var(--fill); color: var(--muted); }
@keyframes listen { 50% { box-shadow: 0 0 0 5px color-mix(in srgb, var(--accent) 16%, transparent); } }

/* ---------- 面板 ---------- */
.scrim { position: absolute; inset: 0; z-index: 4; }
.panel {
  position: absolute; right: 0; bottom: 0; left: 0; z-index: 5; display: flex; flex-direction: column; max-height: 66%;
  padding: 12px 16px calc(84px + env(safe-area-inset-bottom)); border-top: 1px solid var(--line); border-radius: 26px 26px 0 0;
  background: var(--solid); box-shadow: 0 -16px 50px rgba(0, 0, 0, 0.28); animation: rise 0.28s cubic-bezier(0.2, 0.8, 0.2, 1);
}
@keyframes rise { from { opacity: 0; transform: translateY(24px); } }
.panel header { display: flex; align-items: center; justify-content: space-between; padding-left: 4px; }
.panel h2 { font-size: 16px; font-weight: 700; }
.panel-body { overflow-y: auto; overscroll-behavior: contain; padding: 4px; }
.hint { padding: 8px 0; color: var(--muted); font-size: 14px; }
.panel article { display: grid; gap: 10px; padding: 10px 0 14px; }
.reply { display: flex; align-items: flex-start; gap: 10px; max-width: 94%; }
.reply .face { position: relative; width: 36px; height: 36px; flex: none; overflow: hidden; border-radius: 50%; }
.reply .face img { position: absolute; max-width: none; height: auto; }
.reply p { margin-bottom: 6px; padding: 9px 15px; border-radius: 5px 18px 18px 18px; background: var(--fill); font-size: 14px; overflow-wrap: anywhere; }
.panel li { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); font-size: 14px; }
.panel li:last-child { border-bottom: 0; }
.panel li span { min-width: 0; overflow-wrap: anywhere; }
.memory-block { padding: 10px 0 6px; border-bottom: 1px solid var(--line); }
.memory-block:last-child { border-bottom: 0; }
.memory-block h3 { font-size: 15px; font-weight: 700; }
.memory-block .hint { padding: 4px 0 2px; }
.memory-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.setting { display: grid; justify-items: start; padding: 14px 0; border-bottom: 1px solid var(--line); }
.setting:last-child { border-bottom: 0; }
.setting h3 { font-weight: 700; }
.setting p { color: var(--muted); font-size: 13px; }
.setting > .button, .setting > .choices, .segments { margin-top: 10px; }
.choices { display: flex; gap: 8px; }
.segments { display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; width: 100%; padding: 4px; border-radius: 14px; background: var(--fill); }
.segments button { min-height: 38px; border-radius: 10px; font-size: 14px; transition: background 0.2s; }
.segments button[aria-pressed="true"] { background: var(--accent); color: var(--on-accent); font-weight: 700; }

/* ---------- 角色档案（全屏页） ---------- */
/* 全屏不透明：键盘弹起时页面跟随 visualViewport 缩到键盘上方
   （panels.tsx 里设 height/top），舞台一点不露；中间只有一层
   滚动，文本框自身不滚动，手指落在框上滑的也是整页。头尾固定，
   保存栏贴在键盘上方。底色用 --solid 加一层珍珠光泽，和面板
   同一家人。 */
.archive-page {
  position: fixed; inset: 0; z-index: 7; display: flex; justify-content: center;
  background: var(--bubble-sheen), var(--solid); color: var(--text);
  animation: rise 0.28s cubic-bezier(0.2, 0.8, 0.2, 1);
}
.archive-shell { display: flex; flex-direction: column; width: min(720px, 100%); height: 100%; min-height: 0; }
.archive-head {
  flex: none; display: flex; align-items: center; gap: 8px;
  padding: calc(8px + env(safe-area-inset-top)) 12px 8px 16px;
  border-bottom: 1px solid var(--line);
}
.archive-head h2 { font-size: 16px; font-weight: 700; line-height: 1.35; }
/* 关闭在右上角（iOS 习惯：左侧是返回，关闭/完成在右侧）。 */
.archive-close { margin-left: auto; }
.archive-status { color: var(--muted); font-size: 12px; line-height: 1.4; }
.archive-scroll {
  flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
  -webkit-overflow-scrolling: touch; padding: 4px 16px 24px;
}
.archive-foot {
  flex: none; display: grid; gap: 6px;
  padding: 10px 16px calc(12px + env(safe-area-inset-bottom));
  border-top: 1px solid var(--line);
  background: var(--bubble-sheen), var(--solid);
}
.archive-foot .hint { padding: 0; }
.archive-foot-row { display: flex; align-items: center; gap: 8px; }
.archive-foot-note { flex: 1; min-width: 0; color: var(--muted); font-size: 12px; }
.setting-sheet { display: grid; gap: 6px; padding: 10px 0 2px; }
.setting-sheet button { display: block; width: 100%; padding: 0; border-radius: 16px; overflow: hidden; border: 1px solid var(--line); }
.setting-sheet img { display: block; width: 100%; height: auto; }
.setting-sheet figcaption { color: var(--muted); font-size: 12px; text-align: center; }
.sheet-overlay { position: fixed; inset: 0; z-index: 10; display: grid; place-items: center; padding: 16px; background: rgba(10, 9, 8, 0.94); }
.sheet-overlay img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 8px; }
.sheet-close { position: absolute; top: calc(12px + env(safe-area-inset-top)); right: 12px; color: #f2efe9; background: rgba(255, 255, 255, 0.12); }
.archive-section { padding: 14px 0 4px; border-bottom: 1px solid var(--line); }
.archive-section:last-child { border-bottom: 0; }
.archive-section > h3 { font-size: 15px; font-weight: 700; }
.archive-field { display: grid; gap: 5px; padding: 9px 0; }
.archive-field > label { color: var(--muted); font-size: 12px; font-weight: 700; letter-spacing: 0.04em; }
/* 展开/收起按钮在文本框内右下角，和它控制的框绑定；标签行只留标签。 */
.archive-field-box { position: relative; }
.archive-expand {
  position: absolute; right: 8px; bottom: 8px; min-height: 28px; padding: 4px 12px;
  border: 1px solid var(--line); border-radius: 999px;
  background: var(--solid); color: var(--muted); font-size: 12px; line-height: 1.4;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.25);
}
.archive-expand:active { transform: scale(0.95); }
.archive-field textarea.has-expand { padding-bottom: 42px; }
/* 16px 字号防 iOS 聚焦自动放大；overflow hidden + resize none 让
   文本框永远不自成一层滚动——封顶时看前几行，展开后全高。 */
.archive-field textarea {
  width: 100%; padding: 10px 12px; border: 1px solid var(--line); border-radius: 14px;
  background: var(--fill); color: var(--text); font: inherit; font-size: 16px; line-height: 1.65;
  resize: none; overflow: hidden; overflow-wrap: anywhere;
}
.archive-field textarea:focus { outline: 2px solid var(--accent); outline-offset: 1px; }

/* 手机上气泡槽略高一点，一句话三四行也能完整读完。 */
@media (max-width: 700px) {
  .speech { height: 30svh; }
  .bubble { padding: 12px 17px; }
  .bubble p { line-height: 1.7; }
}

@media (min-width: 960px) {
  .scrim { display: none; }
  .panel { top: calc(72px + env(safe-area-inset-top)); right: 20px; bottom: 88px; left: auto; width: 380px; max-height: none; padding-bottom: 12px; border: 1px solid var(--line); border-radius: 24px; }
  .has-panel .stage { padding-right: 420px; }
}

@media (prefers-reduced-motion: reduce) {
  .mt *, .mt *::before { animation: none !important; transition: none !important; }
}
`;
