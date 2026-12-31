// 主动聊·不在场留话（设计：muse-talk 仓库 docs/PROACTIVE-CHAT.md）。
//
// 她的主动分两种：在场是主动发起（开场与对话的现有通路），
// 不在场是留话——收话人明确是他、他不在跟前，留话为主带自言
// 自语的质地，不假装他在听、不催不压。本文件是心跳的纯逻辑：
// 定时心跳只是代码检查、零模型调用，便宜闸门先行；只有可能
// 开口时才唤起模型一趟（内在结算＋留言判断＋生成，提示在
// talk.ts 的 proactivePrompt，落库在 actions 的
// saveProactiveNote）。积累量靠上限封住、与心跳频率解耦：
// 不在场心跳每 30 分钟，两次模型唤起间隔至少一小时，每日唤起有上
// 限，留话两条间隔至少两小时、一晚至多三条。
//
// 本文件不碰数据库：actions 把现状（上次聊天时刻、数值、留话条
// 数、背景新信息）喂进来，这里只判唤不唤起、为什么。两种部
// 署同一份核心：空间版平台定时触发 proactiveHeartbeat 动作，
// 独立版本地定时器调同一检查函数。
//
// 心跳分两档：在场档密（页面本地每 2 分钟检查，他沉默够久、
// 没在输入/说话、她没在生成/播放、渴望超过自我调节，才考虑
// 当面主动发起，走现有气泡逐句播放，一段沉默至多一次、发起
// 后冷却；本地检查不发请求、闸门全过才调服务端，见客户端
// core/talk 的 presence check 与 actions 的 startInitiation）；
// 不在场档疏（服务端定时每 30 分钟，走本文件的内在结算＋
// 留话判定）。本文件管不在场档与两档共用的上限常量。

/** 距上次真聊天（他发话的轮次）超过这么久，才算不在场、进入留话检查。 */
export const ABSENT_AFTER_MS = 30 * 60_000;
/** 两条留话至少间隔这么久。 */
export const NOTE_GAP_MS = 2 * 60 * 60_000;
/** 一晚（一个本地日）至多留几条。 */
export const NOTES_PER_DAY = 3;
/** 两次模型唤起至少间隔这么久（心跳频率与模型调用解耦）。 */
export const WAKE_GAP_MS = 60 * 60_000;
/** 每日模型唤起上限（留言条数上限更低，见 NOTES_PER_DAY）。 */
export const WAKES_PER_DAY = 6;
/** 唤起已派、还没落结算时，这么久内不重复唤起（任务在飞）。 */
export const WAKE_PENDING_MS = 30 * 60_000;
/** 夜里静默：本地时刻 [23, 7) 不唤起、不留言。 */
export const QUIET_FROM_HOUR = 23;
export const QUIET_TO_HOUR = 7;
/**
 * 可能开口的接近线：渴望离自我调节还差这么多以内，算接近比
 * 较线、值得唤起她自己判；差得更远又没新信息就不唤起，不为
 * 结算而结算。
 */
export const NEAR_LINE_MARGIN = 10;
/** 忍住不发之后，纯靠等待再唤起至少隔这么久（有新信息/时段变化/新过线例外）。 */
export const HOLD_REWAKE_MS = 3 * 60 * 60_000;
/** 属性自上一条留话/上次唤起以来移动这么多，算实质移动。 */
export const MATERIAL_MOVE = 3;
/** 在场档：他沉默至少这么久，她才考虑当面主动发起。 */
export const PRESENCE_SILENCE_MS = 10 * 60_000;
/** 在场档：当面发起之后至少冷却这么久，才可能再发起。 */
export const INITIATION_COOLDOWN_MS = 30 * 60_000;

