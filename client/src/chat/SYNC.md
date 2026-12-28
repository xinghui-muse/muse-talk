# 与 worldsim-web 聊聊的同步边界

本空间的聊天呈现与 worldsim-web 仓库（
`packages/web/src/Chat.tsx`）同源同构：共用代码整块移植、角色专属
适配收在角色包接缝里（client/src/pack.ts，见根目录 CHARACTER-PACK.md）。以后 worldsim 聊聊有修改，按下面整块同步，
不用逐处对。

同步基线：worldsim-web@262c081（2026-12-26 移植）。

## 共用移植（整块覆盖，勿在本地改逻辑）

| 本空间文件 | 仓库来源 | 内容 |
|---|---|---|
| `client/src/chat/timing.ts` | `Chat.tsx` 顶部 | EMOTIONS、REST_AFTER、EXPRESSION_FADE（800ms）、BLINK_CLOSE/HOLD/OPEN（90/90/160，整次约 340ms）、REPLAY_MIN_GAP、readingTime |
| `client/src/chat/ChatPerson.tsx` | `Chat.tsx` 的 ChatPerson + VERT/FRAG | 表情渐变状态机（base 三层混合、800ms 纯渐变不眨眼）、眨眼状态机（只在 idle + neutral + 渐变完成时，6–10 秒一次、6% 连眨，不合条件即取消进行中的眨眼并重置计时——播放/等待/非平静表情期间不眨眼）、呼吸/摆动相位与速率、shader 分带形变与眼部遮罩、静态回退（平静帧垫底 + expr-fade 交叉淡化） |

同步方法：拿仓库新版 `Chat.tsx` 对应段落整块覆盖上表文件，然后
重新套上 ChatPerson 文件头列的四处角色包适配（构图 fitHeight、图外
透明羽化 + 虚化底图、黑帧守卫、主体窗）和类名/props 接缝。timing.ts 无
适配，原文覆盖。覆盖后更新本文件的同步基线 commit。

主体窗（适配 4，2026-12-28 新增，未回同步 worldsim-web）：原版
位移只有竖向分带、没有横向范围，整行背景跟着呼吸/摆动形变
（温室的拱肋、叶丛、桌台最明显）。修法是给位移乘人物主体窗
`framing.subjectWindow`（角色包按轮廓实测），窗外背景位移为零，
扩胸中心改用躯干中心。

## 角色包适配（同步时保留，不进共用文件）

- `client/src/character-pack/`：当前角色包——十张表情 + 闭眼帧
  素材、构图参数（aspect、fitHeight 脸心锚定、blinkEyes 实测眼
  位、bandShift）、设定图、界面文案、主题色板。对应仓库里 pack
  的 expressions/closedEyes/framing 配置；接缝契约在
  `client/src/pack.ts`。
- `client/src/skin/`：页面骨架与样式（Skin/Stage/Composer/panels/
  style/scene/icons）。呈现规则大体与仓库一致（顶边在下巴下方、
  逐句累积、等待时用户气泡 + 输入框「她在想…」
  占位、点缀色发送钮、胶囊外缘焦点高亮、历史记录点重播自动
  关闭面板再播放），一处分歧：她的气泡顶边钉在槽顶（原最大
  显示时的顶边）从上向下展开，不像仓库底边锚定向上长
  （2026-12-28 定：加了尖尾巴后刚开口尾巴离她太远；
  用户气泡仍贴输入框，中间空隙随她长高收窄；同日手机实测反馈
  手机上顶边贴下巴，手机槽高收矮、顶边下移一截），同步时保留。
  DOM/样式是本空间的（无 Tailwind、时段光、
  顶栏头像与三个面板是本空间自己的）。Stage 的气泡长高与泡内
  滚动同步动画是本空间为消除溢出抖动做的，仓库是 scroll-smooth；
  若仓库将来也修了抖动，再评估是否对齐。
- `client/src/core/talk.ts`：对话状态机（发送/轮询/开场判定/逐句
  呈现/回落平静）。逐句呈现与回落节奏与仓库 saySegments/
  scheduleRest 同构，时序常量从 `chat/timing.ts` 引，不再自带
  副本；服务端动作与开场规则是本空间自己的。本空间重新进入
  不逐句重播上一段（全文直达、停留约 2.5 秒转平静，2026-12-28
  定），`timing.ts` 的 REPLAY_MIN_GAP 在本空间已无引用，
  只随共用文件保留原文。
- `client/src/skin/style.ts` 里的 `.chat-person-*` 与 `.expr-fade`
  是 ChatPerson 的样式接缝（expr-fade 对应仓库 theme.css 同名
  规则）；其余样式为皮肤布局，色板在角色包主题里。

## 素材

`client/src/character-pack/faces/` 十张表情 + closed.webp：同一
基准图（neutral）只改面部。某张表情与基准偏离较大时重做：以
基准图为底生成新脸（神态参照旧图），再把面部羽化合成回基准
图，面部以外逐像素与基准一致，800ms 渐变时身体纹丝不动。
