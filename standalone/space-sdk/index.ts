// 独立运行兼容层：空间代码（server/src/actions.ts）对
// @hatch/space-sdk 的服务端接缝。空间里由平台提供同一接口；
// 独立运行时由 standalone/server.ts 组装 Ctx 后调用 handler。
// 空间代码本身不改，覆盖同步时只覆盖底子、这一层不动。

import type { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import { z } from "zod";

export { z };

/** 特权处理描述符：动作经 ctx.executePrivileged 调用本机能力。 */
export interface PrivilegedDescriptor<Req = any, Res = any> {
  name: string;
  request: z.ZodType<Req>;
  response: z.ZodType<Res>;
  timeoutMs?: number;
}

export function definePrivilegedContracts<
  T extends Record<string, Omit<PrivilegedDescriptor, "name">>,
>(defs: T): { [K in keyof T]: PrivilegedDescriptor } {
  const out: Record<string, PrivilegedDescriptor> = {};
  for (const [name, def] of Object.entries(defs)) out[name] = { ...def, name };
  return out as { [K in keyof T]: PrivilegedDescriptor };
}

export function definePrivilegedHandlers<T extends Record<string, PrivilegedDescriptor>>(
  _contracts: T,
  handlers: { [K in keyof T]: (args: any) => Promise<any> },
): { [K in keyof T]: (args: any) => Promise<any> } {
  return handlers;
}

export interface Ctx {
  // drizzle 数据库句柄（独立版 node:sqlite，经 sqlite-proxy 驱动）。
  // 泛型参数是 schema 模块，与空间版同一调用形状：
  // ctx.db<typeof schema>()，含 batch。
  db<T extends Record<string, unknown> = Record<string, unknown>>(): SqliteRemoteDatabase<T>;
  viewer: { isOwner: boolean } | null;
  invalidateQueries(opts: { queryKeys: unknown[][] }): void;
  agent: {
    spawnTask(
      prompt: string,
      opts: { expectsAction: string; allowParallel?: boolean },
    ): Promise<{ ok: boolean }>;
  };
  // 有界结构化判定（决策门判断快段是否含历史断言）：与聊天同
  // 一个 LLM，空间版由平台模型通道实现，独立版用自备 LLM 配置
  // （standalone/server.ts）；schema 是输出契约，返回校验后的值。
  inference: {
    complete<T extends z.ZodType>(
      prompt: string,
      options: { schema: T; timeout_secs?: number; system?: string },
    ): Promise<z.infer<T>>;
  };
  // 二进制存储（逐句语音缓存）：独立版存 data/blobs/ 下，
  // getUrl 给本站 /blobs/ 路径，由 standalone/server.ts 伺服。
  blobs: {
    put(
      key: string,
      bytes: Uint8Array,
      opts?: { contentType?: string },
    ): Promise<void>;
    getUrl(key: string): Promise<string>;
    delete(key: string): Promise<void>;
  };
  // 特权处理派发：独立版直接调 server/src/privileged.ts 的
  // handler（本机能力，如语音合成命令；环境没有就抛错，动作层
  // 把那一句语音当作没有，文字不受影响）。
  executePrivileged<Req, Res>(
    descriptor: PrivilegedDescriptor<Req, Res>,
    args: Req,
  ): Promise<Res>;
}

export interface ActionDef<Req, Res> {
  description: string;
  request: z.ZodType<Req>;
  response: z.ZodType<Res>;
  handler: (ctx: Ctx, args: Req) => Promise<Res>;
  privileged?: PrivilegedDescriptor[];
}

export type ActionsModule = Record<string, ActionDef<any, any>>;

export function defineAction<Req, Res>(
  def: ActionDef<Req, Res>,
): ActionDef<Req, Res> {
  return def;
}
