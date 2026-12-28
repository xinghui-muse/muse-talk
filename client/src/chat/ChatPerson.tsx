// 共用移植：worldsim-web 仓库 packages/web/src/Chat.tsx 的
// ChatPerson（近景人物层）整块移植，同步基线 worldsim-web@262c081。
// 表情渐变状态机、眨眼状态机、呼吸/摆动相位、shader 分带形变
// 均与仓库原文一致；worldsim 聊聊有修改时，拿仓库新版 ChatPerson
// 整块覆盖本文件，再按下面三处角色包适配点重新套上即可（边界与
// 同步方法见 client/src/chat/SYNC.md）：
//
// 适配 1（构图）：framing.fitHeight —— 当前角色是半身近景，图高贴满
//   画面、脸心锚定（faceCenterX → anchorX）；仓库原构图是竖图按
//   旧方形构图对齐眼睛（widthRatio/eyeX/eyeY/anchorShiftY），
//   fitHeight 为假时走仓库原公式，一字未改。
// 适配 2（图外区域）：宽屏两侧由虚化的同一张图补满（静态层
//   backdrop 常驻画布之下），shader 图外透明羽化露出它；仓库原版
//   是边缘像素延展渐糊 + 暖色混合（白厅素材），夜景素材上会露
//   亮带，故不用。shader 其余部分与仓库一致。
// 适配 3（黑帧守卫）：个别桌面 GPU/驱动会让 WebGL 呈现黑帧
//   （本空间实测过），启动后回读像素验证，连续黑帧就停掉画布
//   退回静态表情图。仓库原版没有这层。
// 适配 4（主体窗）：仓库原版位移只有竖向分带、没有横向范围，
//   整行背景跟着呼吸/摆动一起形变（扩胸位移向两边线性增大，
//   背景边缘反而最大）。这里给位移乘一个人物主体窗
//   （framing.subjectWindow，角色包按基准图轮廓实测）：窗内全
//   强度，窗外羽化衰减到零，背景静止；羽化带平滑过渡，人物
//   边缘不撕裂。扩胸中心也改用躯干中心，不再写死 0.52。
// 另外样式类名用本空间的 style.ts（chat-person-*），不用仓库的
// Tailwind 类名；props 把仓库的 pack 配置（chat/packId/
// expressionUrl）换成直接传入的 expressions/closedEyes/framing，
// 字段与仓库 pack 的 framing 同名同义。
import { useEffect, useRef, useState } from "react";
import {
  BLINK_CLOSE,
  BLINK_HOLD,
  BLINK_OPEN,
  EMOTIONS,
  EXPRESSION_FADE,
  type Emotion,
} from "./timing";

/** 与 worldsim-web pack 的 framing 同名同义；fitHeight/faceCenterX/
 *  anchorX 是半身构图的适配扩展（适配 1），subjectWindow 是主体窗
 *  适配扩展（适配 4），当前角色包都在用。 */
export type ChatFraming = {
  /** 素材高宽比（高/宽）。 */
  aspect: number;
  /** 仓库原构图：显示宽 = min(122vw, 88svh) × widthRatio。 */
  widthRatio?: number;
  /** 仓库原构图：眼睛在图内的 x（0..1）。 */
  eyeX?: number;
  /** 仓库原构图：眼睛在图内的 y（0..1）。 */
  eyeY?: number;
  /** 仓库原构图：眼睛锚点整体上下移（视口高比例）。 */
  anchorShiftY?: number;
  /** shader 分带整体上下移，跟着角色的下巴/衣领/胸带走。 */
  bandShift?: number;
  /**
   * 呼吸/摆动只作用的人物主体窗：
   * [头中心x, 头半宽, 躯干中心x, 躯干半宽, 发顶y]（图内比例）。
   * 半宽是全强度范围，窗外再羽化一段衰减到零，背景保持静止；
   * 发顶以上同样羽化衰减。按基准图轮廓实测（头发/肩臂的外缘
   * 定半宽），缺省按居中人物估。
   */
  subjectWindow?: [number, number, number, number, number];
  /** 眨眼遮罩：两只眼睛各自 [中心x, 中心y, 半径x, 半径y]（图内比例）。 */
  blinkEyes: [[number, number, number, number], [number, number, number, number]];
  /** 角色包适配：图高贴满画面，脸心锚定。 */
  fitHeight?: boolean;
  /** fitHeight 时脸的中心在图宽的比例。 */
  faceCenterX?: number;
  /** fitHeight 时脸心锚到画面宽的比例。 */
  anchorX?: number;
};