/** 心跳状态（settings 的 proactive_state 一份 JSON）。 */
export type ProactiveState = {
  /** 上次心跳检查的时刻（epoch ms）；只记账，不作闸门。 */
  lastHeartbeatAt: number | null;
  /** 上次模型唤起派发的时刻；唤起间隔与每日计数认它。 */
  lastWakeAt: number | null;
  /** 每日唤起计数的本地日期键。 */
  wakeDayKey: string | null;
  /** wakeDayKey 当天已派的唤起数。 */
  wakeCount: number;
  /** 在飞的唤起 id（派了还没落结算）；落结算或超时后清掉。 */
  pendingWakeId: string | null;
  pendingWakeAt: number | null;
  /** 上次唤起的结果：留了话、忍住只结算、派发失败。 */
  lastWakeOutcome: "noted" | "held" | "failed" | null;
  /** 上次唤起落结算后的渴望/调节快照（判新过线与实质移动）。 */
  lastWakeSnapshot: { desire: number; restraint: number } | null;
  /** 上一条留话落库的时刻与当时的渴望/调节快照。 */
  lastNoteAt: number | null;
  lastNoteSnapshot: { desire: number; restraint: number } | null;
  /** 读过没回的冷却到何时（下一串至少隔天）；他回话即清。 */
  cooldownUntil: number | null;
  /**
   * 他最后进门/说话/翻留话的时刻；只供唤起后复核他回来没、
   * 与时区，不作在场判定——在场认上次真聊天（他发话的轮次，
   * actions 现算），进门、刷新、状态读取都不算聊天。
   */
  lastSeenAt: number | null;
  /** 他所在时区（进入/说话时记下）；静默时段与每日计数按它切。 */
  timezone: string | null;
  /** 上次唤起时背景文件/近况的同步时刻，判「背景有新信息」。 */
  lastWakeBackgroundSyncedAt: number | null;
  /** 上次唤起时的粗时段编号（见 phaseOfHour），判时段变化。 */
  lastWakePhase: number | null;
  /** 上次当面主动发起（在场档）的时刻；发起后冷却认它。 */
  lastInitiationAt: number | null;
};

export function emptyProactiveState(): ProactiveState {
  return {
    lastHeartbeatAt: null,
    lastWakeAt: null,
    wakeDayKey: null,
    wakeCount: 0,
    pendingWakeId: null,
    pendingWakeAt: null,
    lastWakeOutcome: null,
    lastWakeSnapshot: null,
    lastNoteAt: null,
    lastNoteSnapshot: null,
    cooldownUntil: null,
    lastSeenAt: null,
    timezone: null,
    lastWakeBackgroundSyncedAt: null,
    lastWakePhase: null,
    lastInitiationAt: null,
  };
}

/** 从 settings 读回心跳状态；形状不对按空状态（闸门从严、不会误唤起）。 */
export function parseProactiveState(json: string | null): ProactiveState {
  const base = emptyProactiveState();
  if (!json) return base;
  try {
    const raw = JSON.parse(json) as Partial<ProactiveState>;
    const num = (value: unknown): value is number =>
      typeof value === "number" && Number.isFinite(value);
    const snap = (value: unknown) => {
      const s = value as { desire?: unknown; restraint?: unknown } | null;
      return s && num(s.desire) && num(s.restraint)
        ? { desire: s.desire, restraint: s.restraint }
        : null;
    };
    return {
      lastHeartbeatAt: num(raw.lastHeartbeatAt) ? raw.lastHeartbeatAt : null,
      lastWakeAt: num(raw.lastWakeAt) ? raw.lastWakeAt : null,
      wakeDayKey: typeof raw.wakeDayKey === "string" ? raw.wakeDayKey : null,
      wakeCount: num(raw.wakeCount) ? Math.max(0, Math.floor(raw.wakeCount)) : 0,
      pendingWakeId: typeof raw.pendingWakeId === "string" ? raw.pendingWakeId : null,
      pendingWakeAt: num(raw.pendingWakeAt) ? raw.pendingWakeAt : null,
      lastWakeOutcome:
        raw.lastWakeOutcome === "noted" ||
        raw.lastWakeOutcome === "held" ||
        raw.lastWakeOutcome === "failed"
          ? raw.lastWakeOutcome
          : null,
      lastWakeSnapshot: snap(raw.lastWakeSnapshot),
      lastNoteAt: num(raw.lastNoteAt) ? raw.lastNoteAt : null,
      lastNoteSnapshot: snap(raw.lastNoteSnapshot),
      cooldownUntil: num(raw.cooldownUntil) ? raw.cooldownUntil : null,
      lastSeenAt: num(raw.lastSeenAt) ? raw.lastSeenAt : null,
      timezone: typeof raw.timezone === "string" ? raw.timezone : null,
      lastWakeBackgroundSyncedAt: num(raw.lastWakeBackgroundSyncedAt)
        ? raw.lastWakeBackgroundSyncedAt
        : null,
      lastWakePhase: num(raw.lastWakePhase) ? raw.lastWakePhase : null,
      lastInitiationAt: num(raw.lastInitiationAt) ? raw.lastInitiationAt : null,
    };
  } catch {
    return base;
  }
}

