// 沈青禾角色包（客户端）：表情集、构图参数、界面文案、主题色板，
// 组装成皮肤代码认的接缝形状。client/src/pack.ts 末尾的绑定指向
// 这里的导出。
//
// 表情素材在 ./faces/：十种表情 + 闭眼帧，同一张基准图（抱小苗
// 那张，1152×2048）只改面部。没有设定图，settingSheet 为 null。
import { identity } from "../../../server/src/character-pack/identity";
import type { ClientCharacterPack } from "../pack";
import { copy } from "./copy";
import { themeCss } from "./theme";
import angry from "./faces/angry.webp";
import happy from "./faces/happy.webp";
import laugh from "./faces/laugh.webp";
import neutral from "./faces/neutral.webp";
import sad from "./faces/sad.webp";
import shy from "./faces/shy.webp";
import sleepy from "./faces/sleepy.webp";
import surprised from "./faces/surprised.webp";
import thinking from "./faces/thinking.webp";
import troubled from "./faces/troubled.webp";
import closed from "./faces/closed.webp";

export const qingheClientPack: ClientCharacterPack = {
  identity,
  faces: {
    neutral,
    happy,
    laugh,
    shy,
    surprised,
    sad,
    angry,
    thinking,
    troubled,
    sleepy,
  },
  closedFace: closed,
  // 构图参数按基准图实测（1152×2048）：aspect 为高宽比，faceCenterX
  // 为脸心在图宽的比例（0.446），anchorX 为脸心锚到画面宽的比例，
  // blinkEyes 为两眼遮罩中心与半径（图内比例，两眼
  // (0.368, 0.297)/(0.496, 0.280)，只盖眼睑眼球、眉毛在外），
  // bandShift 跟着下巴/肩/胸带走，先填 0。subjectWindow 为呼吸/
  // 摆动的主体窗，按轮廓实测：头发外缘 x≈0.23–0.77（中心 0.50、
  // 半宽 0.26）、躯干与手臂 x≈0.23–0.90（中心 0.56、半宽 0.31，
  // 右袖外缘落在羽化带里）、发顶 y≈0.115；窗外温室背景静止。
  framing: {
    aspect: 2048 / 1152,
    fitHeight: true,
    faceCenterX: 0.446,
    anchorX: 0.5,
    bandShift: 0,
    subjectWindow: [0.5, 0.26, 0.56, 0.31, 0.115],
    blinkEyes: [
      [0.368, 0.297, 0.042, 0.016],
      [0.496, 0.28, 0.042, 0.016],
    ],
  },
  settingSheet: null,
  copy,
  themeCss,
  storageKeys: {
    scene: "qinghe:scene",
    sound: "qinghe:sound-enabled",
    voicePlayed: "qinghe:voice-played",
    outbox: "qinghe:queued-messages",
    logView: "qinghe:log-view",
    desireStateView: "qinghe:desire-state-view",
    composerDraft: "qinghe:composer-draft",
    letterView: "qinghe:letter-view",
  },
  widget: {
    background: "linear-gradient(160deg, #2e4a38, #16241a)",
    color: "#f3efe4",
    ring: "rgba(169, 199, 155, 0.7)",
    cropPosition: "45% 22%",
  },
};
