// 欲望张力系统（设计：muse-talk 仓库 docs/DESIRE-TENSION.md
// 六属性张力—压力体系）。
//
// 底层人性机制，默认开启、无需任何配置：档案塑造角色人格，
// 本系统提供随相处涨落的内在张力，模型合成行为。六属性是跨
// 会话的账本：desire 渴望程度、threshold 本周期忍耐极限
// （85〜100 周期开始时随机）、restraint 自我调节强度、
// afterglow 余韵程度、pressure 压力（总负荷评估）、defense
// 防御完整度（自我结构完整程度），上限均为 100。数值进提示词作角色的
// 内在状态，她读着自己的状态决定忍不忍、主不主动发起、失不
// 失控——感受由她自判自写，程序不生成感受，只做账目：结算
// 钳制、每日正负上限、冷却、随时间的懒衰减。账是事件账：
// 每轮正式回复/开场结算落一笔流水在该轮记录上（报数、感受、
// 结算时刻、结算后六属性快照），settings 键 desire_state 只
// 是最后一笔快照的缓存，提示词读缓存；期初快照存 settings
// 键 desire_opening_balance（存量状态迁移时落下）。删某一轮
// 就删它的流水、从期初起按剩余流水原始时刻重放，账目与感受
// 一并回退。主人可在设置里查看六属性并手动调整：调整是账本
// 条目（desire_adjustments 表，记调到多少的绝对值与调整后
// 快照），与结算流水同一时间线重放，删条目即回退；调整不进
// 提示词原文、概要与搜索，她只感受到状态变了。只在空间数据
// 库里，不进背景同步、共享记忆、仓库。
//
// 本文件是纯逻辑（初始状态、衰减、结算、事件与重放），读写
// 数据库在 actions.ts，提示词状态段在 talk.ts。

export type DesireState = {
  /** 渴望程度 0〜100：基本需要未被满足的总张力。 */
  desire: number;
  /** 本周期忍耐极限 85〜100，周期开始时随机生成，她知道这一周期的数。 */
  threshold: number;
  /** 自我调节强度 0〜100：标准、恐惧、原则、理性判断合起来的抑制力；压得住渴望时她忍耐、渴望留存。 */
  restraint: number;
  /** 余韵程度 0〜100：被彻底满足后的残留状态，released 后置 80，随时间衰减。 */
  afterglow: number;
  /** 压力 0〜100：总负荷评估，外部要求与内部冲突超过应对资源的程度；中速变量，闲置衰减。 */
  pressure: number;
  /** 防御完整度 0〜100：自我结构的完整程度；慢变量，高压持续侵蚀、低压时缓慢修复。 */
  defense: number;
  /** 冷却结束时刻（epoch ms）；冷却期内渴望程度不积累。 */
  cooldownUntil: number | null;
  /** 她结算时自己写的一句话感受；还没写过为空串，提示词不带感受行。 */
  feeling: string;
  /** 感受写下的时刻（epoch ms）；提示词附「这是你多久前写下的感受」。 */
  feelingAt: number | null;
  /** 上次结算的时刻；懒衰减以它为锚。 */
  lastSettledAt: number;
  /** 上次结算的轮次 id（回复轮）；开场轮见 lastSettledKey。 */
  lastSettledTurnId: number | null;
  // 以下三项是账目簿记（设计稿状态示例之外、机制必需）：
  /** 上次结算的幂等键 "turn:<id>" / "opening:<id>"，一轮只结算一次。 */
  lastSettledKey: string | null;
  /** 每日积累上限的记账日（对方时区的日期键，无时区用 UTC 日期）。 */
  dayKey: string | null;
  /** 记账日当天已积累的渴望程度正增量（上限 25，负变化不退额度）。 */
  dayAccumulated: number;
  /** 记账日当天已回落的渴望程度负增量绝对值（与正向上限对称，下限 −25，正变化不退额度）。 */
  dayRelieved: number;
  /** 记账日当天已积累的压力正增量（上限 25，负变化不退额度；released 的落压不占额度）。 */
  dayPressureUp: number;
  /** 记账日当天已回落的压力负增量绝对值（下限 −25，正变化不退额度）。 */
  dayPressureDown: number;
  /** 记账日当天已修复的防御完整度正增量（上限 10，慢变量每日合计钳制）。 */
  dayDefenseUp: number;
  /** 记账日当天已磨损的防御完整度负增量绝对值（下限 −10）。 */
  dayDefenseDown: number;
  /**
   * 压力衰减与防御修复的锚点（epoch ms）：与 lastSettledAt
   * 同步推进，唯独旧账本（四属性时代）迁移时从迁移时刻起算，
   * 压力/防御按初始值 20/85 起账、不追溯旧流水的衰减与落压。
   */
  loadSettledAt: number;
  /** 对方时区（提示词拼装时记下），每日上限按它的日期切分。 */
  timezone: string | null;
};

