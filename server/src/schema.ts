import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * 一轮对话：用户说的话，以及角色的回复（到了之后）。
 * kind 为 opening 的是角色进入时先开口的开场——也是正式一轮，
 * userText 为空，openingId 指回 openings 里那次开场（防重复记）。
 */
export const turns = sqliteTable("turns", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull().default("turn"),
  openingId: integer("opening_id"),
  userText: text("user_text").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  // spawnTask 接下任务后为 1。
  dispatched: integer("dispatched").notNull().default(0),
  // [{ emotion, text }] 的 JSON，一句一个元素，来自 saveReply；
  // 多条气泡时是全部气泡按 seq 拼平的全文（历史/搜索用）。
  segments: text("segments"),
  // 多条气泡协议：[{ seq, moreComing, segments }] 的 JSON，同一轮
  // 先轻量回复一条、需要深入时再补一条；旧记录为 null（单条）。
  bubbles: text("bubbles"),
  // 最后一号气泡说后面还有补条时为 1，页面等待态保持到末条或超时。
  moreComing: integer("more_coming").notNull().default(0),
  repliedAt: integer("replied_at", { mode: "timestamp_ms" }),
  error: text("error"),
  // 欲望张力结算事件（JSON，见 desire.ts DesireEvent）：正式回复
  // 末条气泡结算时落在本轮上；开场轮镜像 openings 里同一笔
  // （key 同为 opening:<id>，重放按 key 去重）。删轮删事件并
  // 重放剩余流水回退账目与感受。短应答不结算、为 null。
  desireEvent: text("desire_event"),
  // 主动留话（kind 为 note，设计：muse-talk 仓库
  // docs/PROACTIVE-CHAT.md）：不在场时她留的话，复用轮次记录
  // 进聊天历史。threadId 是所属留话串（串里第一条的 id），
  // readAt 是他翻到这一条读过的时刻，closedAt 是整串闭合
  // （读完或他回话）的时刻、串里每条同值，noteEmotion 是留
  // 话时她停在的表情（末句的表情，翻页时切回那一刻）。普通
  // 轮次与开场轮这四列为 null。留话与心跳结算不算互动，不刷
  // 新「距上次互动」；不在场结算的账本条目存 settings 的
  // absence_events（条目带 noteTurnId 指回留话，删留话级联
  // 清对应条目并重放，与删开场同口径）。
  threadId: integer("thread_id"),
  readAt: integer("read_at", { mode: "timestamp_ms" }),
  closedAt: integer("closed_at", { mode: "timestamp_ms" }),
  noteEmotion: text("note_emotion"),
  // 决策门判定记录（JSON 数组，见 talk.ts GateCheck）：每条正式
  // 回复末条气泡一笔——自判调取、决策门触发/未触发/失败、判出
  // 的历史断言要点与核验结果（用户发新一轮作废的记 expired
  // 留痕）。判定/核验后台跑、不占界面思考态。只供日后统计
  // 触发率与漏判，界面不显示；删轮/清空随轮次一并清。
  gateChecks: text("gate_checks"),
});

/** 一次进入空间时角色先开口的开场：按进入时的本地时间现生成。 */
export const openings = sqliteTable("openings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  localHour: integer("local_hour").notNull(),
  localMinute: integer("local_minute").notNull(),
  timezone: text("timezone"),
  dispatched: integer("dispatched").notNull().default(0),
  segments: text("segments"),
  // 开场同样走多条气泡协议（seq/moreComing），见 turns.bubbles。
  bubbles: text("bubbles"),
  moreComing: integer("more_coming").notNull().default(0),
  repliedAt: integer("replied_at", { mode: "timestamp_ms" }),
  error: text("error"),
  // 欲望张力结算事件（JSON，见 desire.ts DesireEvent）：开场
  // 末条气泡结算时落在这里，并镜像到 turns 里的开场轮。
  desireEvent: text("desire_event"),
  // 决策门判定记录（JSON 数组，见 turns.gate_checks）：开场含
  // 历史断言同样过门，记录落在这里（开场轮镜像不重复记）。
  gateChecks: text("gate_checks"),
  // 开场真正开始呈现的时刻（markOpeningPlayed 落）。有未读
  // 留话时开场照常生成、排队等留话气泡渐隐完才播放：生成完
  // 还没播（played_at 为空）刷新回来恢复排队、不重复生成；
  // 已经播过（played_at 有值）留话串不再信件式呈现，舞台回
  // 到她的最后一句话。普通开场播放开始时同样落这一笔。
  playedAt: integer("played_at", { mode: "timestamp_ms" }),
});

/**
 * 角色记住的关于用户的事，由 agent 通过 remember 写入。turnId
 * 记这件事是从哪一轮对话里记住的：在「聊过的话」里删掉那条
 * 用户文字时，源自它的记忆一并删掉，不留引用。旧记录没有
 * turnId，删除时按原文逐字引用清理。
 */