/* ================= 近景人物层 =================
   WebGL 位移场局部形变：呼吸时肩颈微升、头带延迟轻晃、裙身滞后，
   位移 1-2px 量级，相位连续无循环接缝；眨眼用闭眼帧的眼部区域
   羽化叠加；表情切换在 shader 里纯交叉淡化（逐句、thinking
   与回落平静统一约 800ms，不伴随眨眼）；
   近景图按人脸锚点对齐旧方形构图——
   眼睛落点与气泡相对位置不变，衣裙自然向下续到气泡与输入框
   之后；素材比例走 framing.aspect（Angela 竖图 1088×2368、
   玛莲娜半身图 1010×1177 都按真实比例，绝不拉伸），图外区域
   由原图边缘像素延展渐糊补满。
   WebGL 不可用或减少动效时静态图照常显示。 */

const VERT = `
attribute vec2 aPos;
varying vec2 vP;
void main() {
  vP = vec2(aPos.x * 0.5 + 0.5, 0.5 - aPos.y * 0.5);
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

const FRAG = `
precision highp float;
varying vec2 vP;
uniform sampler2D uTexA;
uniform sampler2D uTexB;
uniform sampler2D uTexC;
uniform sampler2D uTexTo;
uniform sampler2D uClosed;
uniform vec4 uRect;
uniform vec3 uWeights;
uniform float uFade;
uniform float uBreath;
uniform float uBreathLate;
uniform float uSway;
uniform float uSkirt;
uniform float uAmp;
uniform float uBlink;
uniform vec4 uEye1;
uniform vec4 uEye2;
uniform float uBandShift;
uniform vec4 uSubject;
uniform float uSubjectTop;

float band(float v, float a, float b, float c, float d) {
  return smoothstep(a, b, v) * smoothstep(d, c, v);
}

// 人物主体窗（适配 4）：位移只作用于人物，背景静止。中心与
// 半宽从头（发宽）平滑过渡到躯干（肩臂宽），窗内全强度，
// 窗外羽化 0.08 图宽衰减到零——羽化带落在人物轮廓外侧的
// 背景里，位移梯度摊在这一带上，边缘不撕裂、不错位；
// 发顶以上同样羽化，头顶的背景不跟着晃。
float subjectMask(float x, float v, float bv) {
  float t = smoothstep(0.40, 0.56, bv);
  float cx = mix(uSubject.x, uSubject.z, t);
  float hw = mix(uSubject.y, uSubject.w, t);
  float side = 1.0 - smoothstep(hw, hw + 0.08, abs(x - cx));
  float top = smoothstep(uSubjectTop - 0.07, uSubjectTop + 0.03, v);
  return side * top;
}

