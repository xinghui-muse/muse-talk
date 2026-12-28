// 独立运行兼容层：空间客户端对 @hatch/space-sdk/client 的接缝。
// createActionClient 与空间版同一线协议：POST ./actions {action, args}，
// 返回动作的 response。spaceQueryClient 是普通 react-query 客户端；
// SafeAreaTopScrim 在独立版退化为顶部安全区占位。

import { QueryClient } from "@tanstack/react-query";
import type { CSSProperties } from "react";

export const spaceQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1 } },
});

type ActionMap = Record<
  string,
  { request: { _output: unknown }; response: { _output: unknown } }
>;

export type ApiRequest<A, K extends keyof A> =
  A[K] extends { request: { _output: infer R } } ? R : never;
export type ApiResponse<A, K extends keyof A> =
  A[K] extends { response: { _output: infer R } } ? R : never;

export function createActionClient<A extends ActionMap>(): {
  [K in keyof A]: (args: ApiRequest<A, K>) => Promise<ApiResponse<A, K>>;
} {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        return async (args: unknown) => {
          const res = await fetch("./actions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: prop, args: args ?? {} }),
          });
          const data = (await res.json().catch(() => null)) as
            | { ok: true; result: unknown }
            | { ok: false; error: string }
            | null;
          if (!res.ok || !data || !data.ok) {
            throw new Error(
              data && !data.ok ? data.error : `action ${prop} failed (${res.status})`,
            );
          }
          return data.result;
        };
      },
    },
  ) as any;
}

export function SafeAreaTopScrim({
  backgroundColor,
}: {
  backgroundColor?: string;
}) {
  const style: CSSProperties = {
    position: "fixed",
    top: 0,
    left: 0,
    right: 0,
    height: "env(safe-area-inset-top, 0px)",
    background: backgroundColor ?? "transparent",
    zIndex: 50,
    pointerEvents: "none",
  };
  return <div style={style} aria-hidden="true" />;
}
