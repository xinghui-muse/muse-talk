# 角色包格式定义

角色包是 muse-talk 空间里唯一放角色专属内容的地方。空间代码只认接缝契约，不写死任何角色；换角色 = 换一个包。你自己的真实角色包是私有的，不进项目仓库；仓库里带的是这份格式定义、一个虚构示例包（`example/`，沈青禾，表情素材齐全，也是仓库默认绑定）和制作指南（`GUIDE.md`）。

## 包的组成

一个角色包分服务端、客户端两半，目录与空间源码对应：

```
server/src/character-pack/     服务端包
  identity.ts                  身份与称呼（唯一出处，客户端包引它）
  archive.ts                   默认角色档案
  copy.ts                      场景时段、提示文案、同步文案
  index.ts                     组装成 ServerCharacterPack
client/src/character-pack/     客户端包
  index.ts                     组装成 ClientCharacterPack
  copy.ts                      界面文案
  theme.ts                     主题色板 CSS
  faces/*.webp                 十种表情 + 闭眼帧
  setting-sheet.webp           设定图（可选）
```

接缝契约在 `server/src/pack.ts` 与 `client/src/pack.ts`（类型定义即格式的权威版本，本文是它的说明）。装包 = 改这两个文件末尾的绑定各一行，指向新包的组装出口。

## 服务端包字段

### identity（CharacterIdentity）

| 字段 | 说明 |
|---|---|
| `id` | 包的稳定标识，小写英文，如 `"qinghe"` |
| `name` | 角色名。档案姓名栏可改，这里是包的默认名 |
| `title` | 空间标题，如「和青禾聊天」 |
| `firstPerson` | 角色自称，如「我」 |
| `userName` | 角色称呼对方的方式，如「你」 |
| `pronoun` | 第三人称代词，如「她」/「他」 |

### defaultArchive（ArchiveSection[]）

默认角色档案：分章（`id`/`title`/`fields`），每章若干字段（`id`/`label`/`text`）。约束：

- 字段 `id` 在各章之间唯一；保存时按 id 对应，缺的字段回落默认。
- 必须有 `name`（姓名）与 `greeting`（开场白）两个字段：页面名字取姓名栏第一段，开场生成失败时用开场白兜底。
- 章节划分自由；示例包沿用 WorldSim 角色档案模板的八章（基本信息/人格内核/关系网络/外在特征/叙事描写/背景/情景/补充）。
- 用户在档案页改过的版本存数据库 settings 表，恢复默认回到包里这一版。包里只放默认版，不放用户改过的版本。

### moments（SceneMoment[]）

一天各时段的场景，按顺序匹配：`from`/`to` 为小时区间（含 from、不含 to；跨午夜 `to` 可超过 24，如 23→29 表示到凌晨5 点），`period` 时段名（如「夜里」），`room` 此刻场景的样子（一句话，进开场/回复提示）。时段划分自由，须覆盖 0–24 点。

### prompt（PromptCopy）

给回复 agent 的提示文案模板。空间代码负责拼装顺序与结构，角色专属说法（场景、性子、作息、与用户的关系等）写在这里。占位符写作 `{{name}}`、`{{title}}` 等，拼装时填充；每个字段可用的占位符见 `server/src/pack.ts` 的注释与示例包。各字段：

- `replyIntro` / `replyScene` / `replyLastSuffix` /`replySceneFallback` — 回复提示开头与场景句
- `archiveIntro` / `archiveIntroOpening` — 档案段引言（回复/开场；常驻核心失效、带全档案时用）
- `coreHeading` / `coreIntro` / `indexHeading` /`backgroundMissing` — 双系统聊天的常驻核心段与背景目录段（核心与索引在共享记忆同步时预生成，整份背景只供按需调取；做法见 `docs/DUAL-SYSTEM-CHAT.md`）
- `memoriesHeading` — 「记得的事」段标题
- `replyTask` / `openingTask` — 逐句送回的任务说明（含动作名与多条气泡参数形状 seq/moreComing，不要改动作名）
- `redirectLine` — 对方让查资料/办事时的指路句
- `openingIntro` / `openingLastSuffix` — 开场提示开头（场景、作息、性子）
- `openingRelationReturning` / `openingRelationFirst` — 重逢/初见开场的写法
- `previousOpeningsHeading` / `previousOpeningsNote` — 上几次开场段

### sync（SyncCopy）

共享记忆同步的文案：`prompt` 是同步任务提示整份模板（占位符 `{{title}}`、`{{name}}`、`{{previous}}`），`backgroundHeader` 是背景文件头，其余四个是相关动作的说明。不用共享记忆的角色也要给这组字段（类型要求），文案可写通用版，见示例包。

### 其余字段

