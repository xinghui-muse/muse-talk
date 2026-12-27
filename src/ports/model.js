// Model port. Default: any OpenAI-compatible chat API (bring your own key).
// No key configured -> a local stand-in so the app still runs and can be
// tried end to end; it says plainly that no model is connected.
export function createModel(creds) {
  if (!creds.apiKey) {
    return {
      configured: false,
      async complete() {
        return JSON.stringify([
          { emotion: "thinking", text: "（还没接上模型，我先在这儿陪你坐着。）" },
          { emotion: "neutral", text: "在 .env 里填上 LLM_API_KEY，我就能真正开口了。" },
        ]);
      },
    };
  }
  return {
    configured: true,
    async complete(prompt) {
      const res = await fetch(`${creds.baseUrl.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${creds.apiKey}` },
        body: JSON.stringify({ model: creds.model, messages: [{ role: "user", content: prompt }] }),
      });
      if (!res.ok) throw new Error(`model request failed: ${res.status}`);
      const data = await res.json();
      return data.choices?.[0]?.message?.content || "";
    },
  };
}
