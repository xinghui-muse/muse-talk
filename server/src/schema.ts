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
 * desire_event 上；desire_opening_balance 是事件账的期初快照
 * （存量状态迁移时落下，删存量轮次不影响它，清空聊天记录时
 * 与缓存一并重置为初始账）。只存空间数据库，不进背景同步、
 * 共享记忆，界面不显示。双系统聊天：整份背景
 * 只作按需取段的源（fetchBackground），开场和聊天提示常驻的是
 * 同步时预生成的精简核心（background_core：身份语气/档案要点与
 * 共识要点，background_core_archive_hash 记生成时的档案指纹，
 * 档案改过就失效回落全档案）加背景目录索引（background_index），
 * 近况提要取 shared_memories。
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
export const voiceCache = sqliteTable("voice_cache", {
  textHash: text("text_hash").primaryKey(),
  text: text("text").notNull(),
  blobKey: text("blob_key").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});
