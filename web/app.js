// Companion stage. Presentation timing mirrors src/core/timing.js
// (800ms pure cross-fade, calm-idle blink ~340ms, sentence-by-sentence
// cumulative bubble anchored at its bottom edge, replay rules,
// refresh-invisible UI state).
const FADE = 800, SENTENCE_MS = 1400, HOLD = 2500, REPLAY_SKIP = 3 * 60 * 1000;
const $ = (s) => document.querySelector(s);
const api = async (path, body) => (await fetch(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {})).json();

// Refresh-invisible: UI position survives reload; waiting is derived.
const ui = JSON.parse(localStorage.getItem("companion:ui") || "{}");
const saveUi = () => localStorage.setItem("companion:ui", JSON.stringify(ui));

let state, playing = false, waiting = false, emotion = "neutral", playToken = 0;
const layers = {};

function setEmotion(next) {
  emotion = next;
  for (const [name, img] of Object.entries(layers)) {
    img.style.transition = `opacity ${FADE}ms ease`;
    img.style.opacity = name === next ? "1" : "0";
  }
}

// Calm-idle blink: closed-eyes frame feathered over the eye band only.
function blinkLoop() {
  const closed = layers.closed;
  const wait = 6000 + Math.random() * 4000;
  setTimeout(() => {
    if (closed && !playing && !waiting && emotion === "neutral") {
      closed.style.transition = "opacity 90ms ease";
      closed.style.opacity = "1";
      setTimeout(() => { closed.style.transition = "opacity 160ms ease"; closed.style.opacity = "0"; }, 180);
    }
    blinkLoop();
  }, wait);
}

async function play(segments) {
  const token = ++playToken;
  playing = true;
  const bubble = $("#bubble");
  bubble.hidden = false;
  bubble.textContent = "";
  for (const seg of segments) {
    if (token !== playToken) return;
    setEmotion(layers[seg.emotion] ? seg.emotion : "neutral");
    bubble.textContent += (bubble.textContent ? "" : "") + seg.text;
    bubble.scrollTop = bubble.scrollHeight;
    await new Promise((r) => setTimeout(r, Math.max(SENTENCE_MS, seg.text.length * 90)));
  }
  playing = false;
  setTimeout(() => { if (token === playToken && !playing && !waiting) setEmotion("neutral"); }, HOLD);
}

function showTurn(turn) {
  const bubble = $("#bubble");
  bubble.hidden = false;
  bubble.textContent = turn.text;
  setEmotion("neutral");
}

async function refresh() {
  state = await api("/api/state");
  document.body.dataset.part = state.daypart;
  document.title = state.pack.title || `和${state.pack.name}聊天`;
  document.documentElement.style.setProperty("--accent", state.pack.accent);
  $("#who").textContent = state.pack.name;
  const person = $("#person");
  person.innerHTML = "";
  for (const name of state.pack.expressions) {
    const img = document.createElement("img");
    img.className = "face";
    img.src = `/expressions/${name}`;
    img.alt = "";
    if (name === "closed") img.style.clipPath = "ellipse(46% 13% at 50% 24%)";
    person.append(img);
    layers[name] = img;
  }
  if (!state.pack.expressions.includes("neutral")) {
    person.innerHTML = `<div class="default-layer"><div class="big-name">${state.pack.name}</div><div class="sub">${state.pack.title || ""}</div></div>`;
  }
  setEmotion("neutral");
  const last = [...state.turns].reverse().find((t) => t.role === "companion");
  if (!state.pack.configured) return openWizard();
  if (state.openingDue) {
    waiting = true; $("#input").placeholder = `${state.pack.pronoun === "他" ? "他" : state.pack.pronoun === "她" ? "她" : "TA"}在想…`;
    const { turn } = await api("/api/opening", {});
    waiting = false; $("#input").placeholder = "说点什么…";
    if (turn) play(turn.segments);
  } else if (last) {
    // Back within ~3 min: show whole last turn. Longer: replay it.
    if (Date.now() - last.at < REPLAY_SKIP && ui.seenTurn === last.id) showTurn(last);
    else play(last.segments);
    ui.seenTurn = last.id; saveUi();
  }
}

$("#composer").addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = $("#input").value.trim();
  if (!text || waiting) return;
  $("#input").value = "";
  waiting = true;
  $("#input").placeholder = "在想…";
  const { turn } = await api("/api/talk", { text });
  waiting = false;
  $("#input").placeholder = "说点什么…";
  if (turn) { play(turn.segments); ui.seenTurn = turn.id; saveUi(); }
});