/** 她在正式回复末条气泡搭 saveReply / saveOpening 报的结算字段。 */
export type DesireSettlement = {
  /** 本轮渴望程度变化量，程序钳制 −15〜15。 */
  desireShift?: number;
  /** 本轮自我调节强度变化量，程序钳制 −15〜15。 */
  restraintShift?: number;
  /** 本轮压力变化量，程序钳制 −15〜15，每日正负积累上限各 25。 */
  pressureShift?: number;
  /** 本轮防御完整度变化量，程序钳制 −5〜5（慢变量），每日正负合计上限各 10。 */
  defenseShift?: number;
  /** 本轮渴望被彻底满足：渴望程度大幅落至残值、余韵升起、进冷却。 */
  released?: boolean;
  /**
   * 她这一轮让数值动起来的那个感受，一句话，变了才填：像写
   * 给自己看的，不用机制的词；程序原样保存、原样注入。
   */
  feeling?: string;
};

/** 结算后六属性快照（事件账每笔流水的余额）。 */
export type DesireSnapshot = {
  desire: number;
  threshold: number;
  restraint: number;
  afterglow: number;
  pressure: number;
  defense: number;
};

/**
 * 一笔结算流水，记在该轮 turn / opening 记录的 desire_event
 * 上（开场在 openings 与 turns 开场轮各存一份镜像，key 相同，
 * 重放按 key 去重）。desireShift 等四项是她报的原数，
 * applied* 是程序钳制（单轮上限、每日正负上限、冷却）后
 * 实际入账的量；released 时 appliedDesireShift 是渴望落到
 * 残值的实际落差、appliedPressureShift 含落压 20。feeling
 * 只记本轮新写的，没写为 null——删轮重放时感受回退到剩余
 * 流水最后一次新写的。snapshot 是结算后六属性，删中间一轮
 * 重放后其后各笔快照随之改写。legacy 是四属性时代的旧流水
 * （没有 pressureShift/defenseShift 字段）：重放时压力/防御
 * 不追溯衰减与落压，按初始值起账、钉住不动。
 */
export type DesireEvent = {
  /** 幂等键 "turn:<id>" / "opening:<id>" / "absence:<唤起 id>"，一轮一笔。 */
  key: string;
  /**
   * turn 回复结算、opening 开场结算、absence 不在场结算
   * （主动留话的心跳唤起时结算内在变化，设计
   * docs/PROACTIVE-CHAT.md；条目存 settings 的
   * absence_events，带 noteTurnId 时指回那条留话）。
   */
  kind: "turn" | "opening" | "absence";
  /** 不在场结算这次留了话时，那条留话的轮次 id；只结算没留言为 null。 */
  noteTurnId?: number | null;
  desireShift: number;
  restraintShift: number;
  pressureShift: number;
  defenseShift: number;
  appliedDesireShift: number;
  appliedRestraintShift: number;
  appliedPressureShift: number;
  appliedDefenseShift: number;
  legacy?: boolean;
  released: boolean;
  feeling: string | null;
  /** 结算时刻（epoch ms）；重放时衰减/冷却/每日上限按它重算。 */
  settledAt: number;
  /** 结算时对方时区（每日上限的记账日按它切分）。 */
  timezone: string | null;
  snapshot: DesireSnapshot;
};

/**
 * 事件账的期初快照：事件账上线时把存量状态整份落下（六属性、
 * 感受、冷却、每日簿记都在 state 里），之后的流水在其上累积；
 * 删存量轮次不影响期初。清空聊天记录时与缓存一并重置为初始
 * 账的期初。kind 标注期初，和每轮流水区分。
 */
export type DesireOpeningBalance = {
  kind: "opening_balance";
  /** 期初落下的时刻（epoch ms），即存量状态上次结算时刻。 */
  settledAt: number;
  feeling: string | null;
  snapshot: DesireSnapshot;
  state: DesireState;
};

export function snapshotOf(state: DesireState): DesireSnapshot {
  return {
    desire: state.desire,
    threshold: state.threshold,
    restraint: state.restraint,
    afterglow: state.afterglow,
    pressure: state.pressure,
    defense: state.defense,
  };
}

/** 六属性的键：手动调整、标记文案与阶段判定共用这一组。 */
export type DesireAttr = "desire" | "restraint" | "threshold" | "afterglow" | "pressure" | "defense";

/** 六属性键的固定顺序（调整结算与条目解析共用）。 */
export const DESIRE_ATTRS: DesireAttr[] = [
  "desire",
  "restraint",
  "pressure",
  "defense",
  "threshold",
  "afterglow",
];

/**
 * 一笔手动调整条目（desire_adjustments 表一行）：主人把某些
 * 属性定到目标值，记的是调到多少的绝对值而不是变化量——删
 * 它之前的轮次重放，调整仍把数值钉在定值。changes 只记改了
 * 的项（from 是调整前衰减视图的读数、to 是定值，标记文案
 * 用）；snapshot 是调整后六属性与冷却期状态，删它之前的
 * 轮次时六属性与冷却都按快照钉住。legacy 是四属性时代的旧
 * 条目（快照没有压力/防御）：重放时压力/防御按初始值钉住、
 * 衰减锚点不追溯。feeling 不在条目里：
 * 调整不覆盖她写下的感受。调整是主人定值，不受单轮 ±15 与
 * 每日积累上限钳制，也不占每日额度；冷却期不因调整解除，
 * 冷却期内后续结算照常不积累。
 */
export type DesireAdjustment = {
  /** 表行 id，幂等键 "adjustment:<id>"。 */
  id: number;
  /** 调整时刻（epoch ms）；重放按它与结算流水合并排序。 */
  adjustedAt: number;
  changes: Partial<Record<DesireAttr, { from: number; to: number }>>;
  snapshot: DesireSnapshot & { cooldownUntil: number | null };
  legacy?: boolean;
};