void main() {
  vec2 uv = (vP - uRect.xy) / uRect.zw;
  vec2 cuv = clamp(uv, vec2(0.0), vec2(1.0));
  float dist = length(uv - cuv);
  float v = cuv.y;
  // 竖图 UV：脸在上部（发顶 0.02、眼 0.21-0.23、下巴 0.36），
  // 衣领 0.39-0.44，肩 0.44-0.52，胸 0.50-0.65。分带与幅度
  // 对照独立 Angela 聊天空间的 PersonCanvas：头整块刚性微晃
  // （下巴以上权重全满、颈部渐变，不让下颌滞后额头剪切脸），
  // 呼吸扩胸只在胸带、肩颈纵向微升，滞后摆动在裙身下部
  // （远离脸，不在发顶与脸互相剪切），底部固定。
  // 分带按 Angela 竖图定的解剖位置；另一位角色的构图整体上下
  // 错开时，uBandShift 把分带跟着角色的下巴/衣领/胸带一起移。
  float bv = v - uBandShift;
  float wHead = smoothstep(0.44, 0.34, bv);
  float wChest = band(bv, 0.46, 0.54, 0.64, 0.74);
  float wShoulder = band(bv, 0.40, 0.46, 0.52, 0.60);
  float wSkirt = smoothstep(0.62, 0.80, bv) * smoothstep(1.0, 0.92, bv);
  float anchor = smoothstep(0.98, 0.88, v);

  // 扩胸以躯干中心为原点向两侧展开；全部位移乘主体窗，
  // 窗外（两侧与头顶的背景）位移严格为零。
  float wSubject = subjectMask(cuv.x, v, bv);
  float dx = (cuv.x - uSubject.z) * 0.010 * wChest * uBreath
    + uSway * 0.0018 * wHead
    - (bv - 0.38) * 1.4 * 0.0027 * uSway * wHead
    + uSkirt * 0.0016 * wSkirt
    + uSkirt * 0.0005 * wChest;
  float dy = -0.0011 * wShoulder * uBreath
    - 0.0009 * wHead * uBreathLate
    - 0.0004 * wChest * uBreath;
  vec2 suv = cuv - vec2(dx, dy) * uAmp * anchor * wSubject;

  vec4 base = texture2D(uTexA, suv) * uWeights.x
    + texture2D(uTexB, suv) * uWeights.y
    + texture2D(uTexC, suv) * uWeights.z;
  vec4 col = mix(base, texture2D(uTexTo, suv), uFade);

  if (uBlink > 0.001) {
    // 双眼各自一个羽化椭圆，只盖眼部。中心按中性帧实测：角色头
    // 微倾，右眼（观者左）虹膜中心 (0.347, 0.225)、左眼
    // (0.539, 0.209)，眼裂中心略偏外侧，遮罩中心取两者之间，
    // 保证内外眼角都在全强度区内、闭合时不残留眼白。羽化只在
    // 外圈一小段；闭眼帧以中性帧为底合成、眼部校过色，遮罩
    // 边缘与中性皮肤同色，不留色差接缝。
    vec2 e1 = (suv - uEye1.xy) / uEye1.zw;
    vec2 e2 = (suv - uEye2.xy) / uEye2.zw;
    float mask = max(smoothstep(1.0, 0.72, length(e1)), smoothstep(1.0, 0.72, length(e2)));
    vec3 closed = texture2D(uClosed, suv).rgb;
    col.rgb = mix(col.rgb, closed, uBlink * mask);
  }

  // 角色包适配 2：图外区域（宽屏两侧）透明羽化，露出画布底下
  // 虚化的同一张图，边缘同源无痕。仓库原版在这里做边缘像素
  // 延展渐糊并混入暖色，夜景素材上会露亮带，故不用。
  float alpha = 1.0 - smoothstep(0.0, 0.02, dist);
  gl_FragColor = vec4(col.rgb, alpha);
}
`;

export function ChatPerson({
  emotion,
  speaking,
  idle,
  expressions,
  closedEyes,
  framing,
  alt,
}: {
  emotion: Emotion;
  speaking: boolean;
  idle: boolean;
  expressions: Record<Emotion, string>;
  closedEyes: string;
  framing: ChatFraming;
  alt: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [glActive, setGlActive] = useState(false);
  const propsRef = useRef({ emotion, speaking, idle });
  propsRef.current = { emotion, speaking, idle };
  // 表情切换 = 800ms 纯平滑渐变，不伴随眨眼。fadeRef 记
  // 进行中的渐变：base 是当前画面实际的混合（至多三张带权重，
  // 中途改目标就把这一刻的混合折成新 base，不跳变），to 是
  // 目标脸。
  const fadeRef = useRef<{
    base: { emotion: Emotion; weight: number }[];
    to: Emotion; start: number; dur: number;
  }>({ base: [{ emotion, weight: 1 }], to: emotion, start: 0, dur: 1 });

  useEffect(() => {
    const prev = fadeRef.current;
    if (prev.to === emotion) return;
    const now = performance.now();
    const t = Math.min(1, Math.max(0, (now - prev.start) / prev.dur));
    const sm = t * t * (3 - 2 * t);
    const weights = new Map<Emotion, number>();
    for (const b of prev.base) {
      weights.set(b.emotion, (weights.get(b.emotion) ?? 0) + b.weight * (1 - sm));
    }
    weights.set(prev.to, (weights.get(prev.to) ?? 0) + sm);
    const kept = [...weights.entries()]
      .filter(([, w]) => w > 0.001)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3);
    const total = kept.reduce((sum, [, w]) => sum + w, 0) || 1;
    fadeRef.current = {
      base: kept.map(([e, w]) => ({ emotion: e, weight: w / total })),
      to: emotion, start: now, dur: EXPRESSION_FADE,
    };
  }, [emotion]);

  // 静态回退（无 WebGL）走同一套：新表情图 CSS 交叉淡化
  // 800ms，不伴随眨眼；减少动效时直接换图（expr-fade 在
  // theme.css 里对减少动效关掉）。

  // 十一张图提前解码：渐变开始时新脸必须已经就绪，
  // 静态回退与减少动效的直接换图也靠它不闪白。
  useEffect(() => {
    for (const e of EMOTIONS) {
      const url = expressions[e];
      if (url) {
        const img = new Image();
        img.src = url;
        img.decode?.().catch(() => { /* 加载兜底 */ });
      }
    }
    if (closedEyes) {
      const img = new Image();
      img.src = closedEyes;
      img.decode?.().catch(() => { /* 加载兜底 */ });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const gl = canvas.getContext("webgl", {
      alpha: true, premultipliedAlpha: false, antialias: false,
    });
    if (!gl) return;

    let disposed = false;
    let raf = 0;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type);
      if (!sh) return null;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return gl.getShaderParameter(sh, gl.COMPILE_STATUS) ? sh : null;
    };
    const vs = compile(gl.VERTEX_SHADER, VERT);
    const fs = compile(gl.FRAGMENT_SHADER, FRAG);
    const prog = gl.createProgram();
    if (!vs || !fs || !prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);
    const uni = (name: string) => gl.getUniformLocation(prog, name);
    const u = {
      texA: uni("uTexA"), texB: uni("uTexB"), texC: uni("uTexC"), texTo: uni("uTexTo"),
      closed: uni("uClosed"), rect: uni("uRect"), weights: uni("uWeights"),
      fade: uni("uFade"), breath: uni("uBreath"), breathLate: uni("uBreathLate"),
      sway: uni("uSway"), skirt: uni("uSkirt"), amp: uni("uAmp"), blink: uni("uBlink"),
      eye1: uni("uEye1"), eye2: uni("uEye2"), bandShift: uni("uBandShift"),
      subject: uni("uSubject"), subjectTop: uni("uSubjectTop"),
    };
    // 构图锚点按角色配置（缺省 Angela 实测值）：眨眼遮罩中心贴
    // 虹膜，分带跟着角色的解剖位置走。
    const eye1 = framing.blinkEyes[0];
    const eye2 = framing.blinkEyes[1];
    gl.uniform4f(u.eye1, eye1[0], eye1[1], eye1[2], eye1[3]);
    gl.uniform4f(u.eye2, eye2[0], eye2[1], eye2[2], eye2[3]);
    gl.uniform1f(u.bandShift, framing.bandShift ?? 0);
    // 主体窗缺省按居中人物估（扩胸中心回到原版的 0.52）；
    // 角色包给了实测轮廓就用包里的。
    const subject = framing.subjectWindow ?? [0.52, 0.28, 0.52, 0.34, 0.03];
    gl.uniform4f(u.subject, subject[0], subject[1], subject[2], subject[3]);
    gl.uniform1f(u.subjectTop, subject[4]);
    gl.uniform1i(u.texA, 0);
    gl.uniform1i(u.texB, 1);
    gl.uniform1i(u.texC, 2);
    gl.uniform1i(u.texTo, 3);
    gl.uniform1i(u.closed, 4);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

    const textures = new Map<string, WebGLTexture>();
    const loadTexture = (key: string, src: string | null) => {
      if (!src) return;
      const img = new Image();
      img.onload = () => {
        if (disposed) return;
        const tex = gl.createTexture();
        if (!tex) return;
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        textures.set(key, tex);
      };
      img.src = src;
      // 十一张竖图提前解码，逐句切表情时纹理已就绪。
      img.decode?.().catch(() => { /* onload 兜底 */ });
    };
    for (const e of EMOTIONS) loadTexture(e, expressions[e]);
    loadTexture("closed", closedEyes);

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 1.75);
      const w = Math.max(1, Math.round(parent.clientWidth * dpr));
      const h = Math.max(1, Math.round(parent.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
    };
    resize();
    const observer = new ResizeObserver(resize);
    if (canvas.parentElement) observer.observe(canvas.parentElement);

    let breathPhase = Math.random() * Math.PI * 2;
    let swayPhase = Math.random() * Math.PI * 2;
    let period = 4.2;
    let amp = 1;
    let nextBlinkAt = performance.now() + 6000 + Math.random() * 4000;
    let blinkStart = -1;
    let doubleBlink = false;
    let last = performance.now();
    let active = false;
    // 角色包适配 3：黑帧守卫。个别桌面 GPU/驱动会让 WebGL 呈现
    // 黑帧（手机和软件渲染都正常）；画布是透明底、静态表情图
    // 一直留在底下，再回读像素验证画布真的画出了人，连续两次
    // 黑就停掉画布、退回静态图。采样点落在脸、窗外夜色和沙发
    // 上，正常画面不会全黑。
    let frameCount = 0;
    let blackStrikes = 0;
    let stopped = false;
    const pixel = new Uint8Array(4);
    const canvasLooksBlack = () => {
      if (gl.getError() !== gl.NO_ERROR) return true;
      const w = canvas.width;
      const h = canvas.height;
      if (!w || !h) return true;
      const points: [number, number][] = [
        [0.52, 0.75],
        [0.2, 0.7],
        [0.8, 0.4],
      ];
      return points.every(([fx, fy]) => {
        gl.readPixels(
          Math.min(w - 1, Math.floor(w * fx)),
          Math.min(h - 1, Math.floor(h * fy)),
          1,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          pixel,
        );
        return Math.max(pixel[0] ?? 0, pixel[1] ?? 0, pixel[2] ?? 0) < 20;
      });
    };

    const blinkValue = (now: number): number => {
      if (blinkStart < 0) return 0;
      const t = now - blinkStart;
      if (t < 0) return 0;
      // 整次约 340ms：闭合与睁开都放缓，全闭多停一拍——240ms
      // 的利落眨法在脸上像闪一下，沉静些更配气质。
      if (t < BLINK_CLOSE) return t / BLINK_CLOSE;
      if (t < BLINK_CLOSE + BLINK_HOLD) return 1;
      if (t < BLINK_CLOSE + BLINK_HOLD + BLINK_OPEN) {
        return 1 - (t - BLINK_CLOSE - BLINK_HOLD) / BLINK_OPEN;
      }
      blinkStart = -1;
      if (doubleBlink) {
        doubleBlink = false;
        blinkStart = now + 450 + Math.random() * 150;
      }
      return 0;
    };

    const frame = (now: number) => {
      if (stopped) return;
      raf = requestAnimationFrame(frame);
      const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
      last = now;
      const { emotion: emo, speaking: spk, idle: isIdle } = propsRef.current;
      const fade = fadeRef.current;
      // 纹理没到齐不冻结画面：目标表情还没加载完时暂停渐变
      // 的时钟、继续画当前混合（呼吸照常），到了再走，不先
      // 冻住再跳。闭眼帧没到只是暂时不眨。
      const texNeutral = textures.get("neutral");
      if (!texNeutral) return;
      const texToReal = textures.get(fade.to);
      if (!texToReal) {
        fade.start += dt * 1000;
      }
      const baseTex = [0, 1, 2].map((i) => {
        const entry = fade.base[i];
        return entry ? (textures.get(entry.emotion) ?? texNeutral) : texNeutral;
      });
      const texTo = texToReal ?? baseTex[0] ?? texNeutral;
      const texClosed = textures.get("closed");
      const baseWeights = [0, 1, 2].map((i) => fade.base[i]?.weight ?? 0);

      const targetPeriod = emo === "sleepy" ? 5.6 : spk ? 3.4 : 4.2;
      const targetAmp = emo === "sleepy" ? 1.35 : spk ? 1.12 : 1;
      const ease = 1 - Math.exp(-dt * 1.6);
      period += (targetPeriod - period) * ease;
      amp += (targetAmp - amp) * ease;
      breathPhase += (dt * Math.PI * 2) / period;
      swayPhase += (dt * Math.PI * 2) / 8.4;

      // 眨眼只在安静待机：平静表情、渐变已完成且 idle 时，
      // 6–10 秒一次、整次约 340ms。表情切换（逐句、thinking、
      // 停留后回落平静）只走 800ms 渐变，不伴随眨眼；不在
      // 待机条件时取消进行中的眨眼并重置计时，回到平静待机
      // 后重新起算，不紧接着补眨一次。
      let blink = 0;
      const fadeDone = now - fade.start >= fade.dur;
      const canBlink =
        isIdle && emo === "neutral" && fade.to === "neutral" && fadeDone;
      if (!canBlink) {
        blinkStart = -1;
        doubleBlink = false;
        nextBlinkAt = now + 6000 + Math.random() * 4000;
      } else if (blinkStart < 0 && now >= nextBlinkAt) {
        blinkStart = now;
        doubleBlink = Math.random() < 0.06;
        nextBlinkAt = now + 6000 + Math.random() * 4000;
      }
      blink = blinkValue(now);

      // 近景图位置：以旧方形构图为基准对齐人脸——旧图宽
      // min(122vw, 88svh)、顶边下移 7% 视口高，头发占图宽 50.1%、
      // 左眼（观者右）在图内 (0.571, 0.399)；Angela 竖图头发占
      // 图宽 57.4%、左眼在 (0.537, 0.207)、高宽比 2368/1088。
      // 按 widthRatio 缩放并让眼睛落点重合，脸的大小位置与气泡
      // 相对关系不变。素材高宽比走 framing.aspect（缺省 Angela
      // 竖图）：接近方形的半身图（玛莲娜 1010×1177）按真实比例
      // 显示，绝不拉伸人物凑竖幅；图外区域由 shader 边缘延展
      // 渐糊补满。anchorShiftY 把眼睛锚点整体上下移（视口高
      // 比例），半身图上提一点，头顶留呼吸、气泡不碰脸。
      // 角色包适配 1：fitHeight 时图高贴满画面、脸心锚到画面
      // anchorX 处，窄屏裁两侧、宽屏整图落进画面（两侧由虚化
      // 底图补，见适配 2）；下巴位置随图高固定，气泡槽顶边在
      // 它下方。
      const parent = canvas.parentElement;
      const cw = parent?.clientWidth ?? 1;
      const ch = parent?.clientHeight ?? 1;
      let dispW: number;
      let dispH: number;
      let ox: number;
      let oy: number;
      if (framing.fitHeight) {
        const dispWpx = ch / framing.aspect;
        const desired = (framing.anchorX ?? 0.52) * cw - (framing.faceCenterX ?? 0.5) * dispWpx;
        const lo = Math.min(0, cw - dispWpx);
        const hi = Math.max(0, cw - dispWpx);
        dispW = dispWpx / cw;
        dispH = 1;
        ox = Math.min(hi, Math.max(lo, desired)) / cw;
        oy = 0;
      } else {
        const sqW = Math.min(cw * 1.22, ch * 0.88);
        const dispWpx = sqW * (framing.widthRatio ?? (0.501 / 0.574));
        const dispHpx = dispWpx * framing.aspect;
        const eyeX = (cw - sqW) / 2 + 0.571 * sqW;
        const eyeY = ch * (0.07 + (framing.anchorShiftY ?? 0)) + 0.399 * sqW;
        dispW = dispWpx / cw;
        dispH = dispHpx / ch;
        ox = (eyeX - (framing.eyeX ?? 0.537) * dispWpx) / cw;
        oy = (eyeY - (framing.eyeY ?? 0.207) * dispHpx) / ch;
      }

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, baseTex[0] ?? texTo);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, baseTex[1] ?? texTo);
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, baseTex[2] ?? texTo);
      gl.activeTexture(gl.TEXTURE3);
      gl.bindTexture(gl.TEXTURE_2D, texTo);
      gl.activeTexture(gl.TEXTURE4);
      gl.bindTexture(gl.TEXTURE_2D, texClosed ?? texTo);
      gl.uniform4f(u.rect, ox, oy, dispW, dispH);
      gl.uniform3f(u.weights, baseWeights[0] ?? 1, baseWeights[1] ?? 0, baseWeights[2] ?? 0);
      const fadeT = Math.min(1, Math.max(0, (now - fade.start) / fade.dur));
      gl.uniform1f(u.fade, fadeT * fadeT * (3 - 2 * fadeT));
      gl.uniform1f(u.breath, Math.sin(breathPhase));
      gl.uniform1f(u.breathLate, Math.sin(breathPhase - 0.7));
      gl.uniform1f(u.sway, Math.sin(swayPhase));
      gl.uniform1f(u.skirt, Math.sin(swayPhase - 1.1));
      gl.uniform1f(u.amp, amp);
      const blinkClamped = texClosed ? Math.min(1, Math.max(0, blink)) : 0;
      gl.uniform1f(u.blink, blinkClamped * blinkClamped * (3 - 2 * blinkClamped));
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

      // 角色包适配 3：回读必须紧跟绘制（同一任务里缓冲还没被
      // 合成清掉）。验证通过才让画布盖住静态图；黑帧就一直留
      // 着静态图，连续两次黑彻底停掉画布，不再重试。
      frameCount += 1;
      if (
        frameCount === 2 ||
        frameCount === 30 ||
        frameCount % 600 === 0 ||
        (blackStrikes > 0 && frameCount % 30 === 0)
      ) {
        if (canvasLooksBlack()) {
          blackStrikes += 1;
          if (blackStrikes >= 2) {
            stopped = true;
            cancelAnimationFrame(raf);
            setGlActive(false);
            return;
          }
        } else {
          blackStrikes = 0;
          if (!active) {
            active = true;
            setGlActive(true);
          }
        }
      }
    };
    raf = requestAnimationFrame(frame);

    const onLost = (e: Event) => {
      e.preventDefault();
      cancelAnimationFrame(raf);
      setGlActive(false);
    };
    canvas.addEventListener("webglcontextlost", onLost);

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      observer.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const staticUrl = expressions[emotion];
  const neutralUrl = expressions.neutral ?? staticUrl;
  const widthRatio = framing.widthRatio ?? (0.501 / 0.574);
  const aspect = framing.aspect;
  const anchorShiftY = framing.anchorShiftY ?? 0;
  // 静态图与 shader 同一构图公式：fitHeight 时图高贴满、脸心
  // 锚定并钳制在覆盖范围内；否则仓库原公式。
  const staticStyle = framing.fitHeight
    ? {
        height: "100%",
        aspectRatio: `${1 / aspect}`,
        left: `clamp(min(0px, calc(100% - 100svh / ${aspect})), calc(${(framing.anchorX ?? 0.52) * 100}% - 100svh / ${aspect} * ${framing.faceCenterX ?? 0.5}), max(0px, calc(100% - 100svh / ${aspect})))`,
        top: "0",
      }
    : {
        width: `calc(min(122vw, 88svh) * ${widthRatio})`,
        left: `calc(50% - min(122vw, 88svh) / 2 + min(122vw, 88svh) * 0.571 - min(122vw, 88svh) * ${widthRatio} * ${framing.eyeX ?? 0.537})`,
        top: `calc(${(0.07 + anchorShiftY) * 100}svh + min(122vw, 88svh) * 0.399 - min(122vw, 88svh) * ${widthRatio} * ${aspect} * ${framing.eyeY ?? 0.207})`,
      };
  return (
    <div className="chat-person" aria-hidden="true">
      {/* 虚化底图常驻：宽屏两侧由它补满（画布图外透明羽化露出
          它），画布没起来或黑帧被停掉时它也是静态层的底。 */}
      {neutralUrl && (
        <img src={neutralUrl} alt="" className="chat-person-backdrop" />
      )}
      {/* 静态回退（无 WebGL / 减少动效 / 纹理加载中）：同一张图
          按与 shader 相同的人脸锚点公式定位。画布接管后静态层
          撤掉，只留虚化底图。 */}
      {staticUrl && !glActive && (
        <>
          {/* 平静帧垫底，当前表情叠上交叉淡化（逐句、thinking
              与回落统一 800ms，与 shader 同一节奏，不眨眼）。 */}
          {neutralUrl && emotion !== "neutral" && (
            <img
              src={neutralUrl}
              alt=""
              className="chat-person-static"
              style={staticStyle}
            />
          )}
          <img
            key={emotion}
            src={staticUrl}
            alt=""
            className="expr-fade chat-person-static"
            style={{
              ...staticStyle,
              animationDuration: `${EXPRESSION_FADE}ms`,
            }}
          />
        </>
      )}
      <canvas ref={canvasRef} className={`chat-person-canvas${glActive ? " live" : ""}`} />
      <span className="sr-only" role="img" aria-label={alt} />
    </div>
  );
}
