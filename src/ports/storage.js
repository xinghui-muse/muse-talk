// Storage port. Default implementation: SQLite via node:sqlite (zero deps).
// An adapter (e.g. a Muse space) swaps this for its platform database;
// the core only sees this interface.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export function openStorage(path) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (id INTEGER PRIMARY KEY, role TEXT, segments TEXT, text TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY, text TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS shared (topic TEXT PRIMARY KEY, text TEXT, at INTEGER);
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
  `);
  const get = (k) => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value ?? null;
  const set = (k, v) => db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, v);
  return {
    addTurn(role, segments) {
      const text = segments.map((s) => s.text).join("");
      const r = db.prepare("INSERT INTO turns(role,segments,text,at) VALUES(?,?,?,?)").run(role, JSON.stringify(segments), text, Date.now());
      return { id: Number(r.lastInsertRowid), role, segments, text, at: Date.now() };
    },
    recentTurns(limit = 50) {
      return db.prepare("SELECT * FROM turns ORDER BY id DESC LIMIT ?").all(limit).reverse()
        .map((t) => ({ ...t, segments: JSON.parse(t.segments) }));
    },
    clearTurns() { db.exec("DELETE FROM turns"); },
    addMemory(text) { db.prepare("INSERT INTO memories(text,at) VALUES(?,?)").run(text, Date.now()); },
    listMemories() { return db.prepare("SELECT * FROM memories ORDER BY id").all(); },
    forgetMemory(id) { db.prepare("DELETE FROM memories WHERE id=?").run(id); },
    // Shared situation: whole-snapshot replace, expired items disappear.
    replaceShared(items) {
      db.exec("DELETE FROM shared");
      const ins = db.prepare("INSERT INTO shared(topic,text,at) VALUES(?,?,?)");
      for (const it of items) ins.run(it.topic, it.text, Date.now());
      set("sharedAt", String(Date.now()));
    },
    listShared() { return db.prepare("SELECT topic,text,at FROM shared ORDER BY rowid").all(); },
    // Background file: stored whole, fed whole; core never parses sections.
    getBackground() { return get("background") || ""; },
    setBackground(text) { set("background", text); set("backgroundAt", String(Date.now())); },
    getArchiveOverride() { const v = get("archive"); return v ? JSON.parse(v) : null; },
    setArchiveOverride(fields) { fields ? set("archive", JSON.stringify(fields)) : db.prepare("DELETE FROM settings WHERE key='archive'").run(); },
    getSetting: get, setSetting: set,
    close() { db.close(); },
  };
}