/** 阶段键（文案在角色包）：按渴望程度与忍耐极限判，见 DESIRE-TENSION 阶段参考。 */
export type DesireStage = "calm" | "warming" | "aching" | "wavering" | "limit";

/**
 * 当前阶段：渴望到忍耐极限是「到极限」，其下按渴望分档
 * （85〜极限动摇、65〜84 难耐、40〜64 升温、0〜39 平稳）。
 * afterglowHigh 是余韵高（≥50，彻底满足后置 80 随时间退，
 * 还在上半区）的注明信号，阶段本身仍按渴望判。
 */
export function desireStageOf(snapshot: DesireSnapshot): {
  stage: DesireStage;
  afterglowHigh: boolean;
} {
  const stage: DesireStage =
    snapshot.desire >= snapshot.threshold
      ? "limit"
      : snapshot.desire >= 85
        ? "wavering"
        : snapshot.desire >= 65
          ? "aching"
          : snapshot.desire >= 40
            ? "warming"
            : "calm";
  return { stage, afterglowHigh: snapshot.afterglow >= 50 };
}

export function openingBalanceOf(state: DesireState): DesireOpeningBalance {
  return {
    kind: "opening_balance",
    settledAt: state.lastSettledAt,
    feeling: state.feeling.trim() ? state.feeling : null,
    snapshot: snapshotOf(state),
    state: { ...state },
  };
}

const SHIFT_CAP = 15;
const DAILY_CAP = 25;
const DEFENSE_SHIFT_CAP = 5;
const DEFENSE_DAILY_CAP = 10;
const AFTERGLOW_DECAY_PER_HOUR = 4;
const DESIRE_IDLE_HOURS = 12;
const DESIRE_DECAY_PER_HOUR = 0.5;
const DESIRE_FLOOR = 10;
const PRESSURE_IDLE_HOURS = 12;
const PRESSURE_DECAY_PER_HOUR = 1;
const PRESSURE_FLOOR = 10;
const PRESSURE_RELEASE_DROP = 20;
const PRESSURE_RELEASE_FLOOR = 5;
const DEFENSE_REPAIR_PER_DAY = 2;
const DEFENSE_REPAIR_CAP = 90;
const DEFENSE_REPAIR_PRESSURE_BELOW = 40;
const COOLDOWN_HOURS = 12;
/** 压力/防御初始值（设计稿：压力 20、防御 85），旧账本迁移也按它起账。 */
export const INITIAL_PRESSURE = 20;
export const INITIAL_DEFENSE = 85;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function randomInt(min: number, max: number): number {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** 忍耐极限重掷：85〜100 随机（每周期随机，手动调整时也不给填数、只重掷）。 */
export function randomThreshold(): number {
  return randomInt(85, 100);
}

/** 第一次读状态时的初始账：各属性取设计稿初始值（渴望 32、调节 70、压力 20、防御 85、余韵 0），忍耐极限本周期随机。 */
export function initialDesireState(now: number, timezone?: string): DesireState {
  return {
    desire: 32,
    threshold: randomInt(85, 100),
    restraint: 70,
    afterglow: 0,
    pressure: INITIAL_PRESSURE,
    defense: INITIAL_DEFENSE,
    cooldownUntil: null,
    feeling: "",
    feelingAt: null,
    lastSettledAt: now,
    lastSettledTurnId: null,
    lastSettledKey: null,
    dayKey: null,
    dayAccumulated: 0,
    dayRelieved: 0,
    dayPressureUp: 0,
    dayPressureDown: 0,
    dayDefenseUp: 0,
    dayDefenseDown: 0,
    loadSettledAt: now,
    timezone: timezone ?? null,
  };
}

/**
 * 从 settings 读回状态并钳制越界值；形状不对返回 null（调用方
 * 按初始账重建）。四属性时代的旧状态没有 pressure/defense：
 * 按初始值 20/85 起账，压力/防御的衰减锚点取读取时刻（迁移
 * 时刻），不追溯旧历史的衰减；调用方装载账本时把迁移后的
 * 状态写回，锚点就此固定。
 */
export function parseDesireState(json: string | null): DesireState | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<DesireState>;
    const num = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
    if (!num(raw.desire) || !num(raw.threshold) || !num(raw.restraint) || !num(raw.afterglow)) return null;
    if (!num(raw.lastSettledAt)) return null;
    const legacy = !num(raw.pressure) || !num(raw.defense);
    return {
      desire: clamp(raw.desire, 0, 100),
      threshold: clamp(raw.threshold, 85, 100),
      restraint: clamp(raw.restraint, 0, 100),
      afterglow: clamp(raw.afterglow, 0, 100),
      pressure: num(raw.pressure) ? clamp(raw.pressure, 0, 100) : INITIAL_PRESSURE,
      defense: num(raw.defense) ? clamp(raw.defense, 0, 100) : INITIAL_DEFENSE,
      cooldownUntil: num(raw.cooldownUntil) ? raw.cooldownUntil : null,
      feeling: typeof raw.feeling === "string" ? raw.feeling : "",
      feelingAt: num(raw.feelingAt) ? raw.feelingAt : null,
      lastSettledAt: raw.lastSettledAt,
      lastSettledTurnId: num(raw.lastSettledTurnId) ? raw.lastSettledTurnId : null,
      lastSettledKey: typeof raw.lastSettledKey === "string" ? raw.lastSettledKey : null,
      dayKey: typeof raw.dayKey === "string" ? raw.dayKey : null,
      dayAccumulated: num(raw.dayAccumulated) ? clamp(raw.dayAccumulated, 0, DAILY_CAP) : 0,
      dayRelieved: num(raw.dayRelieved) ? clamp(raw.dayRelieved, 0, DAILY_CAP) : 0,
      dayPressureUp: num(raw.dayPressureUp) ? clamp(raw.dayPressureUp, 0, DAILY_CAP) : 0,
      dayPressureDown: num(raw.dayPressureDown) ? clamp(raw.dayPressureDown, 0, DAILY_CAP) : 0,
      dayDefenseUp: num(raw.dayDefenseUp) ? clamp(raw.dayDefenseUp, 0, DEFENSE_DAILY_CAP) : 0,
      dayDefenseDown: num(raw.dayDefenseDown) ? clamp(raw.dayDefenseDown, 0, DEFENSE_DAILY_CAP) : 0,
      loadSettledAt: num(raw.loadSettledAt) ? raw.loadSettledAt : legacy ? Date.now() : raw.lastSettledAt,
      timezone: typeof raw.timezone === "string" ? raw.timezone : null,
    };
  } catch {
    return null;
  }
}

