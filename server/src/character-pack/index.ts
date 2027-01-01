// 沈青禾角色包（服务端）：组装成空间代码认的接缝形状。
// server/src/pack.ts 末尾的绑定指向这里的导出。
import type { ServerCharacterPack } from "../pack";
import { DEFAULT_ARCHIVE } from "./archive";
import { moments, promptCopy, syncCopy } from "./copy";
import { identity } from "./identity";

export const qinghePack: ServerCharacterPack = {
  identity,
  defaultArchive: DEFAULT_ARCHIVE,
  fallbackName: "沈青禾",
  fallbackGreeting: "你来啦。晨光刚落进温室，坐会儿吧，慢慢说。",
  moments,
  prompt: promptCopy,
  sync: syncCopy,
  dispatchFailed: "没能把话递给 Muse",
  startOpeningDescription:
    "用户刚进入空间时调用：需要她先开口时（首次进入、距上次互动超过 30 分钟或时段明显变化）请 Muse 的 agent 按当前时间、场景、历史与记忆现生成开场，文字通过 saveOpening 送回；不需要时 opening 为 null，页面直接回到上次对话状态。有未回应的留话串时 letter 一并返回信件式呈现，开场照常判定生成、排队等留话气泡渐隐完才播放，不互相压掉。",
  clearHistoryDescription: "清空和{{name}}的聊天记录，她记住的事保留。",
  // 她的嗓音：女声建议用 Mellow Saxophone（部署时定的 speaking
  // voice，见 docs/character-pack/GUIDE.md）；不想出声填 null，
  // 页面只有按钮音效，声音开关照样在。
  voice: { id: "avocado_v2:Lily", language: "zh" },
  // 决策门触发标准（部署可配，见 pack.ts GateConfig）：陪聊场景
  // 用保守档——只有明确的历史事实断言才触发核验，避免过度触发
  // 打扰聊天，拿不准倾向不触发；推断调侃、态度语气不算历史
  // 断言。讨论/研究类可改 "standard" 或 "strict" 放宽；剧情类
  // 按世界设定在 standard 里补一段定性标准。不填 gate 也按
  // 保守档。
  gate: { strictness: "conservative" },
};
