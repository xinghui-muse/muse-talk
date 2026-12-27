import { createServer } from "node:http";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCredentials } from "./ports/credentials.js";
import { openStorage } from "./ports/storage.js";
import { createModel } from "./ports/model.js";
import { every } from "./ports/scheduler.js";
import { loadPack, listPacks } from "./core/pack.js";
import { presentArchive, sanitizeFields } from "./core/archive.js";
import { daypart, openingDue } from "./core/opening.js";
import { replyPrompt, openingPrompt, parseSegments } from "./core/prompt.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const creds = loadCredentials(process.env, join(root, ".env"));
const dataDir = join(root, "data");
const storage = openStorage(join(dataDir, "companion.db"));
const model = createModel(creds);

// Pack resolution: COMPANION_PACK env > wizard-created pack in data/ > template.
function currentPack() {
  const wanted = creds.pack || storage.getSetting("pack");
  for (const base of [join(dataDir, "packs"), join(root, "packs"), join(root, "packs", "private")]) {
    if (wanted && existsSync(join(base, wanted, "pack.json"))) return loadPack(join(base, wanted));
  }
  return loadPack(join(root, "packs", "template"));
}
const fields = () => storage.getArchiveOverride() || currentPack().fields;
const ctx = (extra = {}) => {
  const pack = currentPack();
  return {
    pack, fields: fields(), part: daypart(), now: Date.now(),
    background: storage.getBackground(),
    shared: storage.listShared().map((s) => s.text),
    memories: storage.listMemories().map((m) => m.text),
    ...extra,
  };
};

const json = (res, code, body) => { res.writeHead(code, { "content-type": "application/json; charset=utf-8" }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { resolve({}); } }); });
const MIME = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".json": "application/json" };