/**
 * 这份存下来的状态/期初 JSON 是不是四属性时代的旧账（没有
 * pressure）：装载账本时据此把迁移后的六属性形态写回一次。
 * 期初 JSON 的状态嵌在 state 字段里，一并认。
 */
export function isLegacyDesireJson(json: string | null): boolean {
  if (!json) return false;
  try {
    const raw = JSON.parse(json) as { pressure?: unknown; state?: { pressure?: unknown } };
    const state = raw.state && typeof raw.state === "object" ? raw.state : raw;
    return typeof state.pressure !== "number";
  } catch {
    return false;
  }
}

/**
 * 懒衰减后的视图（不改锚点，重复读不重复衰减）：余韵程度
 * 每小时 −4（下限 0）；渴望程度闲置 12 小时后每小时 −0.5，
 * 下限 10（本来就低于 10 的不抬回去）。压力闲置 12 小时后
 * 每小时 −1，下限 10，余韵 ≥50 时加倍（锚点 loadSettledAt，
 * 旧账迁移时从迁移时刻起算）；防御在压力低于 40 时每 24 小时
 * 修复 +2、上限 90（本来就高于 90 的不压回去），压力 ≥40
 * 不修复（≥70 更不修复）。结算时先套这份视图再记账、更新锚点。
 */
export function decayedDesireState(state: DesireState, now: number): DesireState {
  const hours = Math.max(0, (now - state.lastSettledAt) / 3_600_000);
  const afterglow = clamp(state.afterglow - AFTERGLOW_DECAY_PER_HOUR * hours, 0, 100);
  const idleHours = Math.max(0, hours - DESIRE_IDLE_HOURS);
  const desire =
    state.desire > DESIRE_FLOOR
      ? Math.max(DESIRE_FLOOR, state.desire - DESIRE_DECAY_PER_HOUR * idleHours)
      : state.desire;
  const loadHours = Math.max(0, (now - state.loadSettledAt) / 3_600_000);
  const pressureIdleHours = Math.max(0, loadHours - PRESSURE_IDLE_HOURS);
  const pressureRate = afterglow >= 50 ? PRESSURE_DECAY_PER_HOUR * 2 : PRESSURE_DECAY_PER_HOUR;
  const pressure =
    state.pressure > PRESSURE_FLOOR
      ? Math.max(PRESSURE_FLOOR, state.pressure - pressureRate * pressureIdleHours)
      : state.pressure;
  // 防御只在压力实际低于 40 的时段修复：压力闲置衰减穿过 40
  // 之前的高压时段不算（压力 ≥70 更不修复）。压力本就低于 40
  // 时整段都算。
  const repairHours =
    state.pressure < DEFENSE_REPAIR_PRESSURE_BELOW
      ? loadHours
      : Math.max(
          0,
          loadHours -
            (PRESSURE_IDLE_HOURS + (state.pressure - DEFENSE_REPAIR_PRESSURE_BELOW) / pressureRate),
        );
  const defense =
    state.defense < DEFENSE_REPAIR_CAP
      ? Math.min(DEFENSE_REPAIR_CAP, state.defense + (DEFENSE_REPAIR_PER_DAY * repairHours) / 24)
      : state.defense;
  return {
    ...state,
    desire: clamp(desire, 0, 100),
    afterglow,
    pressure: clamp(pressure, 0, 100),
    defense: clamp(defense, 0, 100),
  };
}

