// 皮肤：角色半身站在场景里看你，光线随一天的时间变化；角色的话
// 在下巴下方的气泡里逐句累积，输入框在最下面。这一层是全部外观，
// 换样子就改这里；角色专属内容（表情、构图、文案、色板）取自
// 角色包（client/src/pack.ts）。聊天呈现与 worldsim-web 聊聊同源
// 同构：人物层是共用移植的 chat/ChatPerson，时序在 chat/timing
// （边界见 client/src/chat/SYNC.md）。
import { useCallback, useEffect, useState } from "react";
import { ChatPerson } from "../chat/ChatPerson";
import { faceOf, pack } from "../pack";
import { sound } from "../core/sound";
import { EMOTIONS, loadLogView, talk, useTalk, type Mood } from "../core/talk";
import { Composer } from "./Composer";
import { ICONS } from "./icons";
import { LogPanel, MemoryPanel, SettingsPanel } from "./panels";
import { useScene } from "./scene";
import { Stage, type BubblePhase } from "./Stage";
import { CSS } from "./style";

const PANELS = [
  { name: "log", label: pack.copy.panelLabels.log },
  { name: "memory", label: pack.copy.panelLabels.memory },
  { name: "settings", label: pack.copy.panelLabels.settings },
] as const;

type PanelName = (typeof PANELS)[number]["name"];

function statusOf(state: { mood: Mood; waitingFor: string | null; listening: boolean }): string {
  if (state.mood === "speaking") return pack.copy.status.speaking;
  if (state.listening) return pack.copy.status.listening;
  if (state.waitingFor === "opening") return pack.copy.status.opening;
  if (state.mood === "waiting") return pack.copy.status.waiting;
  return pack.copy.status.idle;
}


export function Skin() {
  const state = useTalk();
  const { scene, choice, choose } = useScene();
  // 刷新无感：「聊过的话」上次离开时还开着，回来就还开着并
  // 回到原来的页数与滚动位置（LogPanel 按存档恢复）；手动开关
  // 过一次之后就不再算恢复打开。
  const [logRestored, setLogRestored] = useState(() => loadLogView()?.open === true);
  const [panel, setPanel] = useState<PanelName | null>(() => (logRestored ? "log" : null));
  const close = useCallback(() => {
    setLogRestored(false);
    setPanel(null);
  }, []);
  // 留话渐隐走完报核心释放排队开场；引用稳定，Stage 的渐隐
  // 计时不被重渲染重置。
  const onLetterFaded = useCallback(() => talk.letterFaded(), []);

  useEffect(() => {
    document.title = pack.identity.title;
    void talk.load();
  }, []);

  // 按钮音效：所有按钮点按一声轻响（发送是上行两声，data-blip
  // 标明）；静音键自己不出声，开声音时由 sound 给确认音。
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const button = (event.target as HTMLElement).closest("button");
      if (!button || button.disabled) return;
      const kind = button.dataset.blip;
      if (kind === "none") return;
      sound.blip(kind === "send" ? "send" : "click");
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, []);

  // 气泡渐隐的阶段：说话/等待/语音还没播完时全亮（active，
  // 停留计时不起算），说完停留（holding，气泡停满 5 秒再
  // 2 秒渐隐，Stage 计时），表情转平静（resting），走完后
  // 平静（calm，点舞台可唤回重读）。留话呈现走同一套阶段，
  // 只是气泡停留略长（Stage 按留话用重读档），点播语音时
  // voiceActive 让它回到 active、播完重新停留。
  // 面板开着报给对话核心：在场档检查认它，他在看面板不发起。
  useEffect(() => {
    talk.notePanelOpen(panel !== null);
  }, [panel]);

  const bubblePhase: BubblePhase =
    state.mood !== "idle" || state.waitingFor !== null || state.voiceActive
      ? "active"
      : state.resting
        ? "resting"
        : state.rested && !state.voiceActive
          ? "calm"
          : "holding";

  return (
    <div className={`mt scene-${scene}`} lang="zh-CN">
      <style>{CSS}</style>
      <ChatPerson
        emotion={state.emotion}
        speaking={state.mood === "speaking"}
        idle={state.mood === "idle"}
        expressions={pack.faces}
        closedEyes={pack.closedFace}
        framing={pack.framing}
        alt={state.characterName}
      />
      {/* 时段光：白天、傍晚、夜里，叠在角色身上（色板在角色包）。 */}
      <div className="light" aria-hidden="true" />

      <header className="topbar">
        <div className={`who${state.resting ? " resting" : ""}`}>
          {/* 十张常驻叠放，和大图同节奏平滑渐变；圆框里只裁脸（裁切在角色包主题里）。 */}
          <div className="avatar" aria-hidden="true">
            {EMOTIONS.map((e) => (
              <img key={e} className={e === state.emotion ? "shown" : ""} src={faceOf(e)} alt="" />
            ))}
          </div>
          <div>
            <h1>{state.characterName}</h1>
            <p className={`is-${state.mood}`}>{statusOf(state)}</p>
          </div>
        </div>
        <nav>
          <button
            className="round glass"
            aria-label={state.soundEnabled ? pack.copy.soundOnLabel : pack.copy.soundOffLabel}
            aria-pressed={state.soundEnabled}
            data-blip="none"
            onClick={() => talk.setSoundEnabled(!state.soundEnabled)}
          >
            {state.soundEnabled ? ICONS.soundOn : ICONS.soundOff}
          </button>
          {PANELS.map(({ name, label }) => (
            <button
              key={name}
              className="round glass"
              aria-label={label}
              aria-expanded={panel === name}
              onClick={() => {
                setLogRestored(false);
                setPanel(panel === name ? null : name);
              }}
            >
              {ICONS[name]}
            </button>
          ))}
        </nav>
      </header>

      <Stage
        mood={state.mood}
        lines={state.lines}
        name={state.characterName}
        loaded={state.loaded}
        waitingFor={state.waitingFor}
        userBubbles={state.userBubbles}
        notice={state.notice}
        phase={bubblePhase}
        letter={state.letter}
        onFlipLetter={(direction) => talk.flipLetter(direction)}
        onPlayLetter={() => talk.playLetterVoice()}
        onLetterFaded={onLetterFaded}
      />
      <Composer state={state} />

      {panel === "log" && <LogPanel state={state} restored={logRestored} onClose={close} />}
      {panel === "memory" && <MemoryPanel onClose={close} />}
      {panel === "settings" && (
        <SettingsPanel scene={choice} onScene={choose} onClose={close} />
      )}
    </div>
  );
}
