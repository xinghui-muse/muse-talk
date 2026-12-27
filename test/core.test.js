import test from "node:test";
import assert from "node:assert/strict";
import { openingDue, daypart } from "../src/core/opening.js";
import { canBlink, blinkValue, EXPRESSION_FADE } from "../src/core/timing.js";
import { parseSegments, replyPrompt, syncPrompt } from "../src/core/prompt.js";
import { presentArchive, sanitizeFields } from "../src/core/archive.js";
import { openStorage } from "../src/ports/storage.js";
import { loadPack } from "../src/core/pack.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pack = loadPack(join(root, "packs", "template"));

test("opening due: first, >30min, daypart change; not inside window", () => {
  const now = Date.now();
  assert.equal(openingDue({ lastInteractionAt: null, now }), true);
  assert.equal(openingDue({ lastInteractionAt: now - 31 * 60000, lastDaypart: "day", now, part: "day" }), true);
  assert.equal(openingDue({ lastInteractionAt: now - 5 * 60000, lastDaypart: "day", now, part: "night" }), true);
  assert.equal(openingDue({ lastInteractionAt: now - 5 * 60000, lastDaypart: "day", now, part: "day" }), false);
});

test("blink only calm idle, ~340ms shape", () => {
  assert.equal(EXPRESSION_FADE, 800);
  assert.equal(canBlink({ playing: false, waiting: false, emotion: "neutral", fading: false }), true);
  assert.equal(canBlink({ playing: true, waiting: false, emotion: "neutral", fading: false }), false);
  assert.equal(canBlink({ playing: false, waiting: false, emotion: "shy", fading: false }), false);
  assert.equal(blinkValue(45), 0.5);
  assert.equal(blinkValue(135), 1);
  assert.equal(blinkValue(400), 0);
});

test("segments parse and fall back", () => {
  assert.deepEqual(parseSegments('[{"emotion":"shy","text":"嗯。"}]'), [{ emotion: "shy", text: "嗯。" }]);
  assert.deepEqual(parseSegments("随便说说"), [{ emotion: "neutral", text: "随便说说" }]);
  assert.equal(parseSegments('[{"emotion":"bogus","text":"x"}]')[0].emotion, "neutral");
});

test("prompt carries pack scene and archive, no hardcoded persona", () => {
  const p = replyPrompt({ pack, fields: pack.fields, part: "night", now: Date.now(), background: "", shared: [], memories: [], history: [], userText: "在吗" });
  assert.match(p, /夜里很安静/);
  assert.match(p, /在吗/);
  const s = syncPrompt({ pack, sources: ["adapter-source"] });
  assert.match(s, /adapter-source/);
  assert.doesNotMatch(s, /\/home\/|MEMORY\.md/);
});

test("archive presents from pack, sanitize drops unknown fields", () => {
  const a = presentArchive(pack.fields, pack);
  assert.equal(a.name, "TA");
  assert.deepEqual(sanitizeFields({ name: "x", evil: "y" }), { name: "x" });
});

test("storage: turns, shared snapshot replace, background whole", () => {
  const s = openStorage(":memory:");
  s.addTurn("user", [{ emotion: "neutral", text: "你好" }]);
  s.addTurn("companion", [{ emotion: "happy", text: "你来了" }]);
  assert.equal(s.recentTurns().length, 2);
  s.replaceShared([{ topic: "a", text: "旧" }]);
  s.replaceShared([{ topic: "b", text: "新" }]);
  assert.deepEqual(s.listShared().map((x) => x.topic), ["b"]);
  s.setBackground("whole file");
  assert.equal(s.getBackground(), "whole file");
  s.close();
});