/** 某个时刻在对方时区下的日期键（每日积累上限的记账日）；时区缺失或无效用 UTC 日期。 */
function dayKeyOf(now: number, timezone: string | null): string {
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).formatToParts(new Date(now));
      const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
      if (get("year") && get("month") && get("day")) return `${get("year")}-${get("month")}-${get("day")}`;
    } catch {
      // 时区无效就落到 UTC 日期，不让记账失败。
    }
  }
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * 一轮结算一次（幂等键相同直接返回原状态、settled 为 false，
 * 末条气泡重试不重复记账；事件账另按流水存在与否防重，见
 * actions）。顺序：先懒衰减，再记本轮变化。desireShift /
 * restraintShift / pressureShift 各钳制 ±15、defenseShift
 * 钳制 ±5（慢变量），六属性钳制 0〜100（忍耐极限 85〜100）。
 * 每日正负额度互不退还：渴望正增量受每日上限 25 与冷却
 * （冷却期内不积累）约束、负增量下限 −25；压力正负积累
 * 上限各 25；防御每日正负合计上限各 10。released 时渴望
 * 程度落至 10〜25 随机、余韵程度置 80、忍耐极限重掷、进
 * 冷却 12 小时、压力落 20（不低于 5，本来就低于 5 的不抬
 * 回去），本轮 desireShift 不再叠加、落压不占压力负向额度；
 * restraintShift / pressureShift / defenseShift 与 feeling
 * 照常记。重放时传 releasedOutcome（原流水快照里的残值与
 * 新极限），随机结果不重掷，账目可复现。
 */
export function settleDesire(
  state: DesireState,
  settlement: DesireSettlement,
  settleKey: string,
  now: number,
  releasedOutcome?: { desire: number; threshold: number },
): {
  state: DesireState;
  settled: boolean;
  appliedDesireShift: number;
  appliedRestraintShift: number;
  appliedPressureShift: number;
  appliedDefenseShift: number;
} {
  if (state.lastSettledKey === settleKey)
    return {
      state,
      settled: false,
      appliedDesireShift: 0,
      appliedRestraintShift: 0,
      appliedPressureShift: 0,
      appliedDefenseShift: 0,
    };
  const next = decayedDesireState(state, now);
  const inCooldown = next.cooldownUntil !== null && now < next.cooldownUntil;
  const desireBefore = next.desire;
  const restraintBefore = next.restraint;
  const pressureBefore = next.pressure;
  const defenseBefore = next.defense;

  // 记账日切换时六项每日额度一并清零（正负互不退还）。
  const today = dayKeyOf(now, next.timezone);
  if (next.dayKey !== today) {
    next.dayKey = today;
    next.dayAccumulated = 0;
    next.dayRelieved = 0;
    next.dayPressureUp = 0;
    next.dayPressureDown = 0;
    next.dayDefenseUp = 0;
    next.dayDefenseDown = 0;
  }
  // 带每日正负上限地入账一个变化量，返回实际入账量并更新额度。
  const applyCapped = (
    shift: number,
    dailyCap: number,
    upKey: "dayAccumulated" | "dayPressureUp" | "dayDefenseUp",
    downKey: "dayRelieved" | "dayPressureDown" | "dayDefenseDown",
  ): number => {
    if (shift > 0) {
      const applied = Math.min(shift, Math.max(0, dailyCap - next[upKey]));
      next[upKey] += applied;
      return applied;
    }
    if (shift < 0) {
      const applied = Math.max(shift, -Math.max(0, dailyCap - next[downKey]));
      next[downKey] += -applied;
      return applied;
    }
    return 0;
  };

  const restraintShift = clamp(settlement.restraintShift ?? 0, -SHIFT_CAP, SHIFT_CAP);
  next.restraint = clamp(next.restraint + restraintShift, 0, 100);

  const pressureShift = applyCapped(
    clamp(settlement.pressureShift ?? 0, -SHIFT_CAP, SHIFT_CAP),
    DAILY_CAP,
    "dayPressureUp",
    "dayPressureDown",
  );
  next.pressure = clamp(next.pressure + pressureShift, 0, 100);

  const defenseShift = applyCapped(
    clamp(settlement.defenseShift ?? 0, -DEFENSE_SHIFT_CAP, DEFENSE_SHIFT_CAP),
    DEFENSE_DAILY_CAP,
    "dayDefenseUp",
    "dayDefenseDown",
  );
  next.defense = clamp(next.defense + defenseShift, 0, 100);

  if (settlement.released) {
    next.desire = releasedOutcome ? clamp(releasedOutcome.desire, 0, 100) : randomInt(10, 25);
    next.afterglow = 80;
    next.threshold = releasedOutcome ? clamp(releasedOutcome.threshold, 85, 100) : randomInt(85, 100);
    next.cooldownUntil = now + COOLDOWN_HOURS * 3_600_000;
    // 彻底满足同时卸掉一截负荷：压力落 20、不低于 5、不占负向额度。
    if (next.pressure > PRESSURE_RELEASE_FLOOR)
      next.pressure = Math.max(PRESSURE_RELEASE_FLOOR, next.pressure - PRESSURE_RELEASE_DROP);
  } else {
    let shift = clamp(settlement.desireShift ?? 0, -SHIFT_CAP, SHIFT_CAP);
    if (shift > 0 && inCooldown) shift = 0;
    else shift = applyCapped(shift, DAILY_CAP, "dayAccumulated", "dayRelieved");
    next.desire = clamp(next.desire + shift, 0, 100);
  }

  const feeling = settlement.feeling?.trim();
  if (feeling) {
    next.feeling = feeling;
    next.feelingAt = now;
  }
  next.lastSettledAt = now;
  next.loadSettledAt = now;
  next.lastSettledKey = settleKey;
  const turnId = settleKey.startsWith("turn:") ? Number(settleKey.slice(5)) : NaN;
  if (Number.isInteger(turnId)) next.lastSettledTurnId = turnId;
  return {
    state: next,
    settled: true,
    appliedDesireShift: next.desire - desireBefore,
    appliedRestraintShift: next.restraint - restraintBefore,
    appliedPressureShift: next.pressure - pressureBefore,
    appliedDefenseShift: next.defense - defenseBefore,
  };
}