export const memories = sqliteTable("memories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  text: text("text").notNull(),
  turnId: integer("turn_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 和 Muse 共享的近况（角色包的同步功能）：Muse 定期把用户的
 * 近况、正在做的事、其他空间的进展同步进来（完整快照，整表替换，
 * topic 是同一件事的稳定标识），角色开场和聊天时自然带出来。
 * 和聊天里记住的事（memories）分开存：近况会过期、会被新进展覆盖，
 * 聊天记忆是角色和用户之间自己的事。
 */
export const sharedMemories = sqliteTable("shared_memories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  topic: text("topic").notNull().unique(),
  text: text("text").notNull(),
  // 同步时给的顺序，就是角色带出来时的优先顺序。
  sortOrder: integer("sort_order").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 键值存储：编辑过的角色档案（key 为 archive，值是字段 JSON）、共享
 * 近况的同步状态（shared_synced_at / shared_sync_requested_at），
 * 以及背景文件（background_file 是同步时拼成的单独一份 Markdown
 * 文件，background_file_synced_at 是上次内容变化落存的时刻，
 * background_file_hash 是全文 SHA-256，相同内容送进来直接短路；
 * 空间只存这一份，不认识里面有哪些节，加材料改同步即可）。
 * 旧键 sync_bundle / memory_file 只在还没有 background_file 时被
 * 读出来拼成一份用，下一次同步落存时清掉。欲望张力系统状态也在
 * 这里（desire_state 一份 JSON，见 server/src/desire.ts）：它
 * 只是事件账最后一笔快照的缓存，流水本体记在每轮/开场记录的
 * desire_event 上、手动调整条目记在 desire_adjustments 表；
 * desire_opening_balance 是事件账的期初快照
 * （存量状态迁移时落下，删存量轮次不影响它，清空聊天记录时
 * 与缓存一并重置为初始账）。只存空间数据库，不进背景同步、
 * 共享记忆；设置面板可查看与编辑六属性。双系统聊天：整份背景
 * 只作按需取段的源（fetchBackground），开场和聊天提示常驻的是
 * 同步时预生成的精简核心（background_core：身份语气/档案要点与
 * 共识要点，background_core_archive_hash 记生成时的档案指纹，
 * 档案改过就失效回落全档案）加背景目录索引（background_index），
 * 近况提要取 shared_memories。聊天历史概要的簿记也在 settings：
 * episode_watermark_turn_id（已提炼到的轮次，水位线之后的轮次
 * 常驻注入原文）、episode_last_job_date（上次提炼的对方本地
 * 日期，每天至多一趟的日期门）、episode_job_running_at（正在
 * 跑的提炼派发时刻）、episode_timezone（提炼与索引按它切日/月）。
 * 主动留话的心跳状态也在 settings（proactive_state 一份 JSON：
 * 上次心跳/唤起/留言、每日唤起计数、读过没回的冷却、他最后
 * 进门的时刻与时区，见 server/src/proactive.ts），不在场结算
 * 的账本条目存 absence_events（JSON 数组，与每轮流水同一本
 * 账重放）。
 */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/**
 * 逐句语音缓存：一句角色说过的话合成一次，音频存 blobs，这里记
 * 文本指纹（音色+语言+文本的 SHA-256）到 blob 键的对应。开场、
 * 回复、重播同一句时直接取缓存，不再合成；声音开关的偏好存
 * settings 的 sound_enabled，下次进入默认上次的选择。
 */
/**
 * 聊天历史概要卡片（设计：仓库 docs/CHAT-HISTORY-INDEX.md）：
 * 昨天以前的聊天按天提炼成一张卡（轮次太少的日子合并相邻几天），
 * 卡片一行索引常驻提示词，原文仍在 turns 里整份存档，概要只是
 * 指向原文的指针（from/to_turn_id）。level 0 是天卡；更旧的天卡
 * 按月滚动合并成 level 1 月卡、月卡再按年合并成 level 2 年卡，
 * 子卡不删、parent_id 指回父卡，调取父卡能展开到子卡。status
 * 为 stale 表示源头已变（删过轮次）、待下一趟每日提炼重建，
 * 不进索引、概要不外露，删掉的话不借概要留在她的意识里。
 * source_hash 是覆盖轮次原文的指纹，幂等与失效判断。水位线
 * episode_watermark_turn_id、上次提炼日期 episode_last_job_date
 * 等簿记存 settings。卡片只存空间数据库，不进背景同步与共享
 * 近况，界面不显示。
 */
export const chatEpisodes = sqliteTable("chat_episodes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fromTurnId: integer("from_turn_id").notNull(),
  toTurnId: integer("to_turn_id").notNull(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  endedAt: integer("ended_at", { mode: "timestamp_ms" }).notNull(),
  title: text("title").notNull(),
  summary: text("summary").notNull(),
  /** 检索词 JSON 数组（人名、项目、物件）。 */
  keywords: text("keywords").notNull().default("[]"),
  /** 悬着的事、答应过的事 JSON 数组，可空。 */
  openThreads: text("open_threads").notNull().default("[]"),
  status: text("status", { enum: ["ready", "stale"] }).notNull().default("ready"),
  sourceHash: text("source_hash").notNull(),
  level: integer("level").notNull().default(0),
  parentId: integer("parent_id"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
});

/**
 * 欲望张力手动调整条目（设计：docs/DESIRE-TENSION.md 六属性
 * 与查看编辑一节）：主人在设置里把六属性定到目标值时落一笔，不是
 * 聊天轮次——不进提示词常驻原文、概要提炼、关键词搜索与背
 * 景同步，她只感受到状态变了。changes 是改了哪几项的
 * { 属性: { from, to } } JSON（to 是调到多少的绝对值），
 * snapshot 是调整后六属性与冷却期状态的 JSON。重放时与每
 * 轮结算流水按时刻同一时间线合并：删它之前的轮次定值不
 * 飘，删条目本身重放回退。清空聊天记录时一并清、账回初始；
 * 只清记住的事/共享近况不动它。「聊过的话」按时间插安静标
 * 记条目，旁边可删。
 */
export const desireAdjustments = sqliteTable("desire_adjustments", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  changes: text("changes").notNull(),
  snapshot: text("snapshot").notNull(),
});

export const voiceCache = sqliteTable("voice_cache", {
  textHash: text("text_hash").primaryKey(),
  text: text("text").notNull(),
  blobKey: text("blob_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});
