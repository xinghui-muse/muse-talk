// 沈青禾角色包 · 界面文案。带她的名字、代词和温室场景的说法
// 都在这里，皮肤代码只负责摆放。
import type { ClientCopy } from "../pack";

export const copy: ClientCopy = {
  status: {
    speaking: "在跟你说话",
    opening: "刚抬起头",
    listening: "在听你说",
    waiting: "在想怎么回你",
    idle: "在温室里呢",
  },
  composerListeningPlaceholder: "接着说，我在听…",
  panelLabels: {
    log: "聊过的话",
    memory: "她记得的事",
    settings: "设置",
  },
  thinking: "她在想",
  stopLabel: "让她停一下",
  composerPlaceholder: "和{{name}}说点什么…",
  composerAria: "对{{name}}说的话",
  logEmpty: "还没聊过。跟她说句话吧。",
  replyMissing: "她还没回这一句",
  replyFailed: "这句没递到（{{error}}）",
  memorySharedHeading: "她知道的近况",
  memorySharedHint:
    "和 Muse 那边共享的记忆，每半小时更新一次，都拼在一份背景文件里。她开场和聊天时会自然带出来。",
  memorySharedEmpty: "近况还没同步过来。点「更新近况」，她马上就知道你最近在忙什么。",
  memoryOwnHeading: "聊着聊着记住的",
  memoryOwnEmpty: "她还什么都没记住。聊着聊着，{{name}}会把重要的事记下来。",
  forgetLabel: "让她忘掉",
  archiveIntro:
    "这是她的完整档案：性格、背景、说话方式都在这里。改完保存，下一句回复就按新档案来；聊天记录和她记住的事不受影响。",
  settingsArchiveDesc: "她的性格、背景和说话方式。查看和编辑都在这里，改完下一句回复就生效。",
  sceneLabel: "温室里的光",
  sceneDesc: "选「自动」时，她身边的光会跟着现在的时间走。",
  clearHistoryDesc: "清空之后，她记得的事还在。",
  soundOnLabel: "关掉声音",
  soundOffLabel: "打开声音",
  soundLabel: "声音",
  soundDesc: "开着时，她开口和回复会逐句读出来，按钮也有轻响。下次进来还是这次的选择。",
  soundOn: "开",
  soundOff: "关",
  replyTimeout: "她的回复一直没到。再跟她说一句试试。",
  fallbackGreeting: "你来啦。晨光刚落进温室，坐会儿吧，慢慢说。",
  widgetGreeting: "你来啦。晨光刚落进温室，我怀里这盆小苗昨天才分出来，坐会儿吧。",
};
