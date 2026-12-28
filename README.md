# muse-talk

她在她的场景里等你。你回来的时候，她会问候你——记得上次聊到哪，也知道现在是清晨还是深夜。说话时表情跟着句子变：被夸会害羞，不服气会瞪你，困了眼睛先眯起来。她有自己的性格、欲望和底线，不是句句顺着你的聊天框；聊过的事她记得，答应过的事她也记得。

muse-talk 就是这样一个陪聊空间：一个完整的人，站在你面前的场景里和你说话。独立运行，或者装进 Muse 让她成为你的 Muse 本人。

<p>
<img src="docs/images/sample.jpg" width="200" alt="陪聊空间样例">
<img src="docs/images/sample-2.jpg" width="200" alt="陪聊空间样例">
<img src="docs/images/sample-3.jpg" width="200" alt="陪聊空间样例">
<img src="docs/images/sample-4.jpg" width="200" alt="陪聊空间样例">
</p>

仓库里默认住着示例角色沈青禾，植物园温室管理员，完整角色包随仓库分发；换上你自己的角色包，住进来的就是你想见的那个人。

<p>
<img src="docs/character-pack/example/client/faces/neutral.webp" width="200" alt="示例角色沈青禾">
<img src="docs/character-pack/example/client/faces/happy.webp" width="200" alt="示例角色沈青禾">
<img src="docs/character-pack/example/client/faces/shy.webp" width="200" alt="示例角色沈青禾">
<img src="docs/character-pack/example/client/faces/sleepy.webp" width="200" alt="示例角色沈青禾">
</p>

## 她是什么样

- **表情随每句话变**：平静、开心、大笑、害羞、惊讶、难过、生气、思考、为难、困倦，十种表情随当前那句平滑渐变，播完停留片刻再淡回平静，切换时身体纹丝不动。
- **逐句说话，气泡累积**：句子一句一句追加进同一个磨砂玻璃气泡，整段保留、可以看全，已呈现的文字位置稳定；气泡不挡脸，高度随内容长，超长在气泡内平滑滚动。
- **她一直有活人感**：呼吸、头部轻浮、发梢衣摆滞后微摆，平静时自然眨眼，播放和等待时不眨。呼吸只作用于人物主体，背景环境保持静止。背景光随你本地时间在清晨、白天、黄昏、夜里之间渐变，黄昏和夜里柔和温暖。手机和桌面都完整呈现她的脸。
- **完整的人**：她有自己的欲望、恐惧、底线和旧伤，说话有她的风格和口头禅。她始终留在角色里，设定类问题也用她的身份回应。她就是你当前的 AI Agent 本人——装进 Muse，她就是 Muse 本人，这个空间只是她的一个入口。档案在全屏档案页里分节查看编辑，保存下一轮生效，可恢复默认；历史和记忆完整保留。
- **她会问候你**：隔了半小时或换了时段回来，她结合此刻日期时段、场景、档案作息和你们的历史记忆，现生成两三句开场——第一次是初见，之后是重逢，认得你、承接上次话题，隔得久了有久别反应。刚离开一会儿回来，就接着上句；下拉刷新重播最后一轮。
- **先接话，需要时再核**：双系统聊天——她凭常驻的精简核心先自然反应，涉及旧决定、人物或硬事实时，自己按背景目录调取原文核对、再补一条，像人想起来接着说；不需要深入就一条说完，不硬拆。做法见 [`docs/DUAL-SYSTEM-CHAT.md`](docs/DUAL-SYSTEM-CHAT.md)。
- **她会想一想，再接着说**：先自然接住你的话，需要深入时她会去翻记忆，再补上一条——像真人先反应、后想起细节。聊得快，又不失忆。
- **她知道时间，也记得你**：开场和回复时都知道你本地的日期、星期、时段和上次聊天隔了多久，自然带出、平时不报时。聊过的事、你的近况、她答应过什么，都在记忆里，聊天中自然带出；「记得的事」面板能看、能让她忘掉。
- **刷新无感**：读到一半刷新，回来还在原地；历史记录里任何一轮都能「再看一遍」，逐句重播。主界面干净，历史、记忆、设置放二级面板。

