// 角色包接缝（客户端）：皮肤与对话核心只认这里的契约，不写死任何
// 角色。表情集、构图参数、设定图、界面文案（名字/代词相关）、主题
// 色板全部在角色包里（character-pack/）；换角色
// = 换一个包，本文件末尾的绑定是唯一需要改的一行。服务端的对应
// 接缝在 server/src/pack.ts。完整清单见根目录 CHARACTER-PACK.md。
import type { ChatFraming } from "./chat/ChatPerson";
import type { Emotion } from "../../server/src/talk";
import type { CharacterIdentity } from "../../server/src/pack";

export type { CharacterIdentity };

/** 界面文案：凡是带角色名字/代词/场景说法的，都在角色包里。 */
export type ClientCopy = {
  /** 顶栏状态：说话中 / 刚开口 / 在听连说的话 / 等回复 / 待机。 */
  status: { speaking: string; opening: string; listening: string; waiting: string; idle: string };
  /** 她短应答后在听、等对方接着说时输入框的占位。 */
  composerListeningPlaceholder: string;
  /** 三个面板的入口名（也是面板标题）。 */
  panelLabels: { log: string; memory: string; settings: string };
  /** 等回复时的占位与气泡 aria，如「她在想」。 */
  thinking: string;
  /** 停止播放按钮的 aria。 */
  stopLabel: string;
  /** 输入框占位模板（{{name}}）。 */
  composerPlaceholder: string;
  /** 输入框 aria 模板（{{name}}）。 */
  composerAria: string;
  /** 历史面板空状态。 */
  logEmpty: string;
  /** 历史里还没回复的那句。 */
  replyMissing: string;
  /** 历史里没递到的那句（{{error}}）。 */
  replyFailed: string;
  /** 记忆面板：共享近况一节的标题。 */
  memorySharedHeading: string;
  /** 记忆面板：共享近况一节的说明。 */
  memorySharedHint: string;
  /** 记忆面板：近况还没同步时的提示。 */
  memorySharedEmpty: string;
  /** 记忆面板：聊着记住的一节标题。 */
  memoryOwnHeading: string;
  /** 记忆面板：还没记住任何事时的提示（{{name}}）。 */
  memoryOwnEmpty: string;
  /** 记忆条目的忘掉按钮。 */
  forgetLabel: string;
  /** 档案页的说明。 */
  archiveIntro: string;
  /** 设置里档案入口的说明。 */
  settingsArchiveDesc: string;
  /**
   * 设置里欲望张力状态一节的全部文案（标题带代词、属性名与
   * 含义、三条比较线、阶段名、编辑按钮、「聊过的话」里的
   * 调整标记）：机制数值由服务端给，说法在角色包。
   */
  desireState: {
    /** 一节标题，如「她此刻的状态」。 */
    heading: string;
    /** 折叠时的一句说明，安静不喧宾夺主。 */
    desc: string;
    /** 阶段一行的标签。 */
    stageLabel: string;
    /** 五个阶段名（平稳/升温/难耐/动摇/到极限）。 */
    stages: { calm: string; warming: string; aching: string; wavering: string; limit: string };
    /** 余韵正高时阶段旁的注明。 */
    afterglowHighNote: string;
    /** 她自写感受一行的标签。 */
    feelingLabel: string;
    /** 还没写过感受时的占位。 */
    feelingEmpty: string;
    /**
     * 六属性：全名、标记里用的短名、一句含义说明。比较线说明
     * （渴望过调节、压力对防御、渴望到极限）挂在各自字段下、
     * 含义说明之后，不集中成段。
     */
    attrs: Record<
      "desire" | "restraint" | "threshold" | "afterglow" | "pressure" | "defense",
      { label: string; short: string; meaning: string; comparison?: string }
    >;
    /** 进入编辑的按钮。 */
    editLabel: string;
    /** 保存编辑的按钮。 */
    saveLabel: string;
    /** 取消编辑的按钮。 */
    cancelLabel: string;
    /** 忍耐极限重掷按钮（不给填数）。 */
    rerollLabel: string;
    /** 回到初始值按钮。 */
    resetLabel: string;
    /** 编辑区的一句说明（保存才生效、条目可删回退）。 */
    editHint: string;
    /** 「聊过的话」里调整标记的开头，如「手动调整」。 */
    adjustmentLabel: string;
    /** 删除调整标记的原地确认文案。 */
    deleteAdjustmentConfirm: string;
  };
  /** 设置里时段光一节的标题与说明。 */
  sceneLabel: string;
  sceneDesc: string;
  /** 设置里清空记录的说明。 */
  clearHistoryDesc: string;
  /** 顶栏声音键的 aria（开着时点按关、关着时点按开）。 */
  soundOnLabel: string;
  soundOffLabel: string;
  /** 设置里声音一节的标题与说明。 */
  soundLabel: string;
  soundDesc: string;
  /** 设置里声音开关的两个选项。 */
  soundOn: string;
  soundOff: string;
  /** 回复一直没到时的提示。 */
  replyTimeout: string;
  /**
   * 主动留话信件式呈现的小字（气泡下方唯一控件）：leftAt 是
   * 「{{time}} 留的话」，before/after 是翻页方向的「前面/后面
   * 还有{{count}}句」，playLabel 是点气泡听当前条的 aria。
   */
  letter: {
    leftAt: string;
    before: string;
    after: string;
    playLabel: string;
  };
  /** 从没说过话、开场生成失败时的兜底句（与服务端包一致）。 */
  fallbackGreeting: string;
  /** 小组件还没读到记录时显示的招呼（档案开场白）。 */
  widgetGreeting: string;
};

