// Shared chat-presentation timing. Ported from worldsim-web's chat layer
// (packages/web/src/Chat.tsx) so companion and world chat feel identical;
// keep the two in sync when either changes.
export const EXPRESSION_FADE = 800; // ms, pure cross-fade, no blink on switch
export const BLINK_CLOSE = 90;
export const BLINK_HOLD = 90;
export const BLINK_OPEN = 160; // whole blink ~340ms
export const BLINK_MIN_GAP = 6000; // calm idle only, 6-10s
export const BLINK_MAX_GAP = 10000;
export const SENTENCE_MS = 1400; // per-sentence playback pacing
export const HOLD_AFTER_PLAYBACK = 2500; // final expression rests, then neutral
export const OPENING_GAP_MS = 30 * 60 * 1000; // new opening after 30 min away
export const REPLAY_SKIP_MS = 3 * 60 * 1000; // back within ~3 min: no replay

export const EMOTIONS = [
  "neutral", "happy", "laugh", "shy", "surprised",
  "sad", "angry", "thinking", "troubled", "sleepy",
];

// Blinking is calm-idle only: never during playback, waiting, or a
// non-neutral expression; an in-progress blink is cancelled instead.
export function canBlink({ playing, waiting, emotion, fading }) {
  return !playing && !waiting && !fading && emotion === "neutral";
}

export function blinkValue(elapsed) {
  if (elapsed < 0) return 0;
  if (elapsed < BLINK_CLOSE) return elapsed / BLINK_CLOSE;
  if (elapsed < BLINK_CLOSE + BLINK_HOLD) return 1;
  const t = elapsed - BLINK_CLOSE - BLINK_HOLD;
  if (t < BLINK_OPEN) return 1 - t / BLINK_OPEN;
  return 0;
}
