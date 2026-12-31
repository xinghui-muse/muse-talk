// 角色包接缝（服务端）：空间代码只认这里的契约，不写死任何角色。
// 名字、代词、默认档案、场景文案、提示文案、同步文案全部在角色包
// 里（character-pack/）；换角色 = 换一个包，
// 本文件末尾的绑定是唯一需要改的一行。客户端的对应接缝在
// client/src/pack.ts。完整清单与换包方法见根目录 CHARACTER-PACK.md。

/** 角色档案的形状：分章、每章若干字段，字段 id 在各章之间唯一。 */
export type ArchiveField = { id: string; label: string; text: string };
export type ArchiveSection = { id: string; title: string; fields: ArchiveField[] };
export type ArchiveValues = Record<string, string>;

/** 角色的身份与称呼：页面、提示、动作说明都从这里取，不写死。 */
export type CharacterIdentity = {
  /** 包的稳定标识，如 "qinghe"。 */
  id: string;
  /** 角色名（档案姓名栏可改，这里是包的默认名）。 */
  name: string;
  /** 空间标题，如「和某人聊天」。 */
  title: string;
  /** 角色自称。 */
  firstPerson: string;
  /** 角色称呼对方的方式。 */
  userName: string;
  /** 第三人称代词，如「她」。 */
  pronoun: string;
};

/** 一天里某个时段的场景：时段名与此刻房间的样子，进开场/回复提示。 */
export type SceneMoment = {
  /** 起始小时（含）。 */
  from: number;
  /** 结束小时（不含）；跨午夜的时段 to 可超过 24（如 23→29 表示到凌晨 5 点）。 */
  to: number;
  period: string;
  room: string;
};

/**
 * 给回复 agent 的提示文案：空间代码负责拼装顺序与结构，角色专属的
 * 说法（场景、性子、作息、与 Muse 的关系等）都在这些模板里。
 * 模板占位符写作 {{name}}、{{title}} 等，由 fillTemplate 填充。
 */
export type PromptCopy = {
  /** 回复提示第一段（带场景）。 */
  replyIntro: string;
  /** 有本地时间时的场景句。 */
  replyScene: string;
  /** 场景句里「上一轮」后缀。 */
  replyLastSuffix: string;
  /** 没有本地时间时的场景句。 */
  replySceneFallback: string;
  /** 档案段的引言（回复用；核心失效、带全档案时）。 */
  archiveIntro: string;
  /** 档案段的引言（开场用；核心失效、带全档案时）。 */
  archiveIntroOpening: string;
  /** 常驻核心段的标题（双系统聊天：身份语气/档案要点与共识要点，同步时预生成）。 */
  coreHeading: string;
  /** 常驻核心段的说明（核心原文跟在后面）。 */
  coreIntro: string;
  /** 背景目录索引段的标题（整份背景不进提示，按索引按需调取）。 */
  indexHeading: string;
  /** 背景还没同步过来时的占位。 */
  backgroundMissing: string;
  /** 「记得的事」段标题。 */
  memoriesHeading: string;
  /** 回复任务第 1 件（逐句送回）。 */
  replyTask: string;
  /** 对方让查资料/办事时的指路句。 */
  redirectLine: string;
  /** 开场提示的开头两段（场景、作息、性子）。 */
  openingIntro: string;
  /** 开场里「上次互动」后缀。 */
  openingLastSuffix: string;
  /** 重逢开场的写法。 */
  openingRelationReturning: string;
  /** 初见开场的写法。 */
  openingRelationFirst: string;
  /** 「上几次开场」段标题。 */
  previousOpeningsHeading: string;
  /** 「上几次开场」段后的提醒。 */
  previousOpeningsNote: string;
  /** 开场任务（逐句送回）。 */
  openingTask: string;
  /**
   * 不在场留话提示的开头（场景、性子；处境说明在 talk.ts 拼）：
   * {{title}}、{{name}}、{{datePrefix}}、{{period}}、{{clock}}、
   * {{room}}。
   */
  proactiveIntro: string;
  /** 留话任务（逐句送回或忍住，{{name}}、{{wakeId}}、{{emotions}}）。 */
  proactiveTask: string;
  /**
   * 在场主动发起提示的开头（他就在跟前、沉默了一阵；处境说明
   * 在 talk.ts 拼）：占位符同 proactiveIntro。
   */
  initiationIntro: string;
};

