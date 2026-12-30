// 三个次级面板：聊过的话、记忆、设置。手机上是底部抽屉，宽屏上
// 是侧边卡片；角色档案是全屏页（见文件后半）。带角色名字/代词的
// 文案与设定图取自角色包（client/src/pack.ts）。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../api";
import { faceOf, pack } from "../pack";
import { bubblesOf, talk, useTalk, type ClearScope, type TalkState, type Turn } from "../core/talk";
import { ICONS } from "./icons";
import { SCENE_CHOICES, type SceneChoice } from "./scene";

function Panel({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <section className="panel" aria-label={title}>
        <header>
          <h2>{title}</h2>
          <button className="round" aria-label="关闭" onClick={onClose}>
            {ICONS.close}
          </button>
        </header>
        <div className="panel-body">{children}</div>
      </section>
    </>
  );
}

// ---------- 聊过的话 ----------

function Reply({
  turn,
  speaking,
  busy,
  onReplay,
  onDelete,
}: {
  turn: Turn;
  speaking: boolean;
  busy: boolean;
  onReplay: () => void;
  /** 开场轮没有用户文字那一行，删除入口放在她的回应旁；普通轮次不传。 */
  onDelete?: () => void;
}) {
  if (!turn.segments) {
    return (
      <div>
        <p className="hint">
          {turn.error ? pack.copy.replyFailed.replace("{{error}}", turn.error) : pack.copy.replyMissing}
        </p>
        {onDelete && (
          <button className="button small delete-turn" aria-label="删除这段开场" onClick={onDelete}>
            删除
          </button>
        )}
      </div>
    );
  }
  return (
    <div className="reply">
      <span className="face" aria-hidden="true"><img src={faceOf(turn.segments[0]?.emotion ?? "neutral")} alt="" /></span>
      <div>
        {bubblesOf(turn).map((bubble) => (
          <p key={bubble.seq}>{bubble.segments.map((seg) => seg.text).join("")}</p>
        ))}
        {/* 重播先同步清掉舞台全文转等待小点、再关历史面板，看
            角色本人演（与 worldsim 聊聊的交谈记录一致），关面板
            那一帧不会先闪完整文字；播放中再打开面板，按钮是
            停止。连续对话进行中（她在说/生成/还有没被接住的话）
            重播禁用，不打断对话。 */}
        <div className="reply-actions">
          <button
            className="button small"
            disabled={busy && !speaking}
            onClick={() => {
              if (speaking) {
                talk.stop();
              } else {
                talk.replay(turn.id);
                onReplay();
              }
            }}
          >
            {speaking ? ICONS.stop : ICONS.play}
            {speaking ? "停一下" : "再看一遍"}
          </button>
          {onDelete && (
            <button className="button small delete-turn" aria-label="删除这段开场" onClick={onDelete}>
              删除
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function LogPanel({ state, onClose }: { state: TalkState; onClose: () => void }) {
  const end = useRef<HTMLDivElement | null>(null);
  const last = state.turns.at(-1);
  // 删除一轮：普通轮次删用户文字那行，开场轮删她回应旁的入口；
  // 先在原地确认，确认后对应的回应（开场连开场记录）、源自
  // 这一轮的记忆与引用一并删掉（talk.deleteTurn）。
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [deleteFailedId, setDeleteFailedId] = useState<number | null>(null);
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [last?.id, last?.repliedAt]);
  async function confirmDelete(turnId: number) {
    setDeletingId(turnId);
    setDeleteFailedId(null);
    const ok = await talk.deleteTurn(turnId);
    setDeletingId(null);
    if (ok) setConfirmingId(null);
    else setDeleteFailedId(turnId);
  }
  return (
    <Panel title={pack.copy.panelLabels.log} onClose={onClose}>
      {state.loaded && state.turns.length === 0 && <p className="hint">{pack.copy.logEmpty}</p>}
      {state.turns.map((turn) => (
        <article key={turn.id}>
          {turn.userText.trim() && (
            <div className="said-row">
              <p className="said">{turn.userText}</p>
              {confirmingId !== turn.id && (
                <button
                  className="button small delete-turn"
                  aria-label="删除这条"
                  onClick={() => {
                    setConfirmingId(turn.id);
                    setDeleteFailedId(null);
                  }}
                >
                  删除
                </button>
              )}
            </div>
          )}
          {confirmingId === turn.id && (
            <div className="delete-confirm" role="alertdialog" aria-label="确认删除这条">
              <span>
                {deleteFailedId === turn.id
                  ? "没删掉，再试一次？"
                  : turn.kind === "opening"
                    ? "删掉这段开场？相关记忆也会一起删。"
                    : `删掉这条？${state.characterName}的回应和相关记忆也会一起删。`}
              </span>
              <button
                className="button small danger"
                disabled={deletingId === turn.id}
                onClick={() => void confirmDelete(turn.id)}
              >
                {deletingId === turn.id ? "删除中…" : "确认删除"}
              </button>
              <button
                className="button small"
                disabled={deletingId === turn.id}
                onClick={() => setConfirmingId(null)}
              >
                取消
              </button>
            </div>
          )}
          <Reply
            turn={turn}
            speaking={state.speakingTurn === turn.id}
            busy={
              state.waitingFor !== null ||
              state.mood === "speaking" ||
              state.userBubbles.some((b) => b.status !== "leaving")
            }
            onReplay={onClose}
            onDelete={
              turn.kind === "opening" && confirmingId !== turn.id
                ? () => {
                    setConfirmingId(turn.id);
                    setDeleteFailedId(null);
                  }
                : undefined
            }
          />
        </article>
      ))}
      <div ref={end} />
    </Panel>
  );
}

// ---------- 记忆 ----------

type Memory = { id: number; text: string };
type Shared = {
  items: { id: number; topic: string; text: string; updatedAt: string }[];
  lastSyncedAt: string | null;
  syncing: boolean;
  backgroundSyncedAt: string | null;
  backgroundSections: string[];
  backgroundChars: number;
  backgroundHash: string | null;
  backgroundCoreChars: number;
  backgroundIndexChars: number;
};

function syncedLabel(iso: string): string {
  const at = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getMonth() + 1}月${at.getDate()}日 ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

export function MemoryPanel({ onClose }: { onClose: () => void }) {
  const { characterName } = useTalk();
  const [memories, setMemories] = useState<Memory[] | null>(null);
  const [shared, setShared] = useState<Shared | null>(null);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => {
    api.listMemories({}).then(
      (r) => setMemories(r.memories),
      () => setFailed(true),
    );
    api.getSharedMemory({}).then(setShared, () => setFailed(true));
  }, []);
  // 同步在后台跑（Muse 整理近况要一会儿），面板开着就等它落地。
  useEffect(() => {
    if (!shared?.syncing) return;
    let polls = 0;
    const timer = setInterval(() => {
      polls += 1;
      if (polls > 45) {
        clearInterval(timer);
        setNote("还在更新，稍后再打开看看。");
        return;
      }
      api.getSharedMemory({}).then(setShared, () => {});
    }, 4000);
    return () => clearInterval(timer);
  }, [shared?.syncing]);
  async function forget(id: number) {
    await api.forget({ id });
    setMemories((old) => old?.filter((m) => m.id !== id) ?? null);
  }
  async function forgetShared(id: number) {
    await api.forgetShared({ id });
    setShared((old) => (old ? { ...old, items: old.items.filter((item) => item.id !== id) } : old));
  }
  async function refreshShared() {
    setNote(null);
    try {
      // 手动触发越过新鲜度门；正在同步时服务端不叠派，按钮也已禁用。
      const result = await api.refreshSharedMemory({ force: true });
      setShared(result);
      if (!result.dispatched && !result.syncing) setNote("这次没能更新，再试一次。");
    } catch {
      setNote("这次没能更新，再试一次。");
    }
  }
  return (
    <Panel title={pack.copy.panelLabels.memory} onClose={onClose}>
      {failed && <p className="hint">没能读出来。关掉再打开试试。</p>}
      <div className="memory-block">
        <div className="memory-head">
          <h3>{pack.copy.memorySharedHeading}</h3>
          <button className="button small" disabled={!shared || shared.syncing} onClick={() => void refreshShared()}>
            {shared?.syncing ? "更新中…" : "更新近况"}
          </button>
        </div>
        <p className="hint">
          {pack.copy.memorySharedHint}
          {shared?.lastSyncedAt && `上次更新 ${syncedLabel(shared.lastSyncedAt)}。`}
          {shared &&
            (shared.backgroundSyncedAt
              ? `背景文件 ${syncedLabel(shared.backgroundSyncedAt)} 同步（${shared.backgroundSections.length ? `${shared.backgroundSections.join("、")}，` : ""}约 ${shared.backgroundChars} 字${shared.backgroundCoreChars ? `；常驻核心约 ${shared.backgroundCoreChars} 字、目录索引约 ${shared.backgroundIndexChars} 字，聊天先凭核心接话、需要时按索引调取` : "；常驻核心还没生成，下次更新时带上"}）。`
              : "背景文件还没同步过来，下次更新时带上。")}
        </p>
        {note && (
          <p className="hint" role="status">
            {note}
          </p>
        )}
        {shared && shared.items.length === 0 && !shared.syncing && (
          <p className="hint">{pack.copy.memorySharedEmpty}</p>
        )}
        <ul>
          {shared?.items.map((item) => (
            <li key={item.id}>
              <span>{item.text}</span>
              <button className="button small" onClick={() => void forgetShared(item.id)}>
                {pack.copy.forgetLabel}
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="memory-block">
        <h3>{pack.copy.memoryOwnHeading}</h3>
        {memories?.length === 0 && (
          <p className="hint">{pack.copy.memoryOwnEmpty.replace("{{name}}", characterName)}</p>
        )}
        <ul>
          {memories?.map((memory) => (
            <li key={memory.id}>
              <span>{memory.text}</span>
              <button className="button small" onClick={() => void forget(memory.id)}>
                {pack.copy.forgetLabel}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Panel>
  );
}

// ---------- 角色档案（全屏页） ----------
//
// 全屏不透明的一页：顶部固定标题栏（关闭 + 默认/已编辑状态），中间
// 整页一层滚动，底部固定保存与恢复默认。设定图在页首，点开看全图。
// 文本框高度封顶、超长字段可展开编辑；展开后文本框按内容全高、
// 自身不滚动，手指落在框上滑的也是整页这一层。键盘弹起时页面跟
// 随 visualViewport 缩到键盘上方（全屏不透明、不露舞台，保存栏贴
// 键盘上方不遮字段），键盘收起布局恢复。

type ArchiveSection = {
  id: string;
  title: string;
  fields: { id: string; label: string; text: string }[];
};

/** 文本框按内容估的行数（16px 字号、手机宽约每行 20 字，估大不估小，免得裁字）。 */
function contentRows(text: string): number {
  return text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / 20)), 0);
}

/** 封顶行数：超过就收起显示，点「展开」或聚焦编辑时全高展开。 */
const FIELD_ROW_CAP = 5;

/**
 * 跟随 visualViewport：键盘弹起时可视高度变小，页面高度跟着缩，
 * 底部保存栏就贴在键盘上方；键盘收起恢复全高。没有
 * visualViewport 的环境返回 null，页面按 inset: 0 全屏。
 */
function useVisualViewport(): { height: number; top: number } | null {
  const [viewport, setViewport] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => setViewport({ height: vv.height, top: vv.offsetTop });
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, []);
  return viewport;
}

function ArchivePage({ onClose }: { onClose: () => void }) {
  const [sections, setSections] = useState<ArchiveSection[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [savedValues, setSavedValues] = useState<Record<string, string>>({});
  const [isDefault, setIsDefault] = useState(true);
  const [failed, setFailed] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [askingReset, setAskingReset] = useState(false);
  const [askingLeave, setAskingLeave] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const viewport = useVisualViewport();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastHeightRef = useRef<number | null>(null);

  function adopt(result: { sections: ArchiveSection[]; isDefault: boolean; name: string; greeting: string }) {
    const next: Record<string, string> = {};
    for (const section of result.sections) {
      for (const field of section.fields) next[field.id] = field.text;
    }
    setSections(result.sections);
    setValues(next);
    setSavedValues(next);
    setIsDefault(result.isDefault);
    talk.setCharacter(result.name, result.greeting);
  }

  useEffect(() => {
    api.getArchive({}).then(adopt, () => setFailed(true));
    // 只在打开时读一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const dirty = Object.keys(values).some((id) => values[id] !== savedValues[id]);

  // 键盘弹起/收起（可视高度明显变化）时，把正在编辑的字段滚到
  // 可视区中间，不被保存栏或键盘遮住。
  useEffect(() => {
    if (!viewport) return;
    const last = lastHeightRef.current;
    lastHeightRef.current = viewport.height;
    if (last === null || Math.abs(viewport.height - last) < 60) return;
    const active = document.activeElement;
    if (active instanceof HTMLTextAreaElement && scrollRef.current?.contains(active)) {
      const timer = setTimeout(() => active.scrollIntoView({ block: "center" }), 60);
      return () => clearTimeout(timer);
    }
  }, [viewport]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (sheetOpen) setSheetOpen(false);
      else requestClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // requestClose 读当前 dirty/sheetOpen，依赖变化时重新绑定
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sheetOpen, dirty]);

  function requestClose() {
    if (dirty) {
      setAskingLeave(true);
      setNote(null);
    } else {
      onClose();
    }
  }

  async function save() {
    setBusy(true);
    setNote(null);
    setAskingLeave(false);
    try {
      adopt(await api.saveArchive({ fields: values }));
      setNote("已保存。下一句回复就会按新档案来。");
    } catch {
      setNote("没能保存下来，再试一次。");
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    setBusy(true);
    setNote(null);
    try {
      adopt(await api.resetArchive({}));
      setAskingReset(false);
      setNote("已恢复默认档案。");
    } catch {
      setNote("没能恢复，再试一次。");
    } finally {
      setBusy(false);
    }
  }

  function toggleExpanded(id: string) {
    setExpanded((old) => {
      const next = new Set(old);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const status = dirty ? "有未保存的修改" : isDefault ? "默认档案" : "已编辑档案";
  const sheet = pack.settingSheet;

  return (
    <section
      className="archive-page"
      aria-label="角色档案"
      style={viewport ? { height: viewport.height, top: viewport.top, bottom: "auto" } : undefined}
    >
      <div className="archive-shell">
        <header className="archive-head">
          <div>
            <h2>角色档案</h2>
            <p className="archive-status" role="status">
              {status}
            </p>
          </div>
          <button className="round archive-close" aria-label="关闭档案" onClick={requestClose}>
            {ICONS.close}
          </button>
        </header>

        <div className="archive-scroll" ref={scrollRef}>
          <p className="hint">{pack.copy.archiveIntro}</p>
          {sheet && (
            <figure className="setting-sheet">
              <button type="button" aria-label={sheet.openLabel} onClick={() => setSheetOpen(true)}>
                <img src={sheet.src} alt={sheet.alt} />
              </button>
              <figcaption>{sheet.caption}</figcaption>
            </figure>
          )}
          {failed && <p className="hint">档案没能读出来。关掉再打开试试。</p>}
          {sections?.map((section) => (
            <section key={section.id} className="archive-section" aria-label={section.title}>
              <h3>{section.title}</h3>
              {section.fields.map((field) => {
                const text = values[field.id] ?? "";
                const rows = contentRows(text);
                const long = rows > FIELD_ROW_CAP;
                const open = expanded.has(field.id);
                return (
                  <div key={field.id} className="archive-field">
                    {field.label !== section.title && (
                      <label htmlFor={`archive-${field.id}`}>{field.label}</label>
                    )}
                    <div className="archive-field-box">
                    <textarea
                      id={`archive-${field.id}`}
                      aria-label={`${section.title} · ${field.label}`}
                      value={text}
                      className={long ? "has-expand" : undefined}
                      rows={open ? Math.max(2, rows + 1) : Math.min(FIELD_ROW_CAP, Math.max(2, rows))}
                      maxLength={2000}
                      onChange={(e) => setValues((old) => ({ ...old, [field.id]: e.target.value }))}
                      onFocus={(e) => {
                        // 聚焦即展开，长字段编辑时整段可见、整页滚动；
                        // 键盘弹起后再把字段滚到可视区中间。
                        if (long && !open) toggleExpanded(field.id);
                        const el = e.currentTarget;
                        setTimeout(() => el.scrollIntoView({ block: "center" }), 320);
                      }}
                    />
                    {long && (
                      <button
                        type="button"
                        className="archive-expand"
                        aria-expanded={open}
                        aria-label={`${field.label}${open ? "收起" : "展开"}`}
                        onClick={() => toggleExpanded(field.id)}
                      >
                        {open ? "收起" : "展开"}
                      </button>
                    )}
                    </div>
                  </div>
                );
              })}
            </section>
          ))}
        </div>

        <footer className="archive-foot">
          {note && (
            <p className="hint" role="status">
              {note}
            </p>
          )}
          {askingLeave ? (
            <div className="archive-foot-row">
              <span className="archive-foot-note">有未保存的修改，离开就丢了。</span>
              <button className="button danger" onClick={onClose}>
                离开
              </button>
              <button className="button" onClick={() => setAskingLeave(false)}>
                继续编辑
              </button>
            </div>
          ) : askingReset ? (
            <div className="archive-foot-row">
              <span className="archive-foot-note">恢复默认会覆盖改过的内容。</span>
              <button className="button danger" disabled={busy} onClick={() => void reset()}>
                恢复默认
              </button>
              <button className="button" onClick={() => setAskingReset(false)}>
                算了
              </button>
            </div>
          ) : (
            <div className="archive-foot-row">
              <span className="archive-foot-note">{status}</span>
              <button
                className="button"
                disabled={!sections || (isDefault && !dirty) || busy}
                onClick={() => setAskingReset(true)}
              >
                恢复默认
              </button>
              <button className="button primary" disabled={!dirty || busy} onClick={() => void save()}>
                保存档案
              </button>
            </div>
          )}
        </footer>
      </div>

      {sheetOpen && sheet && (
        <div className="sheet-overlay" role="dialog" aria-label={sheet.openLabel} onClick={() => setSheetOpen(false)}>
          <img src={sheet.src} alt={sheet.alt} />
          <button className="round sheet-close" aria-label="关闭设定图" onClick={() => setSheetOpen(false)}>
            {ICONS.close}
          </button>
        </div>
      )}
    </section>
  );
}

// ---------- 设置 ----------

const DEFAULT_CLEAR_SCOPE: ClearScope = { history: true, memories: false, shared: false };

/**
 * 清空与重置：三项范围可勾选，默认只勾聊天记录，其余默认不
 * 勾、要用户显式选。每次打开都回到默认勾选，免得上次多勾的
 * 项悄悄留着；确认一步，勾选的不可恢复、没勾的原样保留。
 */
function ClearHistory({ onCleared }: { onCleared: (scope: ClearScope) => void }) {
  const { characterName } = useTalk();
  const [asking, setAsking] = useState(false);
  const [scope, setScope] = useState<ClearScope>(DEFAULT_CLEAR_SCOPE);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [done, setDone] = useState(false);
  const options: { key: keyof ClearScope; label: string; desc: string }[] = [
    {
      key: "history",
      label: "聊天记录",
      desc: `你们说过的话、${characterName}的开场和对应语音缓存一起删；她的状态账随记录回到初始。`,
    },
    {
      key: "memories",
      label: `${characterName}记住的事`,
      desc: "聊天里记下的事全部忘掉。",
    },
    {
      key: "shared",
      label: "共享近况与背景",
      desc: "同步进来的近况、背景文件、常驻核心和目录索引一起清；下次同步会重新送入。",
    },
  ];
  const anyChecked = options.some((option) => scope[option.key]);
  async function confirm() {
    setBusy(true);
    setFailed(false);
    const ok = await talk.clearHistory(scope);
    setBusy(false);
    if (ok) {
      setAsking(false);
      setDone(true);
      onCleared(scope);
    } else {
      setFailed(true);
    }
  }
  if (!asking) {
    return (
      <>
        <button
          className="button"
          onClick={() => {
            setScope(DEFAULT_CLEAR_SCOPE);
            setFailed(false);
            setDone(false);
            setAsking(true);
          }}
        >
          选择清空范围
        </button>
        {done && (
          <p className="hint" role="status">
            已清空所选。
          </p>
        )}
      </>
    );
  }
  return (
    <div className="clear-scope">
      {options.map((option) => (
        <label key={option.key} className="clear-option">
          <input
            type="checkbox"
            aria-label={option.label}
            checked={scope[option.key]}
            disabled={busy}
            onChange={(e) => setScope((old) => ({ ...old, [option.key]: e.target.checked }))}
          />
          <span>
            <strong>{option.label}</strong>
            <small>{option.desc}</small>
          </span>
        </label>
      ))}
      <p className="hint">
        {failed
          ? "没清掉，再试一次？"
          : anyChecked
            ? "勾选的范围清空后不可恢复；没勾的原样保留。"
            : "至少勾选一项。"}
      </p>
      <div className="choices">
        <button className="button danger" disabled={busy || !anyChecked} onClick={() => void confirm()}>
          {busy ? "清空中…" : "确认清空所选"}
        </button>
        <button className="button" disabled={busy} onClick={() => setAsking(false)}>
          算了
        </button>
      </div>
    </div>
  );
}

/** 最近一轮语音耗时分解：页面每条气泡打点汇总后存回服务端，
 *  这里读最新一份，慢在哪一步（回复生成/合成/预加载/出声）
 *  一眼可见。默认折叠不占设置版面，展开时才读。 */
function VoiceTiming({ refreshKey }: { refreshKey: number }) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<string[] | null>(null);
  useEffect(() => {
    if (!open) return;
    setLines(null);
    let live = true;
    void api
      .getVoiceTimings({})
      .then(({ reports }) => {
        if (!live) return;
        const latest = reports[0];
        if (!latest) {
          setLines([]);
          return;
        }
        try {
          const parsed = JSON.parse(latest) as { summary?: unknown; at?: unknown };
          const summary = Array.isArray(parsed.summary)
            ? parsed.summary.filter((l): l is string => typeof l === "string")
            : [];
          const at =
            typeof parsed.at === "string"
              ? new Date(parsed.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
              : "";
          setLines(at ? [`${at} 那一轮`, ...summary] : summary);
        } catch {
          setLines([]);
        }
      })
      .catch(() => {
        if (live) setLines([]);
      });
    return () => {
      live = false;
    };
    // refreshKey：聊天记录刚清空（耗时报告随之删掉）时重读，不留旧报告。
  }, [open, refreshKey]);
  return (
    <div className="setting">
      <div className="setting-head">
        <h3>语音耗时</h3>
        <button
          className="button small"
          aria-expanded={open}
          aria-label={`语音耗时${open ? "收起" : "展开"}`}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? "收起" : "展开"}
        </button>
      </div>
      {!open ? null : lines === null ? (
        <p>正在读最近一轮的打点…</p>
      ) : lines.length === 0 ? (
        <p>还没有记录。聊一句，等她说完再回来看这一轮慢在哪一步。</p>
      ) : (
        <ul className="timing-lines">
          {lines.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function SettingsPanel({
  scene,
  onScene,
  onClose,
}: {
  scene: SceneChoice;
  onScene: (value: SceneChoice) => void;
  onClose: () => void;
}) {
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [timingRefreshKey, setTimingRefreshKey] = useState(0);
  const { soundEnabled } = useTalk();
  return (
    <>
      <Panel title={pack.copy.panelLabels.settings} onClose={onClose}>
        <div className="setting">
          <h3>{pack.copy.soundLabel}</h3>
          <p>{pack.copy.soundDesc}</p>
          <div className="segments" role="group" aria-label={pack.copy.soundLabel} style={{ gridTemplateColumns: "repeat(2, 1fr)" }}>
            <button aria-pressed={soundEnabled} data-blip="none" onClick={() => talk.setSoundEnabled(true)}>
              {pack.copy.soundOn}
            </button>
            <button aria-pressed={!soundEnabled} data-blip="none" onClick={() => talk.setSoundEnabled(false)}>
              {pack.copy.soundOff}
            </button>
          </div>
        </div>
        <VoiceTiming refreshKey={timingRefreshKey} />
        <div className="setting">
          <h3>角色档案</h3>
          <p>{pack.copy.settingsArchiveDesc}</p>
          <button className="button" onClick={() => setArchiveOpen(true)}>
            查看和编辑档案
          </button>
        </div>
        <div className="setting">
          <h3>{pack.copy.sceneLabel}</h3>
          <p>{pack.copy.sceneDesc}</p>
          <div className="segments" role="group" aria-label={pack.copy.sceneLabel}>
            {SCENE_CHOICES.map(({ value, label }) => (
              <button key={value} aria-pressed={scene === value} onClick={() => onScene(value)}>
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="setting">
          <h3>清空与重置</h3>
          <p>{pack.copy.clearHistoryDesc}</p>
          <ClearHistory
            onCleared={(scope) => {
              if (scope.history) setTimingRefreshKey((key) => key + 1);
            }}
          />
        </div>
      </Panel>
      {archiveOpen && <ArchivePage onClose={() => setArchiveOpen(false)} />}
    </>
  );
}
