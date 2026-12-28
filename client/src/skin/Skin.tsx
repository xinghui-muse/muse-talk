// 皮肤：角色半身站在场景里看你，光线随一天的时间变化；角色的话
// 在下巴下方的气泡里逐句累积，输入框在最下面。这一层是全部外观，
// 换样子就改这里；角色专属内容（表情、构图、文案、色板）取自
// 角色包（client/src/pack.ts）。聊天呈现与 worldsim-web 聊聊同源
// 同构：人物层是共用移植的 chat/ChatPerson，时序在 chat/timing
// （边界见 client/src/chat/SYNC.md）。
import { useCallback, useEffect, useState } from "react";
import { ChatPerson } from "../chat/ChatPerson";
import { faceOf, pack } from "../pack";
import { EMOTIONS, talk, useTalk, type Mood } from "../core/talk";
import { Composer } from "./Composer";
import { ICONS } from "./icons";
import { LogPanel, MemoryPanel, SettingsPanel } from "./panels";
import { useScene } from "./scene";
import { Stage } from "./Stage";
import { CSS } from "./style";

const PANELS = [
  { name: "log", label: pack.copy.panelLabels.log },
  { name: "memory", label: pack.copy.panelLabels.memory },
  { name: "settings", label: pack.copy.panelLabels.settings },
] as const;

type PanelName = (typeof PANELS)[number]["name"];

function statusOf(state: { mood: Mood; waitingFor: string | null }): string {
  if (state.mood === "speaking") return pack.copy.status.speaking;
  if (state.waitingFor === "opening") return pack.copy.status.opening;
  if (state.mood === "waiting") return pack.copy.status.waiting;
  return pack.copy.status.idle;
}


export function Skin() {
  const state = useTalk();
  const { scene, choice, choose } = useScene();
  const [panel, setPanel] = useState<PanelName | null>(null);
  const close = useCallback(() => setPanel(null), []);

  useEffect(() => {
    document.title = pack.identity.title;
    void talk.load();
  }, []);

  // 等角色回复时，你刚说的话先以点缀色气泡留在槽里。
  const asked = state.turns.at(-1);
  const pendingText =
    state.waitingFor === "reply" && asked && !asked.segments ? asked.userText : null;

  return (
    <div className={`mt scene-${scene} ${panel ? "has-panel" : ""}`} lang="zh-CN">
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
          {PANELS.map(({ name, label }) => (
            <button
              key={name}
              className="round glass"
              aria-label={label}
              aria-expanded={panel === name}
              onClick={() => setPanel(panel === name ? null : name)}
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
        pendingText={pendingText}
        notice={state.notice}
      />
      <Composer state={state} />

      {panel === "log" && <LogPanel state={state} onClose={close} />}
      {panel === "memory" && <MemoryPanel onClose={close} />}
      {panel === "settings" && (
        <SettingsPanel scene={choice} onScene={choose} onClose={close} />
      )}
    </div>
  );
}
