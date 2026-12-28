// 角色档案的通用逻辑：默认档案在角色包里（character-pack/archive.ts），
// 用户改过的版本存在 settings 表（key=archive），这里负责把保存过的
// 字段值盖到默认档案上、解析、渲染成给回复 agent 的文本。本文件不认
// 具体角色，只认 pack.ts 的接缝。
import { pack, type ArchiveSection, type ArchiveValues } from "./pack";

export type { ArchiveField, ArchiveSection, ArchiveValues } from "./pack";

/** 当前角色包的默认档案。 */
export const DEFAULT_ARCHIVE: ArchiveSection[] = pack.defaultArchive;

/** 默认档案的字段值表。 */
export function defaultArchiveValues(): ArchiveValues {
  const values: ArchiveValues = {};
  for (const section of DEFAULT_ARCHIVE) {
    for (const field of section.fields) values[field.id] = field.text;
  }
  return values;
}

/** 把保存过的字段值盖到默认档案上，得到当前生效的档案。 */
export function mergeArchive(saved: ArchiveValues | null): ArchiveSection[] {
  if (!saved) return DEFAULT_ARCHIVE;
  return DEFAULT_ARCHIVE.map((section) => ({
    ...section,
    fields: section.fields.map((field) => {
      const text = saved[field.id];
      return { ...field, text: typeof text === "string" ? text : field.text };
    }),
  }));
}

export function parseArchiveValues(json: string | null | undefined): ArchiveValues | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const values: ArchiveValues = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") values[key] = value;
    }
    return values;
  } catch {
    return null;
  }
}

function fieldText(sections: ArchiveSection[], id: string): string {
  for (const section of sections) {
    const field = section.fields.find((f) => f.id === id);
    if (field) return field.text.trim();
  }
  return "";
}

/** 档案里的名字（取姓名栏第一段），页面和提示都用它。 */
export function archiveName(sections: ArchiveSection[]): string {
  const raw = fieldText(sections, "name");
  const name = raw.split(/[（(\s]/)[0]?.trim();
  return name || pack.fallbackName;
}

/** 档案里的开场白，气泡空着时显示。 */
export function archiveGreeting(sections: ArchiveSection[]): string {
  return fieldText(sections, "greeting") || pack.fallbackGreeting;
}

/** 把档案渲染成给回复 agent 的文本，章节和字段都带标题。 */
export function renderArchive(sections: ArchiveSection[]): string {
  return sections
    .map((section) => {
      const fields = section.fields
        .filter((field) => field.text.trim().length > 0)
        .map((field) =>
          field.label === section.title ? field.text.trim() : `### ${field.label}\n${field.text.trim()}`,
        )
        .join("\n\n");
      return `## ${section.title}\n${fields}`;
    })
    .join("\n\n");
}
