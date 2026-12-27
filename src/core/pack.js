import { readFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// A character pack is one directory: pack.json + archive.json +
// expressions/ (ten emotions + closed). See docs/CREATING-A-PACK.md.
export function loadPack(dir) {
  const pack = JSON.parse(readFileSync(join(dir, "pack.json"), "utf8"));
  const archivePath = join(dir, "archive.json");
  const fields = existsSync(archivePath) ? JSON.parse(readFileSync(archivePath, "utf8")) : {};
  const exprDir = join(dir, "expressions");
  const expressions = {};
  if (existsSync(exprDir)) {
    for (const f of readdirSync(exprDir)) {
      const m = f.match(/^([a-z]+)\.(webp|png|jpg|jpeg)$/i);
      if (m) expressions[m[1].toLowerCase()] = f;
    }
  }
  return {
    name: "TA", pronoun: "ta", language: "简体中文", title: "",
    scene: "", moments: {}, framing: null, accent: "#b3543f",
    ...pack, fields, expressions, dir,
  };
}

export function listPacks(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, "pack.json")))
    .map((d) => d.name);
}
