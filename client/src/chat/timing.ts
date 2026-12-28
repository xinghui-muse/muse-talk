// 共用移植：worldsim-web 仓库 packages/web/src/Chat.tsx 顶部的
// 表情/眨眼/重播时序常量与 readingTime，原文照搬（同步基线
// worldsim-web@262c081）。worldsim 聊聊改了这里，整段覆盖本文件
// 即可；本空间专属的时序不要加进来。边界说明见
// client/src/chat/SYNC.md。

export const EMOTIONS = [
  "neutral", "happy", "laugh", "shy", "surprised",
  "sad", "angry", "thinking", "troubled", "sleepy",
] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const REST_AFTER = 2_500; // 末句表情停留约 2.5s 再切回平静（同样只渐变）
// 表情切换 = 纯平滑渐变：图在约 800ms 里交叉淡化（逐句、
// thinking 与回落平静统一），不伴随眨眼——眨眼叠上去脸上
// 变化太大反而乱。眨眼只留安静待机：自然时长约 340ms
// （约 90ms 闭合、全闭停约 90ms、约 160ms 睁开）、6–10 秒
// 一次、只在平静待机时（见 ChatPerson）。
export const EXPRESSION_FADE = 800;
export const BLINK_CLOSE = 90;
export const BLINK_HOLD = 90;
export const BLINK_OPEN = 160;
export const REPLAY_MIN_GAP = 3 * 60_000; // 离开不足约 3 分钟再进不重播

export function readingTime(text: string): number {
  return Math.max(1_100, 550 + text.length * 95);
}
