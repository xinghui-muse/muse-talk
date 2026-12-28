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
  // [{ emotion, text }] 的 JSON，一句一个元素，来自 saveReply。
  segments: text("segments"),
  repliedAt: integer("replied_at", { mode: "timestamp_ms" }),
  error: text("error"),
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
  repliedAt: integer("replied_at", { mode: "timestamp_ms" }),
  error: text("error"),
});

/** 角色记住的关于用户的事，由 agent 通过 remember 写入。 */
export const memories = sqliteTable("memories", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  text: text("text").notNull(),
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
 * 文件，background_file_synced_at 是上次同步时刻；空间只存这一
 * 份、整份进上下文，不认识里面有哪些节，加材料改同步即可）。
 * 旧键 sync_bundle / memory_file 只在还没有 background_file 时被
 * 读出来拼成一份用，下一次同步落存时清掉。背景文件和
 * shared_memories 的近况提炼并存，开场和聊天提示都带。
 */
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});