/**
 * 手动调整一次：先懒衰减到调整时刻，再把给了目标值的属性
 * 钉到定值（渴望/调节/余韵/压力/防御钳 0〜100、忍耐极限钳 85〜100）。
 * 没给的属性取衰减后的现值进快照。目标值与当前读数（衰减
 * 视图四舍五入，界面显示的数）相同的项不算改动；一项都没
 * 改时 changed 为 false、原状态原样返回，调用方不落条目。
 * feeling、冷却期与每日额度簿记都不动——调整不覆盖她的感
 * 受、不解除冷却、不占每日积累额度，也不受单轮 ±15 与每
 * 日上限钳制。衰减锚点移到调整时刻，后续衰减从定值起算。
 */
export function applyDesireAdjustment(
  state: DesireState,
  targets: Partial<Record<DesireAttr, number>>,
  now: number,
): {
  state: DesireState;
  changed: boolean;
  changes: DesireAdjustment["changes"];
  snapshot: DesireAdjustment["snapshot"];
} {
  const decayed = decayedDesireState(state, now);
  const ranges: Record<DesireAttr, [number, number]> = {
    desire: [0, 100],
    restraint: [0, 100],
    threshold: [85, 100],
    afterglow: [0, 100],
    pressure: [0, 100],
    defense: [0, 100],
  };
  const changes: DesireAdjustment["changes"] = {};
  const next: DesireState = { ...decayed };
  for (const attr of DESIRE_ATTRS) {
    const target = targets[attr];
    if (target === undefined || !Number.isFinite(target)) continue;
    const [min, max] = ranges[attr];
    const to = clamp(Math.round(target), min, max);
    const from = Math.round(decayed[attr]);
    if (to === from) continue;
    changes[attr] = { from, to };
    next[attr] = to;
  }
  const snapshot = { ...snapshotOf(next), cooldownUntil: next.cooldownUntil };
  if (!Object.keys(changes).length) return { state, changed: false, changes, snapshot };
  next.lastSettledAt = now;
  next.loadSettledAt = now;
  return { state: next, changed: true, changes, snapshot };
}

/** 从 desire_adjustments 行的 JSON 读回一笔调整条目；形状不对返回 null。 */
export function parseDesireAdjustment(
  id: number,
  adjustedAt: number,
  changesJson: string,
  snapshotJson: string,
): DesireAdjustment | null {
  try {
    const num = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
    const rawChanges = JSON.parse(changesJson) as Record<string, unknown>;
    const rawSnapshot = JSON.parse(snapshotJson) as Partial<DesireAdjustment["snapshot"]>;
    if (
      !num(rawSnapshot.desire) ||
      !num(rawSnapshot.threshold) ||
      !num(rawSnapshot.restraint) ||
      !num(rawSnapshot.afterglow)
    )
      return null;
    const changes: DesireAdjustment["changes"] = {};
    for (const attr of DESIRE_ATTRS) {
      const entry = rawChanges[attr] as { from?: unknown; to?: unknown } | undefined;
      if (entry && num(entry.from) && num(entry.to)) changes[attr] = { from: entry.from, to: entry.to };
    }
    if (!Object.keys(changes).length) return null;
    // 四属性时代的旧条目快照没有压力/防御：按初始值钉住并标 legacy。
    const legacy = !num(rawSnapshot.pressure) || !num(rawSnapshot.defense);
    return {
      id,
      adjustedAt,
      changes,
      snapshot: {
        desire: clamp(rawSnapshot.desire, 0, 100),
        threshold: clamp(rawSnapshot.threshold, 85, 100),
        restraint: clamp(rawSnapshot.restraint, 0, 100),
        afterglow: clamp(rawSnapshot.afterglow, 0, 100),
        pressure: num(rawSnapshot.pressure) ? clamp(rawSnapshot.pressure, 0, 100) : INITIAL_PRESSURE,
        defense: num(rawSnapshot.defense) ? clamp(rawSnapshot.defense, 0, 100) : INITIAL_DEFENSE,
        cooldownUntil: num(rawSnapshot.cooldownUntil) ? rawSnapshot.cooldownUntil : null,
      },
      ...(legacy ? { legacy: true } : {}),
    };
  } catch {
    return null;
  }
}

