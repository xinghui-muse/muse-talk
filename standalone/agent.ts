// 独立运行的 agent 接口：ctx.agent.spawnTask 的实现。
// 空间版由 Muse 本人执行任务提示（开场、回复、共享记忆同步），
// 结果通过 saveOpening / saveReply / syncSharedMemory 等动作送回。
// 独立版用自备 LLM 跑工具循环：工具只有 call_action，调用本应用
// 的动作，与空间版 agent 调动作同一形状。任务提示里带常驻核心、
// 背景目录索引、最近对话与要做的事（双系统聊天，需要深入时经
// fetchBackground 按需调取、再补一条气泡）；提示里提到的本机
// 文件路径在独立版不存在，前置说明里明说，读不到的段落跳过、
// 不编造。交付以末条气泡为准：moreComing 为 true 时任务继续。

import { chatComplete, llmConfigured, type ChatMessage, type ChatTool } from "./llm";

export type ActionInvoker = (name: string, args: unknown) => Promise<unknown>;

const MAX_STEPS = 12;

function tools(actionNames: string[]): ChatTool[] {
  return [
    {
      type: "function",
      function: {
        name: "call_action",
        description:
          "调用本应用的一个动作（与空间版 agent 调用动作相同）。开场用 saveOpening 送回，回复用 saveReply 送回（多条气泡带 seq/moreComing，末条 moreComing 为 false），需要核背景用 fetchBackground 调取，决策门核验补条走 saveReply/saveOpening 带 gateSupplement、核完用 finishGateCheck 收尾，值得记住的事用 remember，共享记忆同步用 syncBackgroundFile 与 syncSharedMemory 送回，聊天历史提炼用 saveChatEpisodes 送回概要卡片，不在场留话用 saveProactiveNote 送回（忍住不留带 hold）——都按任务提示里点名的动作与参数形状调用。",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", enum: actionNames },
            args: { type: "object", description: "动作参数对象" },
          },
          required: ["name", "args"],
        },
      },
    },
  ];
}

export async function spawnTask(
  prompt: string,
  opts: { expectsAction: string },
  invoke: ActionInvoker,
  actionNames: string[],
): Promise<{ ok: boolean }> {
  if (!llmConfigured()) {
    // 照实报错：调用方（talk / startOpening）会把这条错误存到
    // 这一轮上，页面明示，不假装角色在想。
    throw new Error(
      "LLM_API_KEY 未配置：独立版的回复需要自备 OpenAI 兼容接口凭据（见 .env.example）",
    );
  }
  const preface = [
    "你正在独立运行版里执行一趟后台任务。工具只有 call_action，任务提示里点名的动作都用它调用。",
    "提示里提到的本机文件路径与记忆文件在独立版不存在：读不到的段落跳过、不编造；背景文件若已随提示送入或经 BACKGROUND_FILE 送入，就以那份为准。",
    `这一趟的交付动作是 ${opts.expectsAction}，调用它送回末条结果（moreComing 为 false）后任务结束；moreComing 为 true 的第一条发完还要继续调取、补条。`,
  ].join("\n");
  const messages: ChatMessage[] = [
    { role: "system", content: preface },
    { role: "user", content: prompt },
  ];
  let delivered = false;
  for (let step = 0; step < MAX_STEPS; step++) {
    const message = await chatComplete(messages, { tools: tools(actionNames) });
    messages.push(message);
    const calls = message.tool_calls ?? [];
    if (!calls.length) break;
    for (const call of calls) {
      let result: string;
      try {
        const args = JSON.parse(call.function.arguments || "{}");
        if (call.function.name === "call_action") {
          const out = await invoke(String(args.name), args.args ?? {});
          // 多条气泡：第一条 moreComing 为 true 时还没交付完，
          // 等调取核完补上末条（moreComing 为 false）才结束。
          if (args.name === opts.expectsAction && !(args.args as { moreComing?: unknown })?.moreComing) {
            delivered = true;
          }
          result = JSON.stringify(out ?? null).slice(0, 60_000);
        } else {
          result = `未知工具 ${call.function.name}`;
        }
      } catch (err) {
        result = `错误：${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: result });
    }
    if (delivered) break;
  }
  return { ok: delivered };
}