// Panels: history (replay hides the panel first), archive, memories.
async function openPanel(kind) {
  const panel = $("#panel");
  panel.hidden = false;
  ui.panel = kind; saveUi();
  if (kind === "history") {
    const turns = state.turns;
    panel.innerHTML = `<button class="close">关闭</button><div class="inner"><h2>聊过的话</h2>${turns.map((t, i) => `<div class="turn ${t.role}">${t.text}${t.role === "companion" ? ` <button data-replay="${i}">再看一遍</button>` : ""}</div>`).join("")}</div>`;
    panel.querySelectorAll("[data-replay]").forEach((b) => b.addEventListener("click", () => {
      panel.hidden = true; ui.panel = null; saveUi(); // auto-hide before playback
      play(turns[Number(b.dataset.replay)].segments);
    }));
  } else if (kind === "archive") {
    const a = await api("/api/archive");
    panel.innerHTML = `<button class="close">关闭</button><div class="inner"><h2>角色档案</h2><p>${a.isDefault ? "现在用的是默认档案" : "已编辑，恢复默认回到角色包档案"}</p>${a.sections.map((s) => `<h2>${s.title}</h2>` + s.fields.map((f) => `<label>${f.label}</label><textarea data-field="${f.id}" rows="3">${f.text}</textarea>`).join("")).join("")}<button id="save-archive">保存</button><button id="reset-archive">恢复默认</button></div>`;
    $("#save-archive").onclick = async () => {
      const fields = {};
      panel.querySelectorAll("[data-field]").forEach((t) => (fields[t.dataset.field] = t.value));
      await api("/api/archive", { fields });
      panel.hidden = true; refresh();
    };
    $("#reset-archive").onclick = async () => { await api("/api/archive", { reset: true }); panel.hidden = true; refresh(); };
  } else if (kind === "memory") {
    const m = await api("/api/memories");
    panel.innerHTML = `<button class="close">关闭</button><div class="inner"><h2>记得的事</h2>${m.memories.map((x) => `<div class="turn">${x.text} <button data-forget="${x.id}">忘掉</button></div>`).join("") || "<p>还没有。</p>"}<h2>近况</h2>${m.shared.map((s) => `<div class="turn">${s.text}</div>`).join("") || "<p>还没同步。</p>"}</div>`;
    panel.querySelectorAll("[data-forget]").forEach((b) => b.addEventListener("click", async () => { await api("/api/memories", { forgetId: Number(b.dataset.forget) }); openPanel("memory"); }));
  }
  panel.querySelector(".close").onclick = () => { panel.hidden = true; ui.panel = null; saveUi(); };
}
document.querySelectorAll("[data-panel]").forEach((b) => b.addEventListener("click", () => openPanel(b.dataset.panel)));

// First-run wizard: identity notes -> archive draft -> confirm -> save.
// Appearance: describe or upload a reference; expressions can be uploaded
// per emotion afterwards, the default layer covers the meantime.
function openWizard() {
  const panel = $("#panel");
  panel.hidden = false;
  panel.innerHTML = `<div class="inner"><h2>先认识一下</h2>
    <p>把你自己的 Muse 的身份、性格、记忆材料贴进来，我据此起草档案，你确认后 TA 就是你的 Muse 本人。</p>
    <label>名字</label><input id="w-name">
    <label>代词</label><select id="w-pronoun"><option>她</option><option>他</option><option>ta</option></select>
    <label>语言</label><input id="w-lang" value="简体中文">
    <label>外形描述（或之后上传参考图生成表情集）</label><input id="w-look">
    <label>身份 / 性格 / 记忆材料</label><textarea id="w-identity" rows="8"></textarea>
    <button id="w-draft">生成档案草稿</button><div id="w-out"></div></div>`;
  $("#w-draft").onclick = async () => {
    const body = { name: $("#w-name").value, pronoun: $("#w-pronoun").value, language: $("#w-lang").value, appearance: $("#w-look").value, identity: $("#w-identity").value };
    const { draft } = await api("/api/wizard/draft", body);
    $("#w-out").innerHTML = `<label>档案草稿（JSON，可改）</label><textarea id="w-json" rows="12">${JSON.stringify(draft, null, 2)}</textarea><button id="w-save">确认，就这样</button>`;
    $("#w-save").onclick = async () => {
      await api("/api/wizard/save", { ...body, fields: JSON.parse($("#w-json").value) });
      panel.hidden = true;
      refresh();
    };
  };
}

refresh().then(() => { blinkLoop(); if (ui.panel) openPanel(ui.panel); });