/** 客户端角色包：页面用到的全部角色专属内容。 */
export type ClientCharacterPack = {
  identity: CharacterIdentity;
  /** 十种表情素材（同一基准图只改面部）。 */
  faces: Record<Emotion, string>;
  /** 闭眼帧：眨眼时只把眼部区域叠到当前表情上。 */
  closedFace: string;
  /** 构图参数：素材比例、脸心锚定、眨眼眼位、分带偏移。 */
  framing: ChatFraming;
  /** 设定图（档案页页首，点开看全图）；没有设定图的角色为 null。 */
  settingSheet: { src: string; alt: string; caption: string; openLabel: string } | null;
  copy: ClientCopy;
  /** 主题色板 CSS（时段 token、底图取景、头像裁切），皮肤样式引用它。 */
  themeCss: string;
  /** 浏览器本地存储键（沿用旧键，换包时按角色区分）。outbox 是
   *  连续对话里还没派出去的排队消息，刷新后接着排；logView 是
   *  「聊过的话」面板的界面状态（开没开、翻到哪一页、滚动锚点），
   *  刷新后回到原地；desireStateView 是设置里状态一节的展开
   *  状态与编辑中草稿，刷新后还在；composerDraft 是输入框里还
   *  没发出去的草稿，刷新后恢复，已发出的文字发送当下就清掉、
   *  不恢复，免得误触重发。 */
  storageKeys: {
    scene: string;
    sound: string;
    voicePlayed: string;
    outbox: string;
    logView: string;
    desireStateView: string;
    composerDraft: string;
    /** 留话串翻到哪一条，刷新后停在原页。 */
    letterView: string;
  };
  /** 主屏小组件的底色、字色、头像光圈与裁切位置。 */
  widget: { background: string; color: string; ring: string; cropPosition: string };
};

// 当前装的角色包。换角色只改这一行（和服务端 pack.ts 的对应绑定）。
import { qingheClientPack } from "./character-pack/index";

export const pack: ClientCharacterPack = qingheClientPack;

/** 某个表情的素材图；未知表情回落到平静。 */
export function faceOf(emotion: string): string {
  return pack.faces[emotion as Emotion] ?? pack.faces.neutral;
}