/** 共享记忆同步的文案：同步提示整份模板与相关动作说明。 */
export type SyncCopy = {
  /** 同步任务提示整份模板（{{title}}、{{name}}、{{previous}}）。 */
  prompt: string;
  /** 背景文件拼装时的文件头。 */
  backgroundHeader: string;
  /** getSharedMemory 动作说明。 */
  getSharedDescription: string;
  /** refreshSharedMemory 动作说明。 */
  refreshDescription: string;
  /** syncSharedMemory 动作说明。 */
  syncSharedDescription: string;
  /** syncBackgroundFile 动作说明。 */
  syncBackgroundDescription: string;
};

/**
 * 决策门触发松紧：不同应用场景触发条件不一样，由部署方在角色包
 * 里选，代码只认接缝、不写死场景。conservative 保守档（陪聊
 * 默认）：只有明确的历史事实断言才触发，避免过度触发，拿不准
 * 倾向不触发。standard 标准档：明确断言触发，含蓄但带具体
 * 旧事内容的也算，拿不准看有没有具体内容。strict 严格核验档
 * （讨论/研究类）：凡把过去说成事实的都触发，含蓄的也算，
 * 拿不准按含断言判。哪一档都不核对对方内心/记忆/意图的推断
 * 调侃与态度语气——原文裁决不了，不算历史断言。
 */
export type GateStrictness = "conservative" | "standard" | "strict";

/** 决策门配置（部署可配）：松紧档位加可选的定性补充标准。 */
export type GateConfig = {
  strictness: GateStrictness;
  /**
   * 部署方填的定性补充标准（可选，一段话）：进判定提示，说明
   * 本场景什么算、什么不算需要核验的历史断言（如剧情类按世界
   * 设定写明哪些设定事实要核）。不填就只按档位判。
   */
  standard?: string;
};

/** 服务端角色包：空间服务端用到的全部角色专属内容。 */
export type ServerCharacterPack = {
  identity: CharacterIdentity;
  /** 默认档案（用户改过的版本存 settings，恢复默认回到这一版）。 */
  defaultArchive: ArchiveSection[];
  /** 档案姓名栏为空时的兜底名。 */
  fallbackName: string;
  /** 档案开场白为空、且从没说过话时的兜底句。 */
  fallbackGreeting: string;
  /** 一天各时段的场景，按顺序匹配。 */
  moments: SceneMoment[];
  prompt: PromptCopy;
  sync: SyncCopy;
  /** 派任务失败时给用户看的话。 */
  dispatchFailed: string;
  /** startOpening 动作说明（带代词）。 */
  startOpeningDescription: string;
  /** clearHistory 动作说明（带代词与名字）。 */
  clearHistoryDescription: string;
  /**
   * 角色的嗓音：逐句朗读用的音色 id 与语言。null 表示这个角色
   * 不出声（页面只有按钮音效，开关照样在）。音色是部署时定的
   * （如 Muse 本人的嗓音），不写死在空间代码里。
   */
  voice: { id: string; language: string } | null;
  /**
   * 决策门触发标准（部署可配，见 GateConfig）：不填按保守档——
   * 只有明确历史事实断言才触发、避免过度触发。场景不同选不同
   * 档：陪聊保守，讨论/研究类可放宽到标准或严格核验，剧情类
   * 按世界设定在 standard 里写明。
   */
  gate?: GateConfig;
};

/** 把模板里的 {{key}} 换成 vars[key]；没给的占位符原样保留。 */
export function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => vars[key] ?? whole);
}

// 当前装的角色包。换角色只改这一行（和客户端 pack.ts 的对应绑定）。
import { qinghePack } from "./character-pack/index";

export const pack: ServerCharacterPack = qinghePack;