/** 粗时段编号：清晨/白天/黄昏/夜里/深夜，沿一天的顺序（与开场判定同一套）。 */
export function phaseOfHour(hour: number): number {
  if (hour >= 5 && hour < 8) return 0;
  if (hour >= 8 && hour < 17) return 1;
  if (hour >= 17 && hour < 20) return 2;
  if (hour >= 20 && hour < 23) return 3;
  return 4;
}

export function isQuietHour(hour: number): boolean {
  return hour >= QUIET_FROM_HOUR || hour < QUIET_TO_HOUR;
}

/** 心跳检查的输入：actions 从数据库与账本现算好喂进来。 */
export type HeartbeatInput = {
  now: number;
  /**
   * 他上次真聊天的时刻（他发话的轮次；开场、进门、刷新、
   * 状态读取、留话与心跳结算都不算）；从没聊过为 null。
   */
  lastChatAt: number | null;
  /** 他所在地的当前小时与日期键；时区未知为 null（静默与每日计数从宽跳过）。 */
  localHour: number | null;
  localDateKey: string | null;
  /** 懒衰减后的渴望/自我调节/忍耐极限。 */
  desire: number;
  restraint: number;
  threshold: number;
  /** 今天（本地日）已经留了几条。 */
  notesToday: number;
  /** 背景文件/近况最近一次同步落存的时刻；没同步过为 null。 */
  backgroundSyncedAt: number | null;
  state: ProactiveState;
};

export type HeartbeatDecision =
  | { wake: false; reason: string }
  | { wake: true; reason: string };

/**
 * 心跳判定：便宜闸门先行（任一成立直接结束、零模型调用），
 * 再判可能开口（接近或越过比较线，或有新信息/时段变化让内
 * 在状态值得重新结算）。留言门槛本身（新过线/实质移动/感受
 * 变质）由她在唤起的那一趟里自己判，这里只决定值不值得叫
 * 醒她——叫醒不等于留言，她可以忍住只结算。
 */