/** 从记录的 desire_event 读回一笔流水；形状不对返回 null（当作没结算过）。 */
export function parseDesireEvent(json: string | null): DesireEvent | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<DesireEvent>;
    const num = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
    if (
      typeof raw.key !== "string" ||
      (raw.kind !== "turn" && raw.kind !== "opening" && raw.kind !== "absence")
    )
      return null;
    if (!num(raw.settledAt) || !raw.snapshot) return null;
    const snap = raw.snapshot as Partial<DesireSnapshot>;
    if (!num(snap.desire) || !num(snap.threshold) || !num(snap.restraint) || !num(snap.afterglow)) return null;
    // 四属性时代的旧流水没有压力/防御报数字段：标 legacy，
    // 重放时压力/防御按初始值起账、不追溯衰减与落压。
    const legacy = raw.legacy === true || !num(raw.pressureShift) || !num(raw.defenseShift);
    return {
      key: raw.key,
      kind: raw.kind,
      ...(raw.kind === "absence"
        ? { noteTurnId: num(raw.noteTurnId) ? raw.noteTurnId : null }
        : {}),
      desireShift: num(raw.desireShift) ? raw.desireShift : 0,
      restraintShift: num(raw.restraintShift) ? raw.restraintShift : 0,
      pressureShift: num(raw.pressureShift) ? raw.pressureShift : 0,
      defenseShift: num(raw.defenseShift) ? raw.defenseShift : 0,
      appliedDesireShift: num(raw.appliedDesireShift) ? raw.appliedDesireShift : 0,
      appliedRestraintShift: num(raw.appliedRestraintShift) ? raw.appliedRestraintShift : 0,
      appliedPressureShift: num(raw.appliedPressureShift) ? raw.appliedPressureShift : 0,
      appliedDefenseShift: num(raw.appliedDefenseShift) ? raw.appliedDefenseShift : 0,
      ...(legacy ? { legacy: true } : {}),
      released: raw.released === true,
      feeling: typeof raw.feeling === "string" && raw.feeling.trim() ? raw.feeling : null,
      settledAt: raw.settledAt,
      timezone: typeof raw.timezone === "string" ? raw.timezone : null,
      snapshot: {
        desire: snap.desire,
        threshold: snap.threshold,
        restraint: snap.restraint,
        afterglow: snap.afterglow,
        pressure: num(snap.pressure) ? snap.pressure : INITIAL_PRESSURE,
        defense: num(snap.defense) ? snap.defense : INITIAL_DEFENSE,
      },
    };
  } catch {
    return null;
  }
}

/** 从 settings 读回期初快照；形状不对返回 null。 */
export function parseOpeningBalance(json: string | null): DesireOpeningBalance | null {
  if (!json) return null;
  try {
    const raw = JSON.parse(json) as Partial<DesireOpeningBalance>;
    if (raw.kind !== "opening_balance" || !raw.state) return null;
    const state = parseDesireState(JSON.stringify(raw.state));
    if (!state) return null;
    return openingBalanceOf(state);
  } catch {
    return null;
  }
}

/**
 * 重放事件账：从期初状态起，结算流水与手动调整条目按原始
 * 时刻同一时间线合并逐笔重算（衰减、冷却、每日正负上限都
 * 用各笔时刻与时区；同一毫秒结算在调整之前）。调整条目把
 * 六属性与冷却期钉回它的快照绝对值，不覆盖 feeling、不动
 * 每日额度簿记——删它之前的轮次，定值不飘；删条目本身，
 * 账目回退到没有这次调整的样子。感受回退到剩余流水最后一
 * 次新写的，没有就回到期初的感受（期初也没有则为空）。返
 * 回重放后的状态（写回缓存）与改写过快照/实际入账量的流
 * 水（写回各轮记录）；调整条目记的是绝对值，重放不改写。
 * 没有流水也没有条目时原样返回期初状态。released 的残值
 * 与新极限取原流水快照，不重掷。四属性时代的旧流水/旧条目
 * （legacy）重放时压力/防御钉住不动（期初按初始值起账、
 * 旧条目快照即初始值），衰减与落压不追溯到旧历史。
 */
