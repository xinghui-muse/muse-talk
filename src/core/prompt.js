import { archiveText } from "./archive.js";
import { EMOTIONS } from "./timing.js";
import { gapPhrase } from "./opening.js";

// Prompt assembly. Everything character-specific comes from the pack and
// archive; the engine only supplies structure. Few, positive rules: the
// person is established by the archive, words grow from the person.
export function momentText(pack, part) {
  return pack.moments?.[part] || pack.scene || "";
}

function base({ pack, fields, background, shared, memories, now }) {
  const d = new Date(now);
  const lines = [
    `你是${fields.name || pack.name}。下面是你的角色档案，你就是档案里的这个人。`,
    "",
    archiveText(fields, pack),
  ];
  if (background) lines.push("", "## 你知道的近况与背景", background);
  if (shared?.length) lines.push("", "## 对方最近在做的事", ...shared.map((s) => `- ${s}`));
  if (memories?.length) lines.push("", "## 你记住的事", ...memories.map((m) => `- ${m}`));
  lines.push(
    "",
    `现在是 ${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}。`,
    `用${pack.language || "简体中文"}说话。以你自己的口吻自然说话，话从你的性子、欲望和此刻的场景里长出来。`,
    `回复拆成一句一个 segment，JSON 数组：[{"emotion":"neutral","text":"…"}]，emotion 取 ${EMOTIONS.join("、")} 之一，与这一句的神态对应。只输出 JSON 数组。`,
  );
  return lines.join("\n");
}

export function replyPrompt(ctx) {
  const history = ctx.history.map((t) => `${t.role === "user" ? "对方" : "你"}：${t.text}`).join("\n");
  return [
    base(ctx),
    "",
    `场景：${momentText(ctx.pack, ctx.part)}`,
    history ? `\n## 最近的对话\n${history}` : "",
    `\n对方说：${ctx.userText}`,
  ].join("\n");
}

export function openingPrompt(ctx) {
  return [
    base(ctx),
    "",
    `场景：${momentText(ctx.pack, ctx.part)}`,
    `${gapPhrase(ctx.lastInteractionAt, ctx.now)}。你先开口：2–3 句，贴合你的身份、此刻时段和你们的关系。第一次见面是迎接，回来是重逢，自然带出记得的事。`,
  ].join("\n");
}

// Shared-memory sync instruction. The file list is injected by the adapter
// (Muse adapter supplies its defaults); the core knows no local paths
// and no one's name.
export function syncPrompt({ pack, sources }) {
  return [
    `把使用者的近况同步给${pack.name}：正在做的事、其他空间/项目的进展、答应过谁什么。`,
    sources?.length ? `材料来源（适配层注入）：\n${sources.map((s) => `- ${s}`).join("\n")}` : "材料由适配层提供。",
    "输出完整快照（整份替换上一份），按重要程度排序，每条 {topic, text}，topic 是同一件事的稳定标识。",
  ].join("\n");
}

// Parse model output into segments; tolerant of fences and plain text.
export function parseSegments(raw) {
  const text = String(raw || "").trim();
  const json = text.match(/\[[\s\S]*\]/)?.[0];
  if (json) {
    try {
      const arr = JSON.parse(json);
      const segs = arr
        .filter((s) => s && typeof s.text === "string" && s.text.trim())
        .map((s) => ({ emotion: EMOTIONS.includes(s.emotion) ? s.emotion : "neutral", text: s.text.trim() }));
      if (segs.length) return segs;
    } catch { /* fall through */ }
  }
  return text ? [{ emotion: "neutral", text }] : [];
}