export function decideHeartbeat(input: HeartbeatInput): HeartbeatDecision {
  const { now, state } = input;
  // 还没真聊过、或距上次聊天还不到半小时：算在场，不留话。
  // 进门看一眼不刷新这个判定——只认他发话的轮次。
  if (input.lastChatAt === null) return { wake: false, reason: "never-chatted" };
  if (now - input.lastChatAt < ABSENT_AFTER_MS) return { wake: false, reason: "present" };
  // 夜里静默：不唤起、不留言（等待的结算等天亮或他回来时一并报）。
  if (input.localHour !== null && isQuietHour(input.localHour))
    return { wake: false, reason: "quiet-hours" };
  // 读过没回的冷却：下一串至少隔天。
  if (state.cooldownUntil !== null && now < state.cooldownUntil)
    return { wake: false, reason: "read-cooldown" };
  // 当日条数已满、距上一条太近：串的护栏。
  if (input.notesToday >= NOTES_PER_DAY) return { wake: false, reason: "notes-full" };
  if (state.lastNoteAt !== null && now - state.lastNoteAt < NOTE_GAP_MS)
    return { wake: false, reason: "note-gap" };
  // 模型唤起的成本闸门：在飞、间隔、每日上限。
  if (
    state.pendingWakeId !== null &&
    state.pendingWakeAt !== null &&
    now - state.pendingWakeAt < WAKE_PENDING_MS
  )
    return { wake: false, reason: "wake-pending" };
  if (state.lastWakeAt !== null && now - state.lastWakeAt < WAKE_GAP_MS)
    return { wake: false, reason: "wake-gap" };
  const wakesToday =
    input.localDateKey !== null && state.wakeDayKey === input.localDateKey ? state.wakeCount : 0;
  if (wakesToday >= WAKES_PER_DAY) return { wake: false, reason: "wakes-full" };

  // 可能开口：接近或越过比较线（渴望超过自我调节），或渴望
  // 已逼近忍耐极限。离得还远时，只有真实新输入（背景同步了
  // 新信息、时段变了）才值得唤起结算一次。
  const overLine = input.desire > input.restraint;
  const nearLine = input.desire >= input.restraint - NEAR_LINE_MARGIN;
  const nearLimit = input.desire >= input.threshold - NEAR_LINE_MARGIN;
  const backgroundNew =
    input.backgroundSyncedAt !== null &&
    (state.lastWakeBackgroundSyncedAt === null ||
      input.backgroundSyncedAt > state.lastWakeBackgroundSyncedAt);
  const phaseChanged =
    input.localHour !== null &&
    state.lastWakePhase !== null &&
    phaseOfHour(input.localHour) !== state.lastWakePhase;
  if (!nearLine && !nearLimit && !backgroundNew && !phaseChanged)
    return { wake: false, reason: "far-from-line" };

  // 上次唤起她忍住没发：没有新输入时，纯靠等待至少隔三小时
  // 才再叫醒她（等待悬置本身是输入，但不按小时反复打扰）；
  // 比较线自上次唤起后新过线、或属性实质移动，立即放行。
  if (state.lastWakeOutcome === "held" && state.lastWakeAt !== null) {
    const snap = state.lastWakeSnapshot;
    const newlyOverLine = overLine && snap !== null && snap.desire <= snap.restraint;
    const moved =
      snap !== null &&
      (Math.abs(input.desire - snap.desire) >= MATERIAL_MOVE ||
        Math.abs(input.restraint - snap.restraint) >= MATERIAL_MOVE);
    if (
      !newlyOverLine &&
      !moved &&
      !backgroundNew &&
      !phaseChanged &&
      now - state.lastWakeAt < HOLD_REWAKE_MS
    )
      return { wake: false, reason: "held-recently" };
  }

  const reason = overLine
    ? "over-line"
    : nearLimit
      ? "near-limit"
      : nearLine
        ? "near-line"
        : backgroundNew
          ? "background-new"
          : "phase-changed";
  return { wake: true, reason };
}

/**
 * 留话落库前的护栏复核（唤起到落库之间他可能回来、条数可能
 * 被别的通路占满）：不满足就只结算、不留言。now 与本地时刻
 * 由 actions 现算。
 */
export function noteAllowed(input: {
  now: number;
  /** 他最后进门/说话/翻留话的时刻（与在场判定分开：判定认上次聊天，这里只查唤起后他回来没）。 */
  lastSeenAt: number | null;
  wakeAt: number;
  localHour: number | null;
  notesToday: number;
  lastNoteAt: number | null;
}): { allowed: boolean; reason: string } {
  // 他在唤起之后回来了：当面能说的话不留成信，只结算。
  if (input.lastSeenAt !== null && input.lastSeenAt > input.wakeAt)
    return { allowed: false, reason: "returned" };
  if (input.localHour !== null && isQuietHour(input.localHour))
    return { allowed: false, reason: "quiet-hours" };
  if (input.notesToday >= NOTES_PER_DAY) return { allowed: false, reason: "notes-full" };
  if (input.lastNoteAt !== null && input.now - input.lastNoteAt < NOTE_GAP_MS)
    return { allowed: false, reason: "note-gap" };
  return { allowed: true, reason: "ok" };
}
