// 独立运行的模型接口：OpenAI 兼容 chat completions。
// 凭据走环境变量（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）。
// 没配 LLM_API_KEY 时照实报错，不装有模型——页面上会看到
// 这条错误，而不是一句假回复。

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

export interface ChatTool {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export function llmConfigured(): boolean {
  return Boolean(process.env.LLM_API_KEY);
}

export async function chatComplete(
  messages: ChatMessage[],
  opts: { tools?: ChatTool[]; timeoutMs?: number } = {},
): Promise<ChatMessage> {
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey) {
    throw new Error(
      "LLM_API_KEY 未配置：独立版的回复需要自备 OpenAI 兼容接口凭据（见 .env.example）",
    );
  }
  const base = (process.env.LLM_BASE_URL || "https://api.deepseek.com/v1").replace(/\/$/, "");
  const model = process.env.LLM_MODEL || "deepseek-chat";
  const res = await fetch(`${base}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      ...(opts.tools?.length ? { tools: opts.tools } : {}),
    }),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 180_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`LLM 接口 ${res.status}: ${text.slice(0, 300)}`);
  }
  const data = (await res.json()) as {
    choices?: Array<{ message?: ChatMessage }>;
  };
  const message = data.choices?.[0]?.message;
  if (!message) throw new Error("LLM 接口没有返回 message");
  return message;
}
