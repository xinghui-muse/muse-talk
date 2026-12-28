// 独立运行兼容层：空间代码（server/src/actions.ts）对
// @hatch/space-sdk 的服务端接缝。空间里由平台提供同一接口；
// 独立运行时由 standalone/server.ts 组装 Ctx 后调用 handler。
// 空间代码本身不改，覆盖同步时只覆盖底子、这一层不动。

import type { BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { z } from "zod";

export { z };

export interface Ctx {
  // drizzle 数据库句柄（独立版 bun:sqlite）。泛型参数是 schema 模块，
  // 与空间版同一调用形状：ctx.db<typeof schema>()。batch 由
  // standalone/server.ts 在运行时补上（bun:sqlite 版 drizzle 没有）。
  db<T extends Record<string, unknown> = Record<string, unknown>>(): BunSQLiteDatabase<T> & {
    batch: (statements: readonly unknown[]) => Promise<unknown[]>;
  };
  viewer: { isOwner: boolean } | null;
  invalidateQueries(opts: { queryKeys: unknown[][] }): void;
  agent: {
    spawnTask(
      prompt: string,
      opts: { expectsAction: string; allowParallel?: boolean },
    ): Promise<{ ok: boolean }>;
  };
}

export interface ActionDef<Req, Res> {
  description: string;
  request: z.ZodType<Req>;
  response: z.ZodType<Res>;
  handler: (ctx: Ctx, args: Req) => Promise<Res>;
}

export type ActionsModule = Record<string, ActionDef<any, any>>;

export function defineAction<Req, Res>(
  def: ActionDef<Req, Res>,
): ActionDef<Req, Res> {
  return def;
}