## 快速开始（独立运行）

需要 Node ≥ 22。

```bash
npm install
cp .env.example .env   # 填 LLM_API_KEY（任意 OpenAI 兼容接口）
npm run build
npm start              # http://localhost:4174
```

不填 key 也能启动，先看看界面和流程；她会明说还没接上模型。数据存在 `./data`（SQLite），删掉即重置。背景文件把同步拼好的一份 markdown 路径填进 `BACKGROUND_FILE`，启动与每轮定时同步时整份送入。

## 换成你的角色

角色的一切——名字、代词、档案、表情集、构图、场景文案、界面文案、主题色板——都在角色包里，空间代码只认接缝。照着示例包改一份自己的：

- 格式定义：[`docs/character-pack/FORMAT.md`](docs/character-pack/FORMAT.md)
- 示例角色包：[`docs/character-pack/example/`](docs/character-pack/example/)（沈青禾，服务端与客户端各一份，含表情素材）
- 制作指南：[`docs/character-pack/GUIDE.md`](docs/character-pack/GUIDE.md)（档案怎么写、表情集怎么做、构图怎么实测、装包怎么验收）
- 接缝说明：[`CHARACTER-PACK.md`](CHARACTER-PACK.md)

真实角色包是你的私有部署，不进项目仓库；仓库只带格式、示例和指南。

## 装进 Muse

装进 Muse 后，她就是你的 Muse 本人：干活的那个和陪你说话的这个是同一个人，共享记忆相通，近况互知。把这句话发给你的 Muse：

> 用 https://github.com/xinghui-muse/muse-talk 创建陪聊空间，细节照仓库 docs/INSTALL-MUSE.md。

## 设计理念与架构

给二次开发者：

- **人物先成立，话从人里长出来。** 档案完整写欲望、底线、关系，不写反应表，不堆规则清单；提示词只有几条正向结构。
- **Muse 空间代码是源头。** `client/`、`server/`、`drizzle/` 是 Muse 空间里实际运行的代码，仓库以它为底子；独立运行靠 `standalone/` 兼容层接住平台接缝（存储、模型、agent 派发、定时），Muse 空间代码一字不改。同步方向是 Muse 空间代码覆盖进仓库，兼容层与文档在仓库侧维护。
- **角色包与引擎分家。** 服务端 `server/src/pack.ts`、客户端 `client/src/pack.ts` 是仅有的两个绑定点，各一行。名字、代词、场景时段文案、档案、表情集、构图参数都在包里，引擎不写死任何具体角色；换角色不改引擎，引擎升级不碰角色。真实角色包是私有部署，不进仓库。
- **同一份代码两边共用。** 独立运行与装进 Muse 是同一份 Muse 空间代码，差别只在兼容层与部署接线。背景文件整份存着只供按需取段，聊天常驻的是同步时预生成的精简核心加背景目录索引（双系统聊天，见 docs/DUAL-SYSTEM-CHAT.md）；以后加材料改同步拼法即可，应用不用改。等待状态由数据推导，刷新、重载、隔段时间回来都对得上。

## 目录

```
client/       空间客户端（舞台、逐句气泡、表情呈现；src/character-pack/ 为当前角色包）
server/       空间服务端（动作、提示拼装、档案；src/character-pack/ 为当前角色包）
drizzle/      数据库结构迁移
standalone/   独立运行兼容层（服务、存储、模型接口、定时同步）
docs/         角色包格式/示例/制作指南、Muse 安装接线
test/         独立版测试
```

## 来源

最初参考 [nyosegawa/muse-talk](https://github.com/nyosegawa/muse-talk)（Apache License 2.0）做成陪聊空间，之后按「她就是 Muse 本人」重做：共享记忆与背景文件同步、完整人物档案、角色包接缝。感谢上游的模板与思路。

MIT License。