export function replayDesire(
  opening: DesireOpeningBalance,
  events: DesireEvent[],
  adjustments: DesireAdjustment[] = [],
): { state: DesireState; events: DesireEvent[] } {
  type Entry =
    | { at: number; order: 0; event: DesireEvent }
    | { at: number; order: 1; adjustment: DesireAdjustment };
  const ordered: Entry[] = [
    ...events.map((event): Entry => ({ at: event.settledAt, order: 0, event })),
    ...adjustments.map((adjustment): Entry => ({ at: adjustment.adjustedAt, order: 1, adjustment })),
  ].sort(
    (a, b) =>
      a.at - b.at ||
      a.order - b.order ||
      (a.order === 0 && b.order === 0
        ? a.event.key < b.event.key
          ? -1
          : a.event.key > b.event.key
            ? 1
            : 0
        : a.order === 1 && b.order === 1
          ? a.adjustment.id - b.adjustment.id
          : 0),
  );
  if (!ordered.length) return { state: { ...opening.state }, events: [] };
  // 期初的 lastSettledKey 是事件账上线前的旧簿记，不挡流水重放。
  let state: DesireState = { ...opening.state, lastSettledKey: null };
  const replayed: DesireEvent[] = [];
  for (const entry of ordered) {
    if (entry.order === 1) {
      const { adjustment } = entry;
      const decayed = decayedDesireState(state, adjustment.adjustedAt);
      state = {
        ...decayed,
        desire: adjustment.snapshot.desire,
        threshold: adjustment.snapshot.threshold,
        restraint: adjustment.snapshot.restraint,
        afterglow: adjustment.snapshot.afterglow,
        pressure: adjustment.snapshot.pressure,
        defense: adjustment.snapshot.defense,
        cooldownUntil: adjustment.snapshot.cooldownUntil,
        lastSettledAt: adjustment.adjustedAt,
        // 旧条目不追溯压力/防御衰减锚点（快照是初始值）。
        loadSettledAt: adjustment.legacy ? state.loadSettledAt : adjustment.adjustedAt,
        lastSettledKey: `adjustment:${adjustment.id}`,
      };
      continue;
    }
    const { event } = entry;
    state = { ...state, timezone: event.timezone ?? state.timezone };
    const before = state;
    const result = settleDesire(
      state,
      {
        desireShift: event.desireShift,
        restraintShift: event.restraintShift,
        pressureShift: event.pressureShift,
        defenseShift: event.defenseShift,
        released: event.released,
        ...(event.feeling ? { feeling: event.feeling } : {}),
      },
      event.key,
      event.settledAt,
      event.released ? { desire: event.snapshot.desire, threshold: event.snapshot.threshold } : undefined,
    );
    state = result.state;
    if (event.legacy) {
      // 旧流水没有压力/防御报数：这两项与每日额度、衰减锚点
      // 钉回结算前，不把衰减/落压追溯进旧历史。
      state = {
        ...state,
        pressure: before.pressure,
        defense: before.defense,
        dayPressureUp: before.dayPressureUp,
        dayPressureDown: before.dayPressureDown,
        dayDefenseUp: before.dayDefenseUp,
        dayDefenseDown: before.dayDefenseDown,
        loadSettledAt: before.loadSettledAt,
      };
    }
    replayed.push({
      ...event,
      appliedDesireShift: result.appliedDesireShift,
      appliedRestraintShift: result.appliedRestraintShift,
      appliedPressureShift: event.legacy ? 0 : result.appliedPressureShift,
      appliedDefenseShift: event.legacy ? 0 : result.appliedDefenseShift,
      snapshot: snapshotOf(state),
    });
  }
  return { state, events: replayed };
}

/** 设置面板方向箭头看的窗口：最近几笔结算流水。 */
export const DESIRE_TREND_WINDOW = 5;

/**
 * 六属性最近的变化方向（设置面板数值旁的 ←/→，1 涨、−1 落、
 * 0 基本没动不显示）：取最近 DESIRE_TREND_WINDOW 笔结算流水
 * 的净变化——一轮太噪（日常延续每轮 +0〜2，箭头会随最后一句
 * 翻面），按天窗口又随当天聊多聊少忽长忽短；五笔约是一段
 * 对话的量，方向说的是「这阵子在往哪走」。每笔的变化量是它
 * 的结算后快照减去账本时间线上紧挨着它的上一笔快照（期初、
 * 上一笔流水或手动调整条目），六属性一视同仁——忍耐极限只在
 * 周期重掷时动、余韵在满足后升起再随结算衰减，箭头照实显
 * 示，结算时套上的闲置衰减也算进这一笔的落差。手动调整条
 * 目本身不计：那是主人定值，不是她在相处里动起来的，计进去
 * 箭头说的是主人的手；但调整后的快照作下一笔流水的起点，
 * 调整的跳变不会漏进后续流水的变化量。净变化绝对值不足
 * 0.5（显示的整数读数都不会因此变）算基本没动。只从账本
 * 流水现算，不新存状态。
 */
export function desireTrend(
  opening: DesireOpeningBalance,
  events: DesireEvent[],
  adjustments: DesireAdjustment[] = [],
): Record<DesireAttr, -1 | 0 | 1> {
  type Entry =
    | { at: number; order: 0; event: DesireEvent }
    | { at: number; order: 1; adjustment: DesireAdjustment };
  const ordered: Entry[] = [
    ...events.map((event): Entry => ({ at: event.settledAt, order: 0, event })),
    ...adjustments.map((adjustment): Entry => ({ at: adjustment.adjustedAt, order: 1, adjustment })),
  ].sort(
    (a, b) =>
      a.at - b.at ||
      a.order - b.order ||
      (a.order === 0 && b.order === 0
        ? a.event.key < b.event.key
          ? -1
          : a.event.key > b.event.key
            ? 1
            : 0
        : a.order === 1 && b.order === 1
          ? a.adjustment.id - b.adjustment.id
          : 0),
  );
  const deltas: Record<DesireAttr, number>[] = [];
  let prev: DesireSnapshot = opening.snapshot;
  for (const entry of ordered) {
    if (entry.order === 1) {
      prev = entry.adjustment.snapshot;
      continue;
    }
    const snap = entry.event.snapshot;
    deltas.push(
      Object.fromEntries(DESIRE_ATTRS.map((attr) => [attr, snap[attr] - prev[attr]])) as Record<
        DesireAttr,
        number
      >,
    );
    prev = snap;
  }
  const net = Object.fromEntries(DESIRE_ATTRS.map((attr) => [attr, 0])) as Record<
    DesireAttr,
    number
  >;
  for (const delta of deltas.slice(-DESIRE_TREND_WINDOW))
    for (const attr of DESIRE_ATTRS) net[attr] += delta[attr];
  return Object.fromEntries(
    DESIRE_ATTRS.map((attr) => [attr, net[attr] >= 0.5 ? 1 : net[attr] <= -0.5 ? -1 : 0]),
  ) as Record<DesireAttr, -1 | 0 | 1>;
}
