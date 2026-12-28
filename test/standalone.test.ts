// 独立运行兼容层测试：SDK shim 形状、模型未配置照实报错、
// agent 未配置照实报错。空间代码本身的行为由空间侧验收，
// 这里只验空间代码之外的这一层。构建后由 node --test 运行。

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { defineAction, z } from "../standalone/space-sdk/index";
import { chatComplete } from "../standalone/llm";
import { spawnTask } from "../standalone/agent";

describe("space-sdk shim", () => {
  test("defineAction 原样返回定义，z 可用", async () => {
    const def = defineAction({
      description: "t",
      request: z.object({ n: z.number() }),
      response: z.object({ ok: z.boolean() }),
      handler: async () => ({ ok: true }),
    });
    assert.deepEqual(def.request.parse({ n: 1 }), { n: 1 });
    assert.throws(() => def.request.parse({ n: "x" }));
  });
});

describe("未配置照实报错", () => {
  test("LLM 没配 key 时报错", async () => {
    const saved = process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      await assert.rejects(
        chatComplete([{ role: "user", content: "hi" }]),
        /LLM_API_KEY/,
      );
    } finally {
      if (saved) process.env.LLM_API_KEY = saved;
    }
  });

  test("agent 没配 key 时报错，不假装派发成功", async () => {
    const saved = process.env.LLM_API_KEY;
    delete process.env.LLM_API_KEY;
    try {
      await assert.rejects(
        spawnTask("prompt", { expectsAction: "saveReply" }, async () => null, [
          "saveReply",
        ]),
        /LLM_API_KEY/,
      );
    } finally {
      if (saved) process.env.LLM_API_KEY = saved;
    }
  });
});
