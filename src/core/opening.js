import { OPENING_GAP_MS } from "./timing.js";

// Dayparts drive background light and the pack's scene/moment text.
export function daypart(date = new Date()) {
  const h = date.getHours();
  if (h >= 5 && h < 9) return "morning";
  if (h >= 9 && h < 17) return "day";
  if (h >= 17 && h < 20) return "dusk";
  return "night";
}

// A fresh opening is due on first entry, after >30 min away, or when the
// daypart clearly changed since the last interaction. An unanswered
// opening only blocks a new one inside that same window.
export function openingDue({ lastInteractionAt, lastDaypart, now = Date.now(), part = daypart(new Date(now)) }) {
  if (!lastInteractionAt) return true;
  if (now - lastInteractionAt > OPENING_GAP_MS) return true;
  if (lastDaypart && lastDaypart !== part) return true;
  return false;
}

export function gapPhrase(lastInteractionAt, now = Date.now()) {
  if (!lastInteractionAt) return "第一次见面";
  const mins = Math.round((now - lastInteractionAt) / 60000);
  if (mins < 60) return `距上次说话约 ${Math.max(mins, 1)} 分钟`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `距上次说话约 ${hours} 小时`;
  return `距上次说话约 ${Math.round(hours / 24)} 天`;
}