- `fallbackName` / `fallbackGreeting` — 档案姓名/开场白为空时兜底
- `dispatchFailed` — 派任务失败时给用户看的话
- `startOpeningDescription` / `clearHistoryDescription` — 带代词/名字的动作说明（后者占位符 `{{name}}`）
- `voice` — 角色的嗓音：逐句朗读用的音色 id 与语言（`{ id, language }`），部署时定，不写死在空间代码里；填 `null` 表示这个角色不出声（页面只有按钮音效，声音开关照样在）。女声建议用 Mellow Saxophone（示例包即用它）。声音可开可关，选择记住、下次进入默认上次的选择；合成在服务端逐句做并缓存，只合成角色真说过的话，合成不了就只有文字、不阻塞呈现
- `gate` — 决策门触发标准（可选，部署可配）：`{ strictness, standard? }`。`strictness` 三档：`conservative` 保守档（陪聊默认，只有明确的历史事实断言才触发、避免过度触发、拿不准倾向不触发）、`standard` 标准档（明确断言触发，含蓄但带具体旧事内容的也算）、`strict` 严格核验档（讨论/研究类，凡把过去说成事实的都触发、拿不准按含断言判）。`standard` 是部署方填的定性补充标准（一段话，进判定提示，如剧情类按世界设定写明哪些设定事实要核）。不填 `gate` 按保守档。哪一档都不核对对方内心/记忆/意图的推断调侃与态度语气。示例包填的是保守档；选档说明见 `docs/DUAL-SYSTEM-CHAT.md` 决策门节

## 客户端包字段

### faces / closedFace

十种表情素材，键固定为 `neutral, happy, laugh, shy, surprised,sad, angry, thinking, troubled, sleepy`，外加一张闭眼帧`closedFace`。要求：同一张基准图只改面部生成，构图纹丝不动（逐句切换靠平滑渐变，身体动了会穿帮）；webp 格式；文件名带版本号可避开客户端缓存旧图。制作方法见 `GUIDE.md`。

### framing（ChatFraming）

构图参数，跟着基准图实测：

| 字段 | 说明 |
|---|---|
| `aspect` | 素材高宽比（高/宽） |
| `fitHeight` | 半身近景为 true：图高贴满画面、脸心锚定 |
| `faceCenterX` | 脸的中心在图宽的比例（0–1） |
| `anchorX` | 脸心锚到画面宽的比例（0–1） |
| `bandShift` | 微动效 shader 分带上下移，跟着下巴/肩/胸带走 |
| `subjectWindow` | 呼吸/摆动只作用的人物主体窗 `[头中心x, 头半宽, 躯干中心x, 躯干半宽, 发顶y]`（图内比例）：半宽为全强度范围，窗外羽化衰减到零、背景保持静止；按基准图轮廓实测，缺省按居中人物估 |
| `blinkEyes` | 两只眼睛的眨眼遮罩 `[中心x, 中心y, 半径x, 半径y]`（图内比例，只盖眼睑眼球，眉毛在外） |

不用 fitHeight 的竖图构图另有 `widthRatio`/`eyeX`/`eyeY`/`anchorShiftY`，见 `client/src/chat/ChatPerson.tsx` 的类型注释。

### settingSheet

设定图（档案页页首，点开看全图）：`src`/`alt`/`caption`/`openLabel`。没有设定图的角色填 `null`，档案页就不显示这一块。

### copy（ClientCopy）

界面文案：顶栏状态、面板名、等待占位、记忆/档案/设置各节说明、欲望张力状态一节的全部说法（`desireState`：标题、六属性名与含义、三条比较线、阶段名、编辑与调整标记文案）、兜底招呼等。凡带角色名字/代词/场景说法的都在这里；字段清单见`client/src/pack.ts`，示例包给全套可改的文案。

### themeCss

主题色板 CSS 字符串，皮肤样式引用它。必须定义三套时段 token：`.mt`（夜里）、`.mt.scene-evening`（傍晚）、`.mt.scene-day`（白天），每套含 `--text --muted --glass --solid --fill --line--accent --on-accent --bubble --on-bubble --bubble-line--bubble-sheen --bubble-shadow --bubble-drop --shade --light--portrait-filter --base`。另可带角色取景规则：`.chat-person-backdrop` 的 `object-position`（宽屏虚化底图取景）、`.who .avatar img, .reply .face img` 的脸部裁切（`width/aspect-ratio/left/top`）。

### storageKeys / widget

- `storageKeys`：浏览器本地存储键（时段选择、声音开关、语音播过名单、连续对话未说完一轮的存档、「聊过的话」面板的页数与滚动位置、设置里状态一节的展开状态与编辑草稿、输入框未发草稿），按角色区分，避免串话；已上线角色沿用旧键保住已存偏好。
- `widget`：主屏小组件的底色、字色、头像光圈、裁切位置。