async function handle(req, res) {
  const url = new URL(req.url, "http://localhost");
  const pack = currentPack();
  try {
    if (url.pathname === "/api/state") {
      const turns = storage.recentTurns();
      const last = turns.at(-1);
      const due = openingDue({ lastInteractionAt: last?.at, lastDaypart: storage.getSetting("lastDaypart") });
      return json(res, 200, {
        pack: { name: fields().name || pack.name, pronoun: pack.pronoun, language: pack.language, title: pack.title, accent: pack.accent, framing: pack.framing, expressions: Object.keys(pack.expressions), configured: Boolean(storage.getSetting("pack") || creds.pack), modelConfigured: model.configured },
        turns, openingDue: due, daypart: daypart(),
      });
    }
    if (url.pathname === "/api/opening" && req.method === "POST") {
      const turns = storage.recentTurns();
      const segs = parseSegments(await model.complete(openingPrompt(ctx({ lastInteractionAt: turns.at(-1)?.at }))));
      const turn = storage.addTurn("companion", segs);
      storage.setSetting("lastDaypart", daypart());
      return json(res, 200, { turn });
    }
    if (url.pathname === "/api/talk" && req.method === "POST") {
      const { text } = await readBody(req);
      if (!text?.trim()) return json(res, 400, { error: "empty" });
      storage.addTurn("user", [{ emotion: "neutral", text: text.trim() }]);
      const history = storage.recentTurns(30).map((t) => ({ role: t.role, text: t.text }));
      const segs = parseSegments(await model.complete(replyPrompt(ctx({ history, userText: text.trim() }))));
      const turn = storage.addTurn("companion", segs);
      storage.setSetting("lastDaypart", daypart());
      return json(res, 200, { turn });
    }
    if (url.pathname === "/api/archive" && req.method === "GET")
      return json(res, 200, { ...presentArchive(fields(), pack), isDefault: !storage.getArchiveOverride() });
    if (url.pathname === "/api/archive" && req.method === "POST") {
      const body = await readBody(req);
      if (body.reset) storage.setArchiveOverride(null);
      else storage.setArchiveOverride({ ...fields(), ...sanitizeFields(body.fields || {}) });
      return json(res, 200, { ...presentArchive(fields(), pack), isDefault: !storage.getArchiveOverride() });
    }
    if (url.pathname === "/api/memories" && req.method === "GET")
      return json(res, 200, { memories: storage.listMemories(), shared: storage.listShared(), backgroundAt: storage.getSetting("backgroundAt") });
    if (url.pathname === "/api/memories" && req.method === "POST") {
      const { text, forgetId } = await readBody(req);
      if (forgetId) storage.forgetMemory(forgetId);
      else if (text?.trim()) storage.addMemory(text.trim());
      return json(res, 200, { memories: storage.listMemories() });
    }
    // Adapter sync entry: whole background file + shared snapshot replace.
    if (url.pathname === "/api/sync" && req.method === "POST") {
      const { background, shared } = await readBody(req);
      if (typeof background === "string") storage.setBackground(background);
      if (Array.isArray(shared)) storage.replaceShared(shared);
      return json(res, 200, { ok: true });
    }
    // First-run wizard: draft an archive from the user's own Muse identity
    // notes, confirm, save as a local pack. Expressions can be uploaded
    // afterwards; without them the default layer (gradient + name) shows.
    if (url.pathname === "/api/wizard/draft" && req.method === "POST") {
      const { name, pronoun, language, identity, appearance } = await readBody(req);
      const prompt = `根据下面这份使用者自己的 Muse 身份/性格/记忆材料，为一个陪聊角色起草完整档案。名字：${name || "（从材料里取）"}。外形描述：${appearance || "（材料里有就用）"}。材料：\n${identity || ""}\n只输出 JSON 对象，键为档案字段 id（intro, personality, desire, fear, belief, defense, boundaries, reactions, collapse, anchor, relations, image, looks, abilities, voice, gestures, life, turning, wounds, present, fate, opening-scene, greeting, examples, notes），值是${language || "简体中文"}文本。档案写欲望、底线和关系，不写反应表。`;
      let draft = {};
      try { draft = JSON.parse((await model.complete(prompt)).match(/\{[\s\S]*\}/)?.[0] || "{}"); } catch { draft = {}; }
      return json(res, 200, { draft: sanitizeFields({ name, ...draft }) });
    }
    if (url.pathname === "/api/wizard/save" && req.method === "POST") {
      const { name, pronoun, language, title, scene, accent, fields: draft } = await readBody(req);
      const slug = "mine";
      const dir = join(dataDir, "packs", slug);
      mkdirSync(join(dir, "expressions"), { recursive: true });
      writeFileSync(join(dir, "pack.json"), JSON.stringify({ name: name || "TA", pronoun: pronoun || "ta", language: language || "简体中文", title: title || "", scene: scene || "", moments: {}, framing: null, accent: accent || "#b3543f" }, null, 2));
      writeFileSync(join(dir, "archive.json"), JSON.stringify(sanitizeFields(draft || {}), null, 2));
      storage.setSetting("pack", slug);
      storage.setArchiveOverride(null);
      return json(res, 200, { ok: true, pack: slug });
    }
    if (url.pathname === "/api/wizard/expression" && req.method === "POST") {
      const { emotion, dataUrl } = await readBody(req);
      const m = String(dataUrl || "").match(/^data:image\/(webp|png|jpeg);base64,(.+)$/);
      if (!m || !/^[a-z]+$/.test(emotion || "")) return json(res, 400, { error: "bad image" });
      const dir = join(dataDir, "packs", storage.getSetting("pack") || "mine", "expressions");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${emotion}.${m[1] === "jpeg" ? "jpg" : m[1]}`), Buffer.from(m[2], "base64"));
      return json(res, 200, { ok: true });
    }
    if (url.pathname.startsWith("/expressions/")) {
      const file = pack.expressions[url.pathname.split("/")[2]?.replace(/\..*$/, "")];
      if (file) { res.writeHead(200, { "content-type": MIME[extname(file)] || "application/octet-stream" }); return res.end(readFileSync(join(pack.dir, "expressions", file))); }
      res.writeHead(404); return res.end();
    }
    const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
    const path = join(root, "web", file);
    if (existsSync(path) && !file.includes("..")) { res.writeHead(200, { "content-type": MIME[extname(path)] || "text/plain" }); return res.end(readFileSync(path)); }
    res.writeHead(404); res.end("not found");
  } catch (e) { json(res, 500, { error: String(e.message || e) }); }
}

// Scheduled shared-memory refresh is adapter-driven; standalone keeps a
// heartbeat hook so an adapter can register its sync here.
every(30 * 60 * 1000, async () => {});

createServer(handle).listen(creds.port, () => {
  console.log(`muse-talk on http://localhost:${creds.port} (pack: ${currentPack().name}, model: ${model.configured ? creds.model : "not configured"})`);
});
