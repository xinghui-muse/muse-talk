// 跟角色说话的地方：输入框和发送圆钮同在一个玻璃胶囊里，圆钮
// 是点缀色。聚焦高亮加在整个胶囊的外边缘，文本框本身不带边框。
// 等角色回复时，占位是角色包的等待文案；角色说话时圆钮是停止，
// 打了字就变回发送。
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import { useEffect, useState, type FormEvent } from "react";
import type { Actions } from "../../../server/src/actions";
import { talk, type TalkState } from "../core/talk";
import { pack } from "../pack";
import { ICONS } from "./icons";

const FIELDS = actionFields<typeof Actions>();

export function Composer({ state }: { state: TalkState }) {
  const [draft, setDraft] = useState("");
  const hasDraft = draft.trim() !== "";
  const canStop = state.mood === "speaking" && !hasDraft;
  const waiting = state.waitingFor !== null;

  // 等待文案后面的点一颗颗走，不用额外的等待胶囊。
  const [dots, setDots] = useState(3);
  useEffect(() => {
    if (!waiting) return;
    setDots(3);
    const timer = setInterval(() => setDots((d) => (d % 3) + 1), 450);
    return () => clearInterval(timer);
  }, [waiting]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!hasDraft || state.waitingFor === "reply") return;
    void talk.send(draft);
    setDraft("");
  }

  return (
    <footer className="composer">
      <form onSubmit={submit}>
        <input
          {...FIELDS.talk.text}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            // 输入法选词的回车不发送。
            if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault();
          }}
          placeholder={waiting ? `${pack.copy.thinking}${".".repeat(dots)}` : pack.copy.composerPlaceholder.replace("{{name}}", state.characterName)}
          aria-label={pack.copy.composerAria.replace("{{name}}", state.characterName)}
          enterKeyHint="send"
          autoComplete="off"
        />
        {canStop ? (
          <button key="stop" type="button" className="round act" aria-label={pack.copy.stopLabel} onClick={() => talk.stop()}>
            {ICONS.stop}
          </button>
        ) : (
          <button
            key="send"
            type="submit"
            className="round act"
            aria-label="发送"
            disabled={!hasDraft || state.waitingFor === "reply"}
          >
            {ICONS.send}
          </button>
        )}
      </form>
    </footer>
  );
}
