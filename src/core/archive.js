// Character archive: structured sections/fields, editable in settings,
// restorable to the pack default. The engine reads name/pronoun/language
// from the pack + archive; nothing about a specific character lives here.
export const ARCHIVE_SECTIONS = [
  ["basic", "基本信息", [["title", "档案标题"], ["name", "姓名"], ["gender", "性别"], ["birthday", "生日"], ["intro", "简介"]]],
  ["core", "人格内核", [["personality", "性格"], ["desire", "核心欲望"], ["fear", "核心恐惧"], ["belief", "核心信念"], ["defense", "防御机制"], ["boundaries", "价值底线"], ["reactions", "反应倾向"], ["collapse", "崩溃模式"], ["anchor", "关系锚点"]]],
  ["relations", "关系网络", [["relations", "关系网络"]]],
  ["appearance", "外在特征", [["image", "整体形象"], ["looks", "外貌"], ["abilities", "能力"]]],
  ["narration", "叙事描写视角与重点", [["priority", "描写优先顺序"], ["visual", "固定视觉锚点"], ["senses", "感官锚点"], ["voice", "语气特征"], ["gestures", "动作习惯"], ["pov", "视角限制"]]],
  ["background", "背景", [["life", "生平概要"], ["turning", "关键转折事件"], ["wounds", "未愈合的旧伤"], ["present", "现状处境"], ["fate", "命运层"]]],
  ["scene", "情景与叙事", [["opening-scene", "初始情景"], ["greeting", "开场白"], ["examples", "对话示例"]]],
  ["extra", "补充设定", [["notes", "补充设定"]]],
];

export const FIELD_IDS = ARCHIVE_SECTIONS.flatMap(([, , f]) => f.map(([id]) => id));

// fields: {id: text}. Returns display structure with pack fallbacks filled.
export function presentArchive(fields, pack) {
  const merged = { name: pack.name, ...fields };
  return {
    name: merged.name || pack.name,
    greeting: merged.greeting || "",
    sections: ARCHIVE_SECTIONS.map(([id, title, defs]) => ({
      id, title,
      fields: defs.map(([fid, label]) => ({ id: fid, label, text: merged[fid] || "" })),
    })),
  };
}

export function archiveText(fields, pack) {
  const p = presentArchive(fields, pack);
  return p.sections
    .map((s) => `## ${s.title}\n` + s.fields.filter((f) => f.text).map((f) => `${f.label}：${f.text}`).join("\n"))
    .join("\n\n");
}

// Keep only known fields, cap length; unknown ids are dropped, not stored.
export function sanitizeFields(input) {
  const out = {};
  for (const id of FIELD_IDS) {
    if (typeof input?.[id] === "string") out[id] = input[id].slice(0, 4000);
  }
  return out;
}
