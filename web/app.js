// @ts-check
// The board. Plain ES modules, no build step: served as-is by the local server.

const COLUMNS = [
  { id: "todo", title: "To do", empty: "Add a task. A free builder picks it up." },
  { id: "in_progress", title: "In progress", empty: "Agents move cards here when they start." },
  { id: "review", title: "Review", empty: "Finished work lands here to be checked." },
  { id: "done", title: "Done", empty: "Approved work ends up here." },
];
/** Which cards the board shows. */
const VIEWS = [
  { id: "all", title: "All", key: "1" },
  { id: "you", title: "Needs you", key: "2" },
  { id: "working", title: "Working", key: "3" },
];
const AVATAR_COLORS = ["#6d5efc", "#e0598b", "#2fb3a1", "#f08c3a", "#4a90e2", "#9b59b6", "#d4a72c", "#3fae5f"];

/** @type {{ tasks: any[], agents: any[], settings: any, claude: any, version: string }} */
const state = { tasks: [], agents: [], settings: {}, claude: null, version: "" };
/** @type {Map<string, any[]>} full logs of tasks we have opened */
const logs = new Map();
let selectedId = /** @type {string|null} */ (null);
let filter = "";
let view = "all";
let editingAgentId = /** @type {string|null} */ (null);

const $ = (/** @type {string} */ sel) => /** @type {HTMLElement} */ (document.querySelector(sel));

function h(/** @type {string} */ tag, /** @type {Record<string, any>} */ attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "dataset") Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

/** Line icons (24px grid, 2px stroke), so every control speaks the same visual language. */
const ICON = /** @type {Record<string, string>} */ ({
  plus: '<path d="M12 5v14M5 12h14"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>',
  bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/>',
  sliders: '<path d="M20 7h-9M14 17H4"/><circle cx="17" cy="17" r="3"/><circle cx="7" cy="7" r="3"/>',
  keyboard: '<rect x="2" y="6" width="20" height="12" rx="2"/><path d="M6 10h.01M10 10h.01M14 10h.01M18 10h.01M7 14h10"/>',
  play: '<path d="M7 4.5v15l12-7.5z"/>',
  pause: '<path d="M8 5v14M16 5v14"/>',
  pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  rotate: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="1.5"/>',
  pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V10a3 3 0 0 0-3-3h-4"/><path d="m13 4.5-2.5 2.5L13 9.5"/>',
  merge: '<circle cx="18" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><path d="M6 21V8.5a9 9 0 0 0 9.5 9.5"/>',
  branch: '<circle cx="6" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 8.5v7M18 8.5c0 4-3 6.5-9.5 7.5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
  message: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  text: '<path d="M4 6h16M4 12h16M4 18h10"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4M12 17h.01"/>',
  list: '<path d="M9 6h12M9 12h12M9 18h12M4 6h.01M4 12h.01M4 18h.01"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
  external: '<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  upload: '<path d="M12 15V3M7 8l5-5 5 5M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/>',
  monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  issue: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2" fill="currentColor"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/>',
  left: '<path d="m15 18-6-6 6-6"/>',
  right: '<path d="m9 18 6-6-6-6"/>',
  dot: '<circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/>',
  // Column status marks, Linear style: empty, half, dot and done.
  s_todo: '<circle cx="12" cy="12" r="8" stroke-dasharray="3.2 3"/>',
  s_in_progress: '<circle cx="12" cy="12" r="8"/><path d="M12 6a6 6 0 0 1 0 12Z" fill="currentColor" stroke="none"/>',
  s_review: '<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/>',
  s_done: '<circle cx="12" cy="12" r="9" fill="currentColor" stroke="none"/><path d="m8 12.5 2.6 2.5L16 9.5" stroke="var(--surface)"/>',
});

/** An inline SVG icon. Decorative: the control around it carries the name. */
function svg(/** @type {string} */ name, cls = "ico") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "2");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  el.setAttribute("aria-hidden", "true");
  el.setAttribute("class", cls);
  el.innerHTML = ICON[name] ?? "";
  return el;
}
for (const el of document.querySelectorAll("[data-icon]")) el.replaceWith(svg(/** @type {HTMLElement} */ (el).dataset.icon ?? ""));

function colorFor(/** @type {string} */ id) {
  let n = 0;
  for (const ch of id) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[n % AVATAR_COLORS.length];
}
const agentById = (/** @type {string|undefined} */ id) => state.agents.find((a) => a.id === id);
const taskById = (/** @type {string|null} */ id) => state.tasks.find((t) => t.id === id);
const initials = (/** @type {string} */ name) => name.trim().slice(0, 1).toUpperCase() || "?";

function ago(/** @type {string} */ iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
const clock = (/** @type {string} */ iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

function toast(/** @type {string} */ text, err = false) {
  const el = h("div", { class: `toast${err ? " err" : ""}`, role: err ? "alert" : "status" }, svg(err ? "alert" : "check"), text);
  $("#toasts").append(el);
  setTimeout(() => el.remove(), err ? 6000 : 3000);
}

// ---------------------------------------------------------------- connection

const token = (() => {
  const m = /token=([\w-]+)/.exec(location.hash);
  if (m) {
    localStorage.setItem("sf-token", m[1]);
    history.replaceState(null, "", location.pathname + location.search);
    return m[1];
  }
  return localStorage.getItem("sf-token");
})();

/** @type {WebSocket|null} */
let ws = null;
let retry = 0;
let seq = 0;
/** @type {Map<string, {resolve: (v:any)=>void, reject: (e:Error)=>void}>} */
const waiting = new Map();

function setConn(/** @type {"ok"|"wait"|"down"} */ kind, /** @type {string} */ text) {
  const el = $("#conn");
  el.className = `conn ${kind === "ok" ? "ok" : kind === "down" ? "down" : ""}`;
  /** @type {HTMLElement} */ (el.querySelector(".conn-text")).textContent = text;
}

function connect() {
  if (!token) {
    $("#gate").hidden = false;
    return;
  }
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  setConn("wait", retry ? "Reconnecting…" : "Connecting…");
  let opened = false;
  ws.onopen = () => {
    opened = true;
    retry = 0;
    setConn("ok", "Connected");
    if (selectedId) send({ type: "getLog", taskId: selectedId }).catch(() => {});
  };
  ws.onmessage = (ev) => onMessage(JSON.parse(ev.data));
  ws.onclose = () => {
    for (const w of waiting.values()) w.reject(new Error("Disconnected"));
    waiting.clear();
    if (!opened && retry >= 2) {
      // Could be a stale token from an older run.
      setConn("down", "Can't connect. Is SoftwareFactory running? Open the link from your terminal.");
    } else {
      setConn("down", "Disconnected. Retrying…");
    }
    retry++;
    setTimeout(connect, Math.min(10_000, 500 * 2 ** Math.min(retry, 5)));
  };
}

/** Send a request and wait for its ack. */
function send(/** @type {Record<string, any>} */ msg) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return reject(new Error("Not connected to SoftwareFactory"));
    const id = `c${++seq}`;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, ...msg }));
  });
}

/** Send, and show a toast if it fails. */
async function act(/** @type {Record<string, any>} */ msg) {
  try {
    return await send(msg);
  } catch (e) {
    toast(/** @type {Error} */ (e).message, true);
    return undefined;
  }
}

function onMessage(/** @type {any} */ m) {
  switch (m.type) {
    case "hello":
      state.claude = m.claude;
      state.version = m.version;
      renderClaude();
      break;
    case "snapshot":
      state.tasks = m.tasks;
      state.agents = m.agents;
      state.settings = m.settings;
      $("#notice").hidden = !m.notice;
      $("#notice").replaceChildren(
        h("span", {}, m.notice ?? ""),
        m.limitUntil ? h("button", { class: "notice-action", onclick: () => act({ type: "resumeNow" }) }, "Try now") : null,
      );
      render();
      break;
    case "log": {
      const full = logs.get(m.taskId);
      if (full) full.push(m.entry);
      const t = taskById(m.taskId);
      if (t) {
        t.lastLog = m.entry;
        t.logCount++;
      }
      if (m.taskId === selectedId) appendLog(m.entry);
      updateCardLive(m.taskId);
      break;
    }
    case "taskLog":
      logs.set(m.taskId, m.log);
      if (m.taskId === selectedId) renderDrawer();
      break;
    case "ack": {
      const w = waiting.get(m.id);
      if (!w) {
        if (!m.ok) toast(m.error, true);
        break;
      }
      waiting.delete(m.id);
      if (m.ok) w.resolve(m.result);
      else w.reject(new Error(m.error));
      break;
    }
  }
}

// ---------------------------------------------------------------- rendering

function render() {
  const draft = /** @type {HTMLTextAreaElement|null} */ (document.querySelector(".composer textarea"));
  const keep = composing && draft ? { text: draft.value } : null;
  renderBoard();
  if (keep) {
    /** @type {HTMLButtonElement|null} */ (document.querySelector(".add-card-btn"))?.click();
    const ta = /** @type {HTMLTextAreaElement|null} */ (document.querySelector(".composer textarea"));
    if (ta) ta.value = keep.text;
  }
  renderAgents();
  renderSummary();
  renderViews();
  renderWelcome();
  renderAlerts();
  if (agentDialog.open) {
    renderSkills();
    renderInvite();
  }
  if (selectedId) {
    if (taskById(selectedId)) renderDrawer();
    else closeDrawer();
  }
}

/** Claude usage so far, shown in the sidebar footer when there is any. */
function renderSummary() {
  const cost = state.tasks.flatMap((t) => t.runs).reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
  const el = $("#claude-status");
  el.title = cost > 0 ? `$${cost.toFixed(2)} of Claude usage so far` : "";
}

/** All, Needs you, Working: quick views over the board, with counts. */
function renderViews() {
  const counts = { all: state.tasks.length, you: state.tasks.filter(needsYou).length, working: state.tasks.filter((t) => t.agentId).length };
  $("#views").replaceChildren(
    ...VIEWS.map((v) =>
      h(
        "button",
        {
          type: "button",
          class: `view ${v.id}`,
          "aria-pressed": String(view === v.id),
          title: `${v.title} (${v.key})`,
          onclick: () => setView(v.id),
        },
        v.title,
        h("span", { class: `n${v.id === "you" && counts.you ? " hot" : ""}` }, String(counts[/** @type {"all"|"you"|"working"} */ (v.id)])),
      ),
    ),
  );
}

function setView(/** @type {string} */ id) {
  view = id;
  renderViews();
  renderBoard();
}

/** First run: say what the board is for and make the first task one step away. */
function renderWelcome() {
  const box = $("#welcome");
  const show = state.tasks.length === 0;
  if (!show) return void (box.hidden = true);
  if (!box.hidden) return; // already showing: keep what is being typed
  box.hidden = false;
  const input = /** @type {HTMLInputElement} */ (h("input", { name: "title", placeholder: "What should your agents build?", "aria-label": "First task", autocomplete: "off", maxlength: "300" }));
  const examples = ["Build a CLI that converts CSV to JSON", "Add a dark mode toggle", "Write tests for the date helpers"];
  const step = (/** @type {string} */ id, /** @type {string} */ title, /** @type {string} */ text) => h("li", {}, svg(`s_${id}`, `status-ico s-${id} ico lg`), h("b", {}, title), text);
  box.replaceChildren(
    h(
      "div",
      {},
      h("h2", { id: "welcome-title" }, "Give your agents something to build"),
      h("p", {}, "Describe a task. A builder agent picks it up, a reviewer agent checks the work, and you give the final OK."),
      h(
        "form",
        {
          onsubmit: async (/** @type {Event} */ e) => {
            e.preventDefault();
            const title = input.value.trim();
            if (!title) return input.focus();
            if (await act({ type: "createTask", title })) toast("Task created. Watch it move across the board.");
          },
        },
        input,
        h("button", { class: "btn primary", type: "submit" }, svg("plus"), "Add task"),
      ),
      h("div", { class: "examples" }, examples.map((x) => h("button", { type: "button", class: "example", onclick: () => ((input.value = x), input.focus()) }, x))),
    ),
    h(
      "ol",
      { class: "flow", "aria-label": "How a card moves" },
      step("todo", "To do", "you add it"),
      h("li", { class: "sep", "aria-hidden": "true" }, svg("arrow", "ico sm")),
      step("in_progress", "In progress", "an agent builds"),
      h("li", { class: "sep", "aria-hidden": "true" }, svg("arrow", "ico sm")),
      step("review", "Review", "an agent checks"),
      h("li", { class: "sep", "aria-hidden": "true" }, svg("arrow", "ico sm")),
      step("done", "Done", "you approve"),
    ),
  );
}

// ---------------------------------------------------------------- alerts when a card needs you

const canNotify = "Notification" in window;
let notifyOn = canNotify && Notification.permission === "granted" && localStorage.getItem("sf-notify") === "on";
/** @type {Set<string> | null} */
let waitingBefore = null;

/** A card in Review that no agent is about to look at: it waits for you. */
function needsYou(/** @type {any} */ t) {
  return t.status === "review" && !t.agentId && !t.needsReview;
}

/** The tab title counts the cards waiting for you; with alerts on, each new one pops up while the board is in the background. */
function renderAlerts() {
  const waiting = state.tasks.filter(needsYou);
  document.title = waiting.length ? `(${waiting.length}) SoftwareFactory` : "SoftwareFactory";
  if (waitingBefore && notifyOn && document.hidden) {
    for (const t of waiting) {
      if (waitingBefore.has(t.id)) continue;
      const n = new Notification(t.title, { body: statusOf(t).text, tag: t.id, icon: "favicon.svg" });
      n.onclick = () => {
        window.focus();
        openDrawer(t.id);
        n.close();
      };
    }
  }
  waitingBefore = new Set(waiting.map((/** @type {any} */ t) => t.id));
  const bell = $("#notify");
  bell.hidden = !canNotify;
  bell.setAttribute("aria-pressed", String(notifyOn));
  bell.title = notifyOn ? "Alerts on: you get a notification when a card needs you. Click to turn off." : "Tell me when a card needs me";
}

$("#notify").addEventListener("click", async () => {
  if (notifyOn) {
    notifyOn = false;
    localStorage.setItem("sf-notify", "off");
    toast("Alerts off.");
  } else {
    const ok = (await Notification.requestPermission()) === "granted";
    notifyOn = ok;
    localStorage.setItem("sf-notify", ok ? "on" : "off");
    toast(ok ? "Alerts on. You'll get a notification when a card needs you." : "Your browser blocked notifications for this page.");
  }
  renderAlerts();
});

function matches(/** @type {any} */ t) {
  if (view === "you" && !needsYou(t)) return false;
  if (view === "working" && !t.agentId) return false;
  if (!filter) return true;
  return `${t.title} ${t.description}`.toLowerCase().includes(filter);
}

function renderBoard() {
  const board = $("#board");
  board.replaceChildren(
    ...COLUMNS.map((col) => {
      const tasks = state.tasks
        .filter((t) => t.status === col.id && matches(t))
        .sort((a, b) => (col.id === "todo" ? a.createdAt.localeCompare(b.createdAt) : b.updatedAt.localeCompare(a.updatedAt)));
      const quiet = filter || view !== "all";
      const cards = h("div", { class: "cards" }, tasks.length ? tasks.map(card) : state.tasks.length || col.id !== "todo" ? h("div", { class: "empty" }, quiet ? "Nothing here." : col.empty) : null);
      const column = h(
        "section",
        { class: `column col-${col.id}`, dataset: { status: col.id }, "aria-label": `${col.title}, ${tasks.length} cards` },
        h(
          "div",
          { class: "column-head" },
          svg(`s_${col.id}`, `status-ico s-${col.id}`),
          h("span", {}, col.title),
          h("span", { class: "count" }, String(tasks.length)),
          col.id === "todo"
            ? h(
                "span",
                { class: "col-actions" },
                state.settings.repoPath || state.claude?.demo
                  ? h("button", { class: "icon-btn", title: "Add open GitHub issues as cards", "aria-label": "Add open GitHub issues as cards", onclick: importIssues }, svg("issue"))
                  : null,
                h("button", { class: "icon-btn", title: "New task with details (N)", "aria-label": "New task with details", onclick: () => openNewTask() }, svg("plus")),
              )
            : null,
        ),
        cards,
        col.id === "todo" ? composer() : null,
      );
      wireDrop(column, col.id);
      return column;
    }),
  );
}

async function importIssues() {
  toast("Looking for open GitHub issues…");
  const r = await act({ type: "importIssues" });
  if (r) toast(r.created ? `Added ${plural(r.created, "issue")} as ${r.created === 1 ? "a card" : "cards"}.` : "No new open issues.");
}

/** Cards this one waits for that are not Done yet. */
const blockersOf = (/** @type {any} */ t) => (t.dependsOn ?? []).map(taskById).filter((/** @type {any} */ d) => d && d.status !== "done");
const childrenOf = (/** @type {any} */ t) => state.tasks.filter((c) => c.parentId === t.id);
const lastBuild = (/** @type {any} */ t) => t.runs.filter((/** @type {any} */ r) => r.kind !== "review").at(-1);
const plural = (/** @type {number} */ n, /** @type {string} */ word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Where a card stands, in one line: what is happening, who is on it, and whether it is your turn.
 * The tone is its color: blue while an agent works, amber or red when it waits for you.
 * @returns {{ tone: string, text: string, icon?: string, spin?: boolean, who?: string, you?: boolean }}
 */
function statusOf(/** @type {any} */ t) {
  const run = t.runs.at(-1);
  const build = lastBuild(t);
  const reviewer = agentById(t.review?.agentId)?.name ?? "the reviewer";
  const agent = agentById(t.agentId);
  const blockers = blockersOf(t);
  const kids = childrenOf(t);
  if (t.status === "todo") {
    if (blockers.length) {
      const subtasks = kids.length && blockers.every((/** @type {any} */ b) => b.parentId === t.id);
      return { tone: "violet", icon: "link", text: `Waiting on ${plural(blockers.length, subtasks ? "subtask" : "card")}` };
    }
    if (t.feedback?.startsWith("New feedback on your pull request")) return { tone: "amber", icon: "message", text: "Comments on the PR. Fixing next" };
    if (t.feedback?.startsWith("The pull request has merge conflicts")) return { tone: "amber", icon: "merge", text: "Merge conflict. Fixing next" };
    if (t.feedback && t.checks?.state === "failed") return { tone: "amber", icon: "rotate", text: "Tests failed. Fixing next" };
    if (t.feedback) return { tone: "amber", icon: "rotate", text: t.review?.verdict === "changes" ? `Changes asked by ${reviewer}` : "Going again with new notes" };
    return { tone: "gray", icon: "s_todo", text: "Up next" };
  }
  if (t.status === "in_progress" && !t.agentId && t.checks?.state === "running") return { tone: "blue", spin: true, text: "Running the tests" };
  if (t.status === "in_progress") return { tone: "blue", spin: true, text: kids.length && !blockers.length ? "Integrating" : "Building", who: agent?.name };
  if (t.status === "review") {
    if (t.agentId) return { tone: "blue", icon: "eye", text: "Reviewing", who: agent?.name };
    if (t.needsReview) return { tone: "gray", icon: "eye", text: "Waiting for a reviewer" };
    if (build?.outcome === "error") return { tone: "red", icon: "alert", text: "Failed. Needs you", you: true };
    if (build?.outcome === "cancelled" || run?.outcome === "cancelled") return { tone: "gray", icon: "stop", text: "Stopped. Needs you", you: true };
    if (t.review?.verdict === "approved" && run?.kind === "review") return { tone: "green", icon: "check", text: `Approved by ${reviewer}. Your OK next`, you: true };
    return { tone: "amber", icon: "user", text: "Ready for your review", you: true };
  }
  if (t.pr?.state === "merged") return { tone: "violet", icon: "merge", text: "Merged" };
  return { tone: "green", icon: "s_done", text: "Done" };
}

/** The status, plus subtask and pull request, as labels for the opened card. */
function labelsFor(/** @type {any} */ t) {
  const st = statusOf(t);
  const out = [[st.tone, st.who ? `${st.text} · ${st.who}` : st.text]];
  if (t.parentId) out.push(["gray", "Subtask"]);
  if (t.prUrl) out.push(prLabel(t));
  return out;
}

/** The card's pull request as a label: its number and how its checks stand. */
function prLabel(/** @type {any} */ t) {
  const pr = t.pr;
  const name = pr?.number ? `PR #${pr.number}` : "PR";
  if (!pr) return ["violet", name];
  if (pr.state === "merged") return ["violet", `${name} merged`];
  if (pr.state === "closed") return ["gray", `${name} closed`];
  if (pr.checks === "failing") return ["red", `${name} checks failing`];
  if (pr.checks === "pending") return ["amber", `${name} checks running`];
  if (pr.checks === "passing") return ["green", `${name} checks pass`];
  return ["violet", name];
}

/** The pull request on the front of a card: number, and a check, cross or dot for its checks. */
function prBadge(/** @type {any} */ t) {
  if (!t.prUrl) return null;
  const pr = t.pr;
  const num = pr?.number ? `#${pr.number}` : "PR";
  if (pr?.state === "merged") return h("span", { class: "pr-badge merged", title: "Pull request merged" }, svg("merge", "ico sm"), num);
  if (pr?.state === "closed") return h("span", { class: "pr-badge", title: "Pull request closed" }, svg("pr", "ico sm"), num);
  const [cls, mark, title] =
    pr?.checks === "failing"
      ? ["bad", "x", `Checks failing${pr.failing?.length ? `: ${pr.failing.join(", ")}` : ""}`]
      : pr?.checks === "pending"
        ? ["wait", "dot", "Checks running"]
        : pr?.checks === "passing"
          ? ["ok", "check", "Checks pass"]
          : ["", "", "Pull request"];
  return h("span", { class: `pr-badge ${cls}`, title }, svg("pr", "ico sm"), num, mark ? svg(mark, "ico sm state") : null);
}

/** Where the board serves a card's screenshot. Same token as the WebSocket. */
const shotSrc = (/** @type {any} */ t, /** @type {any} */ s) => `/api/shots/${encodeURIComponent(t.id)}/${encodeURIComponent(s.file)}?token=${encodeURIComponent(token ?? "")}`;

/** The newest screenshot, on top of the card like a Trello cover. */
function cover(/** @type {any} */ t) {
  // Prefer the newest wide one: a phone-width shot makes a poor cover.
  const s = [...(t.shots ?? [])].reverse().find((/** @type {any} */ x) => !x.width || x.width >= 800) ?? t.shots?.at(-1);
  if (!s) return null;
  return h("div", { class: "card-cover" }, h("img", { src: shotSrc(t, s), alt: s.caption, loading: "lazy", decoding: "async", draggable: "false" }));
}

/** The card's screenshots as a grid; each opens in the viewer. */
function shotGrid(/** @type {any} */ t) {
  const shots = t.shots ?? [];
  if (!shots.length) return null;
  return h(
    "section",
    { class: "section" },
    h("h3", {}, "Screenshots", h("span", { class: "right" }, plural(shots.length, "image"))),
    h(
      "div",
      { class: "shots" },
      shots.map((/** @type {any} */ s, /** @type {number} */ i) =>
        h(
          "button",
          { type: "button", class: "shot", title: s.caption, onclick: () => openShot(t.id, i) },
          h("span", { class: "shot-img" }, h("img", { src: shotSrc(t, s), alt: "", loading: "lazy", decoding: "async" })),
          h("span", { class: "shot-cap" }, s.caption),
          h("span", { class: "shot-meta" }, [agentById(s.agentId)?.name, s.width ? `${s.width}px wide` : null, ago(s.at)].filter(Boolean).join(" · ")),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------ screenshot viewer

const shotDialog = /** @type {HTMLDialogElement} */ ($("#shot-viewer"));
let shotAt = { taskId: "", index: 0 };

function openShot(/** @type {string} */ taskId, /** @type {number} */ index) {
  shotAt = { taskId, index };
  renderShot();
  if (!shotDialog.open) shotDialog.showModal();
}

function renderShot() {
  const t = taskById(shotAt.taskId);
  const shots = t?.shots ?? [];
  if (!t || !shots.length) return shotDialog.open && shotDialog.close();
  shotAt.index = Math.max(0, Math.min(shotAt.index, shots.length - 1));
  const s = shots[shotAt.index];
  const step = (/** @type {number} */ d) => {
    shotAt.index = (shotAt.index + d + shots.length) % shots.length;
    renderShot();
  };
  const many = shots.length > 1;
  $("#shot-body").replaceChildren(
    h(
      "div",
      { class: "viewer-head" },
      h("div", { class: "viewer-title" }, h("b", {}, s.caption), h("span", { class: "hint" }, [agentById(s.agentId)?.name, s.width && s.height ? `${s.width}×${s.height}` : null, ago(s.at), many ? `${shotAt.index + 1} of ${shots.length}` : null].filter(Boolean).join(" · "))),
      h("a", { class: "icon-btn", href: shotSrc(t, s), target: "_blank", rel: "noopener noreferrer", title: "Open full size", "aria-label": "Open full size" }, svg("external")),
      h("button", { type: "button", class: "icon-btn", title: "Close (Esc)", "aria-label": "Close", onclick: () => shotDialog.close() }, svg("x")),
    ),
    h(
      "div",
      { class: "viewer-stage" },
      many ? h("button", { type: "button", class: "icon-btn nav nav-prev", title: "Previous (←)", "aria-label": "Previous screenshot", onclick: () => step(-1) }, svg("left")) : null,
      h("img", { src: shotSrc(t, s), alt: s.caption }),
      many ? h("button", { type: "button", class: "icon-btn nav nav-next", title: "Next (→)", "aria-label": "Next screenshot", onclick: () => step(1) }, svg("right")) : null,
    ),
    s.url ? h("div", { class: "viewer-foot" }, h("span", { class: "hint" }, "Page: "), h("code", {}, s.url)) : null,
  );
}

shotDialog.addEventListener("keydown", (e) => {
  const t = taskById(shotAt.taskId);
  const n = t?.shots?.length ?? 0;
  if (n < 2 || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
  e.preventDefault();
  shotAt.index = (shotAt.index + (e.key === "ArrowRight" ? 1 : -1) + n) % n;
  renderShot();
});
shotDialog.addEventListener("click", (e) => e.target === shotDialog && shotDialog.close());

function card(/** @type {any} */ t) {
  const st = statusOf(t);
  const agent = agentById(t.agentId) ?? agentById(t.runs.at(-1)?.agentId);
  const kids = childrenOf(t);
  const live =
    t.status === "in_progress" && liveText(t.lastLog)
      ? h("div", { class: "card-live", "data-live": t.id }, liveText(t.lastLog))
      : h("div", { class: "card-live", "data-live": t.id, hidden: true });
  const el = h(
    "article",
    {
      class: `card tone-${st.tone}${st.you ? " needs-you" : ""}${t.id === selectedId ? " selected" : ""}`,
      draggable: "true",
      tabindex: "0",
      "aria-label": `${t.title}. ${st.text}`,
      dataset: { id: t.id },
      onclick: () => openDrawer(t.id),
      onkeydown: (/** @type {KeyboardEvent} */ e) => e.key === "Enter" && openDrawer(t.id),
      ondragstart: (/** @type {DragEvent} */ e) => {
        e.dataTransfer?.setData("text/plain", t.id);
        el.classList.add("dragging");
      },
      ondragend: () => el.classList.remove("dragging"),
    },
    cover(t),
    h(
      "div",
      { class: "card-status" },
      st.spin ? h("span", { class: "spinner", "aria-hidden": "true" }) : svg(st.icon ?? "dot", "ico sm"),
      h("span", { class: "txt" }, st.text, st.who ? h("span", { class: "who" }, ` · ${st.who}`) : null),
    ),
    h("div", { class: "card-title" }, t.title),
    live,
    h(
      "div",
      { class: "card-meta" },
      prBadge(t),
      kids.length ? h("span", { class: "meta-i", title: "Subtasks done" }, svg("list", "ico sm"), `${kids.filter((/** @type {any} */ k) => k.status === "done").length}/${kids.length}`) : null,
      t.parentId ? h("span", { class: "meta-i", title: `Part of: ${taskById(t.parentId)?.title ?? "another card"}` }, svg("link", "ico sm"), "Subtask") : null,
      t.issue ? h("span", { class: "meta-i", title: `From GitHub issue #${t.issue.number}` }, svg("issue", "ico sm"), `#${t.issue.number}`) : null,
      t.shots?.length ? h("span", { class: "meta-i", title: plural(t.shots.length, "screenshot") }, svg("image", "ico sm"), String(t.shots.length)) : null,
      t.description ? h("span", { class: "meta-i", title: "Has details" }, svg("text", "ico sm")) : null,
      t.logCount ? h("span", { class: "meta-i", title: `${t.logCount} lines in its terminal` }, svg("terminal", "ico sm"), String(t.logCount)) : null,
      h("span", { class: "spacer" }),
      agent ? h("span", { class: "mini-avatar", style: `background:${colorFor(agent.id)}`, title: agent.name }, initials(agent.name)) : null,
    ),
  );
  return el;
}

let composing = false;
/** Trello's "+ Add a card" at the bottom of a list. */
function composer() {
  const wrap = h("div", { class: "add-card" });
  const show = () => {
    composing = true;
    const ta = /** @type {HTMLTextAreaElement} */ (h("textarea", { placeholder: "What should be built? Press Enter to add.", maxlength: "300", "aria-label": "New task title" }));
    const submit = async () => {
      const title = ta.value.trim();
      if (!title) return ta.focus();
      ta.value = "";
      await act({ type: "createTask", title });
      // The snapshot re-renders the board; reopen the composer to add another.
      requestAnimationFrame(() => /** @type {HTMLButtonElement|null} */ (document.querySelector(".add-card-btn"))?.click());
    };
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        submit();
      }
      if (e.key === "Escape") hide();
    });
    wrap.replaceChildren(
      h(
        "div",
        { class: "composer" },
        ta,
        h(
          "div",
          { class: "composer-row" },
          h("button", { class: "btn primary", onclick: submit }, "Add task"),
          h("button", { class: "icon-btn", title: "Cancel (Esc)", "aria-label": "Cancel", onclick: hide }, svg("x")),
          h("span", { style: "flex:1" }),
          h("button", { class: "btn quiet", title: "Add with details", onclick: () => (hide(), openNewTask(ta.value)) }, "Details…"),
        ),
      ),
    );
    ta.focus();
  };
  const hide = () => {
    composing = false;
    wrap.replaceChildren(h("button", { class: "add-card-btn", onclick: show }, svg("plus"), "Add task"));
  };
  hide();
  return wrap;
}

/** The one line shown on the front of a running card. Tool output and notes don't replace it. */
function liveText(/** @type {any} */ e) {
  if (!e || e.kind === "info" || e.kind === "output") return "";
  return e.kind === "thinking" ? "Thinking…" : String(e.text).split("\n")[0];
}

function updateCardLive(/** @type {string} */ taskId) {
  const t = taskById(taskId);
  const el = /** @type {HTMLElement|null} */ (document.querySelector(`[data-live="${taskId}"]`));
  const text = t && liveText(t.lastLog);
  if (!t || !el || t.status !== "in_progress" || !text) return;
  el.hidden = false;
  el.textContent = text;
}

function wireDrop(/** @type {HTMLElement} */ column, /** @type {string} */ status) {
  column.addEventListener("dragover", (e) => {
    e.preventDefault();
    column.classList.add("drop");
  });
  column.addEventListener("dragleave", (e) => {
    if (!column.contains(/** @type {Node} */ (e.relatedTarget))) column.classList.remove("drop");
  });
  column.addEventListener("drop", async (e) => {
    e.preventDefault();
    column.classList.remove("drop");
    const id = e.dataTransfer?.getData("text/plain");
    const t = id && taskById(id);
    if (!t || t.status === status) return;
    if (status === "done" && t.status === "review") return void act({ type: "approve", taskId: id });
    await act({ type: "moveTask", taskId: id, status });
  });
}

function renderAgents() {
  const list = $("#agents");
  list.replaceChildren(
    ...state.agents.map((a) => {
      const task = taskById(a.taskId);
      const duty = a.duties?.includes("review") ? (a.duties.includes("build") ? "Both" : "Reviewer") : "Builder";
      const doing = a.doing === "review" ? "Reviewing" : "Building";
      const status = a.paused ? "Paused" : a.busy ? `${doing} ${task?.title ?? "a card"}` : `Idle${a.model ? ` · ${a.model}` : ""}`;
      const open = () => openAgentDialog(a);
      return h(
        "li",
        {
          class: `agent${a.busy ? " busy" : ""}${a.paused ? " paused" : ""}`,
          tabindex: "0",
          role: "button",
          "aria-label": `${a.name}, ${duty.toLowerCase()}. ${status}. Edit agent`,
          title: a.role || "Edit this agent",
          onclick: open,
          onkeydown: (/** @type {KeyboardEvent} */ e) => (e.key === "Enter" || e.key === " ") && (e.preventDefault(), open()),
        },
        h("div", { class: "avatar", style: `background:${colorFor(a.id)}` }, initials(a.name), h("span", { class: "presence" })),
        h(
          "div",
          { style: "min-width:0" },
          h(
            "div",
            { class: "agent-name" },
            h("span", { class: "nm" }, a.name),
            h("span", { class: "tag" }, duty),
            a.terminal ? h("span", { class: "term-ico", title: "Running in its own terminal", "aria-label": "in its own terminal" }, svg("terminal", "ico sm")) : null,
          ),
          h("div", { class: "agent-state" }, a.busy && !a.paused ? [h("b", {}, doing), ` ${task?.title ?? "a card"}`] : status),
        ),
        h(
          "div",
          { class: "agent-menu" },
          h(
            "button",
            {
              class: "icon-btn",
              title: a.paused ? `Resume ${a.name}` : `Pause ${a.name}`,
              "aria-label": a.paused ? `Resume ${a.name}` : `Pause ${a.name}`,
              onclick: (/** @type {Event} */ e) => {
                e.stopPropagation();
                act({ type: "updateAgent", agentId: a.id, paused: !a.paused });
              },
            },
            svg(a.paused ? "play" : "pause", "ico sm"),
          ),
        ),
      );
    }),
  );
}

function renderClaude() {
  const el = $("#claude-status");
  const c = state.claude;
  el.className = "claude";
  if (!c) return void (el.textContent = "");
  if (c.demo) {
    el.textContent = "Demo mode: agents pretend. Restart without --demo to use Claude Code.";
    el.classList.add("warn");
  } else if (c.found) {
    el.textContent = `Claude Code ${c.version ?? ""} on your Claude login · v${state.version}`;
  } else {
    el.textContent = "Claude Code not found. Install it (npm install -g @anthropic-ai/claude-code) and run claude once to sign in.";
    el.classList.add("warn");
  }
}

// ---------------------------------------------------------------- drawer

function openDrawer(/** @type {string} */ id) {
  const wasOpen = Boolean(selectedId);
  selectedId = id;
  if (!logs.has(id)) act({ type: "getLog", taskId: id });
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  renderDrawer();
  renderBoard();
  // Move focus into the panel, so keyboard and screen reader users land on the card they opened.
  if (!wasOpen) /** @type {HTMLElement|null} */ (document.querySelector(".card-back"))?.focus({ preventScroll: true });
}

function closeDrawer() {
  const id = selectedId;
  selectedId = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  renderBoard();
  // Back to the card it came from.
  if (id) /** @type {HTMLElement|null} */ (document.querySelector(`.card[data-id="${id}"]`))?.focus({ preventScroll: true });
}

// Keep Tab inside the open card panel, like any modal dialog.
$("#drawer").addEventListener("keydown", (e) => {
  if (e.key !== "Tab") return;
  const items = /** @type {HTMLElement[]} */ ([...$("#drawer").querySelectorAll("a[href], button, input, textarea, select, summary, [tabindex='0']")]).filter((el) => !el.hasAttribute("disabled") && el.offsetParent);
  if (!items.length) return;
  const first = items[0];
  const last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && document.activeElement === last) {
    e.preventDefault();
    first.focus();
  }
});

/** What happens next on a card, and the buttons for it. The first button is the one main action. */
function nextStep(/** @type {any} */ t) {
  const st = statusOf(t);
  const agent = agentById(t.agentId);
  const run = t.runs.at(-1);
  const build = lastBuild(t);
  const approve = () => act({ type: "approve", taskId: t.id });
  const again = () => act({ type: "moveTask", taskId: t.id, status: "todo" });
  const btn = (/** @type {string} */ cls, /** @type {string} */ icon, /** @type {string} */ text, /** @type {() => any} */ onclick) => h("button", { type: "button", class: `btn ${cls}`, onclick }, svg(icon), text);
  const reviewers = state.agents.some((a) => a.duties?.includes("review") && !a.paused);
  const askReviewer = reviewers ? btn("quiet", "eye", "Ask a reviewer", () => act({ type: "requestReview", taskId: t.id })) : null;
  const toChanges = btn("secondary", "message", "Request changes", () => /** @type {HTMLElement|null} */ (document.querySelector(".sendback textarea"))?.focus());
  if (t.status === "in_progress" && !t.agentId && t.checks?.state === "running") {
    return { text: `The board is running the tests (${t.checks.command}). If they pass, the card goes to review; if not, back to its builder with the output.`, actions: [btn("secondary", "stop", "Stop", () => act({ type: "cancel", taskId: t.id }))] };
  }
  if (t.status === "in_progress") {
    return { text: `${agent?.name ?? "An agent"} is building this. Type in the terminal below to steer it while it works.`, actions: [btn("secondary", "stop", "Stop", () => act({ type: "cancel", taskId: t.id }))] };
  }
  if (t.status === "todo") {
    const blockers = blockersOf(t);
    if (blockers.length) {
      const own = childrenOf(t).length > 0;
      const what = blockers.length === 1 ? (own ? "its subtask is" : "the card it waits on is") : own ? `its ${blockers.length} subtasks are` : `the ${blockers.length} cards it waits on are`;
      return { text: `Starts by itself once ${what} done.`, actions: [] };
    }
    const free = state.agents.some((a) => a.duties?.includes("build") && !a.paused && !a.busy);
    return { text: free ? "A builder picks this up in a moment." : "Waiting for a free builder. All of them are busy or paused.", actions: [] };
  }
  if (t.status === "review") {
    if (t.agentId) return { text: `${agent?.name ?? "An agent"} is reviewing this.`, actions: [btn("secondary", "stop", "Stop review", () => act({ type: "cancel", taskId: t.id }))] };
    if (t.needsReview) return { text: "Waiting for a free reviewer agent. You can approve it yourself instead.", actions: [btn("quiet", "check", "Approve now", approve)] };
    if (build?.outcome === "error") return { text: "The last run failed. Read what went wrong below, then run it again or tell the agent what to change.", actions: [btn("primary", "rotate", "Run again", again)] };
    if (build?.outcome === "cancelled" || run?.outcome === "cancelled") return { text: "Stopped before it finished. Run it again when you're ready.", actions: [btn("primary", "rotate", "Run again", again), btn("quiet", "check", "Approve as is", approve)] };
    const approved = st.tone === "green";
    return {
      text: approved ? `${agentById(t.review?.agentId)?.name ?? "The reviewer"} approved this. Look over the summary${t.prUrl ? " and the pull request" : ""}, then give your OK.` : `Ready for your review. Look over the summary${t.prUrl ? " and the pull request" : ""}, then approve it or ask for changes.`,
      actions: [btn("success", "check", "Approve", approve), t.sessionId ? toChanges : null, approved ? null : askReviewer].filter(Boolean),
    };
  }
  if (t.prUrl && t.pr?.state === "open") return { text: `Done. Pull request${t.pr.number ? ` #${t.pr.number}` : ""} is open${t.pr.checks === "passing" ? " and its checks pass" : ""}.`, actions: [h("a", { class: "btn secondary", href: t.prUrl, target: "_blank", rel: "noopener noreferrer" }, svg("external"), "Open pull request")] };
  return { text: t.pr?.state === "merged" ? "Done and merged." : "Done.", actions: [btn("quiet", "undo", "Reopen", () => act({ type: "moveTask", taskId: t.id, status: "review" }))] };
}

function renderDrawer() {
  const t = taskById(selectedId);
  const drawer = $("#drawer");
  if (!t) return;
  // Keep focus and typing intact when a snapshot arrives while editing.
  const active = document.activeElement;
  if (drawer.contains(active) && (active?.tagName === "INPUT" || active?.tagName === "TEXTAREA")) {
    refreshLogOnly(t);
    return;
  }
  const scroller = drawer.querySelector(".card-back");
  const keepScroll = scroller?.getAttribute("data-id") === t.id ? scroller.scrollTop : 0;
  const agent = agentById(t.agentId);
  const lastAgent = agentById(t.runs.at(-1)?.agentId);
  const run = t.runs.at(-1);
  const col = COLUMNS.find((c) => c.id === t.status);
  const st = statusOf(t);
  const step = nextStep(t);

  const title = h("input", { class: "title-input", value: t.title, maxlength: "300", "aria-label": "Title" });
  title.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, title: /** @type {HTMLInputElement} */ (title).value }));
  const desc = h("textarea", { class: "desc-input", rows: t.description ? "3" : "2", placeholder: "Add details for the agent: what it should do, constraints, examples…", "aria-label": "Description" }, t.description);
  desc.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, description: /** @type {HTMLTextAreaElement} */ (desc).value }));

  let sendBack = null;
  if (t.status === "review" && t.sessionId && !t.agentId) {
    const notes = /** @type {HTMLTextAreaElement} */ (h("textarea", { rows: "3", placeholder: "What should change? The agent continues where it left off.", "aria-label": "What should change" }));
    sendBack = h(
      "section",
      { class: "section sendback" },
      h("h3", {}, "Request changes"),
      notes,
      h(
        "div",
        {},
        h(
          "button",
          {
            type: "button",
            class: "btn secondary",
            onclick: async () => {
              if (!notes.value.trim()) return toast("Write what should change first.", true);
              await act({ type: "sendBack", taskId: t.id, notes: notes.value });
            },
          },
          svg("undo"),
          "Send back to the agent",
        ),
      ),
    );
  }

  const summary =
    run?.summary && t.status !== "in_progress"
      ? h("section", { class: "section" }, h("h3", {}, run.outcome === "error" ? "What went wrong" : "Agent's summary"), h("div", { class: `summary${run.outcome === "error" ? " err" : ""}` }, run.summary))
      : null;

  const linkCard = (/** @type {any} */ c) =>
    h(
      "li",
      { class: "linked", tabindex: "0", role: "button", onclick: () => openDrawer(c.id), onkeydown: (/** @type {KeyboardEvent} */ e) => e.key === "Enter" && openDrawer(c.id) },
      svg(`s_${c.status}`, `dot-s s-${c.status}`),
      h("span", {}, c.title),
      h("span", { class: "hint" }, statusOf(c).text),
    );
  const kids = childrenOf(t);
  const blockers = blockersOf(t).filter((/** @type {any} */ b) => b.parentId !== t.id);
  const parent = taskById(t.parentId);
  const reviewerName = agentById(t.review?.agentId)?.name ?? "Reviewer";
  const teamwork = [
    parent ? h("section", { class: "section" }, h("h3", {}, "Part of"), h("ul", { class: "linked-list" }, linkCard(parent))) : null,
    kids.length
      ? h("section", { class: "section" }, h("h3", {}, "Subtasks", h("span", { class: "right" }, `${kids.filter((/** @type {any} */ k) => k.status === "done").length} of ${kids.length} done`)), h("ul", { class: "linked-list" }, kids.map(linkCard)))
      : null,
    blockers.length ? h("section", { class: "section" }, h("h3", {}, "Waiting on"), h("ul", { class: "linked-list" }, blockers.map(linkCard))) : null,
    t.review
      ? h(
          "section",
          { class: "section" },
          h("h3", {}, t.review.verdict === "approved" ? `${reviewerName} approved` : `${reviewerName} asked for changes`, h("span", { class: "right" }, ago(t.review.at))),
          h("div", { class: `summary${t.review.verdict === "changes" ? " err" : ""}` }, t.review.notes),
        )
      : null,
  ].filter(Boolean);

  const logBox = h("div", { class: "log", id: "log" });
  const who = agent ?? lastAgent;
  const prop = (/** @type {string} */ name, /** @type {any} */ value) => [h("dt", {}, name), h("dd", {}, value)];
  const moveTo = COLUMNS.filter((c) => c.id !== t.status && c.id !== "in_progress").map((c) =>
    h(
      "button",
      { type: "button", class: "btn quiet", onclick: () => (c.id === "done" && t.status === "review" ? act({ type: "approve", taskId: t.id }) : act({ type: "moveTask", taskId: t.id, status: c.id })) },
      svg(`s_${c.id}`, `ico s-${c.id}`),
      c.title,
    ),
  );

  drawer.replaceChildren(
    h(
      "div",
      { class: "card-back", "data-id": t.id, tabindex: "-1", role: "dialog", "aria-modal": "true", "aria-label": t.title, onclick: (/** @type {Event} */ e) => e.stopPropagation() },
      h(
        "div",
        { class: "back-head" },
        h(
          "div",
          { class: "back-top" },
          h("span", { class: `pill tone-${st.tone}` }, st.spin ? h("span", { class: "spinner", "aria-hidden": "true" }) : svg(st.icon ?? "dot", "ico sm"), st.text),
          h("span", { class: "in-list" }, "in ", h("b", {}, col?.title ?? t.status)),
          h("button", { class: "icon-btn close", title: "Close (Esc)", "aria-label": "Close", onclick: closeDrawer }, svg("x")),
        ),
        title,
        desc,
      ),
      h(
        "div",
        { class: `next tone-${st.tone}${st.you ? " you" : ""}` },
        h("p", {}, step.text),
        step.actions.length ? h("div", { class: "next-actions" }, step.actions) : null,
      ),
      h(
        "div",
        { class: "back-body" },
        h(
          "div",
          { class: "back-main" },
          shotGrid(t) ?? "",
          summary ?? "",
          h(
            "section",
            { class: "section" },
            h("h3", {}, "Terminal", agent ? h("span", { class: "live-dot" }, "Live") : null, h("span", { class: "right" }, `${t.logCount} lines`)),
            terminal(t, agent, logBox),
          ),
          sendBack ?? "",
          ...teamwork,
        ),
        h(
          "aside",
          { class: "back-side", "aria-label": "Card details" },
          h(
            "dl",
            { class: "meta" },
            ...prop("Agent", who ? h("span", { class: "who-row" }, h("span", { class: "mini-avatar", style: `background:${colorFor(who.id)}` }, initials(who.name)), who.name) : h("span", { class: "hint" }, "Not started")),
            ...(t.prUrl
              ? prop(
                  "Pull request",
                  h(
                    "span",
                    { class: "pr-prop" },
                    h("a", { href: t.prUrl, target: "_blank", rel: "noopener noreferrer", class: "pr-link" }, prBadge(t)),
                    t.pr?.failing?.length ? h("span", { class: "hint" }, `Failing: ${t.pr.failing.join(", ")}`) : null,
                    t.pr?.conflict ? h("span", { class: "hint" }, "Has merge conflicts") : null,
                    t.pr?.mergeError ? h("span", { class: "hint" }, `Couldn't merge: ${t.pr.mergeError}`) : null,
                    t.prShots?.error
                      ? h("span", { class: "hint" }, `Screenshots not shown on it: ${t.prShots.error}`)
                      : t.prShots?.commentId
                        ? h("span", { class: "hint" }, `Shows ${plural(t.prShots.count, "screenshot")}`)
                        : null,
                  ),
                )
              : []),
            ...(t.issue ? prop("Issue", h("a", { href: t.issue.url, target: "_blank", rel: "noopener noreferrer", class: "pr-link" }, svg("issue", "ico sm"), ` #${t.issue.number}`)) : []),
            ...(t.checks
              ? prop(
                  "Tests",
                  h(
                    "span",
                    { class: "pr-prop" },
                    h("span", { class: `test-state ${t.checks.state}` }, svg(t.checks.state === "passed" ? "check" : t.checks.state === "failed" ? "x" : "dot", "ico sm"), t.checks.state === "running" ? "Running" : t.checks.state === "passed" ? "Passed" : "Failed"),
                    h("code", {}, t.checks.command),
                    h("span", { class: "hint" }, ago(t.checks.at)),
                  ),
                )
              : []),
            ...(t.branch ? prop("Branch", h("span", {}, h("code", {}, t.branch), t.base ? h("span", { class: "hint" }, ` from ${t.base}`) : null)) : []),
            ...prop("Folder", h("code", { title: t.workspace }, t.workspace)),
            ...prop("Runs", t.runs.length ? `${t.runs.length}${run?.outcome ? ` · last ${run.outcome}` : " · running"}${run?.costUsd ? ` · $${run.costUsd.toFixed(2)}` : ""}` : "None yet"),
            ...prop("Created", ago(t.createdAt)),
          ),
          moveTo.length ? h("div", { class: "move" }, h("div", { class: "mini-label" }, "Move to"), moveTo) : null,
          h(
            "button",
            {
              type: "button",
              class: "btn danger",
              onclick: async () => {
                if (!confirm(`Delete "${t.title}"? Its folder stays on disk.`)) return;
                const ok = await act({ type: "deleteTask", taskId: t.id });
                if (ok !== undefined) closeDrawer();
              },
            },
            svg("trash"),
            "Delete card",
          ),
        ),
      ),
    ),
  );
  for (const e of logs.get(t.id) ?? []) appendLogTo(logBox, e);
  logBox.scrollTop = logBox.scrollHeight;
  const back = /** @type {HTMLElement} */ (drawer.querySelector(".card-back"));
  if (keepScroll) back.scrollTop = keepScroll;
}

/** The card's terminal: the agent's session as it happens, and a prompt to talk to it. */
function terminal(/** @type {any} */ t, /** @type {any} */ agent, /** @type {HTMLElement} */ logBox) {
  const input = /** @type {HTMLInputElement} */ (
    h("input", {
      class: "term-input",
      "aria-label": "Message the agent",
      autocomplete: "off",
      placeholder: agent ? `Message ${agent.name} while it works…` : t.status === "done" ? "Send a follow-up and run it again…" : "Tell the agent what to do next, and run it again…",
    })
  );
  const form = h(
    "form",
    {
      class: "term-prompt",
      onsubmit: async (/** @type {Event} */ e) => {
        e.preventDefault();
        const text = input.value.trim();
        if (!text) return;
        input.value = "";
        const r = await act({ type: "message", taskId: t.id, text });
        if (r === "queued") toast("Sent. The card goes back to To do and an agent continues with your message.");
      },
    },
    h("span", { class: "term-ps1" }, "you ›"),
    input,
  );
  const who = agent ? agent.name.toLowerCase() : "card";
  return h(
    "div",
    { class: "term" },
    h("div", { class: "term-bar" }, svg("terminal", "ico sm"), h("span", {}, `${who}@softwarefactory — ${t.id}`)),
    logBox,
    form,
  );
}

function refreshLogOnly(/** @type {any} */ t) {
  const box = document.getElementById("log");
  if (!box) return;
  box.replaceChildren();
  for (const e of logs.get(t.id) ?? []) appendLogTo(box, e);
  box.scrollTop = box.scrollHeight;
}

const LOG_ICON = /** @type {Record<string, string>} */ ({ thinking: "∴", tool: "▸", output: "↳", text: "", result: "✓", error: "!", user: "›", comment: "»", info: "·" });

/** One line of a card's activity. Thinking and tool output fold away so the story stays readable. */
function logLine(/** @type {any} */ e) {
  const time = h("time", { datetime: e.at }, clock(e.at));
  const icon = h("span", { class: "gl", "aria-hidden": "true" }, LOG_ICON[e.kind] ?? "");
  const lines = String(e.text).split("\n");
  if (e.kind === "thinking" || (e.kind === "output" && lines.length > 3) || (e.kind === "error" && lines.length > 3)) {
    const label = e.kind === "thinking" ? "Thinking" : e.kind === "output" ? `Output · ${lines.length} lines` : "Error";
    return h(
      "div",
      { class: `log-line ${e.kind}` },
      time,
      h("details", { class: "fold" }, h("summary", {}, icon, h("b", {}, label), " ", h("span", { class: "peek" }, lines[0].slice(0, 120))), h("pre", {}, e.text)),
    );
  }
  return h("div", { class: `log-line ${e.kind}` }, time, h("span", { class: "txt" }, icon, e.text));
}

/** Append a line, with a header whenever a different agent starts writing. */
function appendLogTo(/** @type {HTMLElement} */ box, /** @type {any} */ e) {
  if (e.agentId && box.dataset.agent !== e.agentId) {
    const a = agentById(e.agentId);
    box.append(
      h("div", { class: "log-agent" }, h("span", { class: "mini-avatar", style: `background:${colorFor(e.agentId)}` }, initials(a?.name ?? "?")), a?.name ?? "Agent"),
    );
  }
  if (e.agentId) box.dataset.agent = e.agentId;
  else if (e.kind === "user" || e.kind === "info") delete box.dataset.agent;
  box.append(logLine(e));
}

function appendLog(/** @type {any} */ e) {
  const box = document.getElementById("log");
  if (!box) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
  appendLogTo(box, e);
  if (atBottom) box.scrollTop = box.scrollHeight;
}

// ---------------------------------------------------------------- dialogs

const taskDialog = /** @type {HTMLDialogElement} */ ($("#task-dialog"));
const taskForm = /** @type {HTMLFormElement} */ ($("#task-form"));
const agentDialog = /** @type {HTMLDialogElement} */ ($("#agent-dialog"));
const agentForm = /** @type {HTMLFormElement} */ ($("#agent-form"));
const settingsDialog = /** @type {HTMLDialogElement} */ ($("#settings-dialog"));
const settingsForm = /** @type {HTMLFormElement} */ ($("#settings-form"));

for (const d of [taskDialog, agentDialog, settingsDialog]) {
  d.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => d.close()));
}

function openNewTask(/** @type {string|Event} */ title = "") {
  taskForm.reset();
  if (typeof title === "string") /** @type {HTMLInputElement} */ (taskForm.elements.namedItem("title")).value = title;
  taskDialog.showModal();
  /** @type {HTMLInputElement} */ (taskForm.elements.namedItem("title")).focus();
}

taskForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(taskForm);
  const created = await act({
    type: "createTask",
    title: String(f.get("title") ?? ""),
    description: String(f.get("description") ?? ""),
    workspace: String(f.get("workspace") ?? "") || undefined,
  });
  if (created) {
    taskDialog.close();
    toast(state.agents.some((a) => !a.busy && !a.paused) ? "Task created. An agent is picking it up." : "Task created. It waits in To do for a free agent.");
  }
});

function readFile(/** @type {File} */ f) {
  if (f.size > 200_000) return Promise.reject(new Error(`${f.name} is too large (200 KB max)`));
  return f.text();
}

function renderSkills() {
  const agent = agentById(editingAgentId ?? undefined);
  $("#skills-section").hidden = !agent;
  $("#skills-later").hidden = Boolean(agent);
  const list = $("#skills-list");
  if (!agent) return list.replaceChildren();
  list.replaceChildren(
    ...(agent.skills.length
      ? agent.skills.map((/** @type {any} */ sk) =>
          h(
            "li",
            { class: "skill" },
            h("div", { style: "min-width:0" }, h("b", {}, sk.name), h("div", { class: "hint", title: sk.description }, sk.description)),
            h("button", { type: "button", class: "icon-btn", title: `Remove ${sk.name}`, "aria-label": `Remove ${sk.name}`, onclick: () => act({ type: "removeSkill", agentId: agent.id, name: sk.name }) }, svg("trash", "ico sm")),
          ),
        )
      : [h("li", { class: "hint" }, "No skills yet.")]),
  );
}

function openAgentDialog(/** @type {any} */ agent) {
  editingAgentId = agent?.id ?? null;
  agentForm.reset();
  $("#agent-dialog-title").textContent = agent ? `Edit ${agent.name}` : "Add agent";
  const els = agentForm.elements;
  /** @type {HTMLInputElement} */ (els.namedItem("name")).value = agent?.name ?? "";
  const model = /** @type {HTMLSelectElement} */ (els.namedItem("model"));
  const known = [...model.options].some((o) => o.value === (agent?.model ?? ""));
  model.value = known ? agent?.model ?? "" : "__other";
  /** @type {HTMLInputElement} */ (els.namedItem("modelOther")).value = known ? "" : agent.model;
  $("#model-other-wrap").hidden = model.value !== "__other";
  const blocked = agent?.blocked ?? [];
  for (const c of ["edit", "run", "web"]) /** @type {HTMLInputElement} */ (els.namedItem(`cap-${c}`)).checked = !blocked.includes(c);
  /** @type {HTMLSelectElement} */ (els.namedItem("agentPermission")).value = agent?.permissionMode ?? "";
  const now = $("#agent-now");
  const task = agent?.busy ? taskById(agent.taskId) : null;
  now.hidden = !task;
  if (task)
    now.replaceChildren(
      h("span", { class: "live-dot" }, agent.doing === "review" ? "Reviewing" : "Building"),
      " ",
      h("b", {}, task.title),
      h("button", { type: "button", class: "btn quiet", onclick: () => (agentDialog.close(), openDrawer(task.id)) }, "Watch it work", svg("arrow", "ico sm")),
    );
  /** @type {HTMLTextAreaElement} */ (els.namedItem("role")).value = agent?.role ?? "";
  const duties = agent?.duties ?? ["build"];
  const job = duties.includes("build") && duties.includes("review") ? "both" : duties.includes("review") ? "review" : "build";
  /** @type {HTMLInputElement} */ (agentForm.querySelector(`input[name=job][value=${job}]`)).checked = true;
  showJobHint();
  const actions = agentForm.querySelector(".dialog-foot");
  actions?.querySelector(".danger")?.remove();
  if (agent) {
    actions?.prepend(
      h(
        "button",
        {
          type: "button",
          class: "btn danger",
          style: "margin-right:auto",
          onclick: async () => {
            if (state.agents.length <= 1) return toast("Keep at least one agent.", true);
            if (!confirm(`Remove ${agent.name}?${agent.busy ? " Its current task goes back to To do." : ""}`)) return;
            await act({ type: "removeAgent", agentId: agent.id });
            agentDialog.close();
          },
        },
        svg("trash"),
        "Remove agent",
      ),
    );
  }
  renderSkills();
  renderInvite(true);
  if (!agentDialog.open) agentDialog.showModal();
}

const JOB_HINTS = /** @type {Record<string, string>} */ ({
  build: "Picks up To do cards and builds them.",
  review: "Checks finished work in Review: approves it or sends it back with notes.",
  both: "Builds To do cards, and reviews other agents' work when there is some.",
});
function showJobHint() {
  const job = /** @type {HTMLInputElement|null} */ (agentForm.querySelector("input[name=job]:checked"))?.value ?? "build";
  $("#job-hint").textContent = JOB_HINTS[job] ?? "";
}
agentForm.querySelectorAll("input[name=job]").forEach((r) => r.addEventListener("change", showJobHint));

agentForm.elements.namedItem("model")?.addEventListener("change", (e) => {
  const other = /** @type {HTMLSelectElement} */ (e.target).value === "__other";
  $("#model-other-wrap").hidden = !other;
  if (other) /** @type {HTMLInputElement} */ (agentForm.elements.namedItem("modelOther")).focus();
});

function renderInvite(/** @type {boolean} */ reset = false) {
  const agent = agentById(editingAgentId ?? undefined);
  $("#invite-section").hidden = !agent;
  if (!agent) return;
  if (reset) $("#invite-box").hidden = true;
  $("#invite-state").textContent = agent.terminal ? "· connected now" : "";
  $("#invite-state").className = agent.terminal ? "hint ok" : "hint";
}

$("#invite-make").addEventListener("click", async () => {
  if (!editingAgentId) return;
  const r = /** @type {any} */ (await act({ type: "agentInvite", agentId: editingAgentId }));
  if (!r) return;
  $("#invite-command").textContent = r.command;
  $("#invite-box").hidden = false;
});
$("#invite-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("#invite-command").textContent ?? "");
    toast("Copied. Paste it into a terminal and press Enter.");
  } catch {
    toast("Select the command and copy it.", true);
  }
});

$("#persona-upload").addEventListener("click", () => $("#persona-file").click());
$("#persona-file").addEventListener("change", async (e) => {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const f = input.files?.[0];
  input.value = "";
  if (!f) return;
  try {
    /** @type {HTMLTextAreaElement} */ (agentForm.elements.namedItem("role")).value = (await readFile(f)).trim();
    toast(`Loaded ${f.name}. Press Save to keep it.`);
  } catch (err) {
    toast(/** @type {Error} */ (err).message, true);
  }
});
$("#skill-upload").addEventListener("click", () => $("#skill-file").click());
$("#skill-file").addEventListener("change", async (e) => {
  const input = /** @type {HTMLInputElement} */ (e.target);
  const files = [...(input.files ?? [])];
  input.value = "";
  if (!editingAgentId) return;
  for (const f of files) {
    try {
      const info = await send({ type: "addSkill", agentId: editingAgentId, fileName: f.name, content: await readFile(f) });
      toast(`Added skill ${/** @type {any} */ (info).name}`);
    } catch (err) {
      toast(`${f.name}: ${/** @type {Error} */ (err).message}`, true);
    }
  }
});

agentForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(agentForm);
  const job = String(f.get("job") ?? "build");
  const duties = job === "both" ? ["build", "review"] : [job];
  const picked = String(f.get("model") ?? "");
  const model = picked === "__other" ? String(f.get("modelOther") ?? "").trim() : picked;
  if (picked === "__other" && !model) return toast("Type a model id, or pick one from the list.", true);
  const blocked = ["edit", "run", "web"].filter((c) => !f.get(`cap-${c}`));
  const body = { name: String(f.get("name") ?? ""), model, role: String(f.get("role") ?? ""), duties, blocked, permissionMode: String(f.get("agentPermission") ?? "") };
  if (editingAgentId) {
    if (await act({ type: "updateAgent", agentId: editingAgentId, ...body })) {
      agentDialog.close();
      toast("Agent saved.");
    }
    return;
  }
  const created = await act({ type: "addAgent", ...body });
  if (created) {
    // Stay open so skills can be added right away.
    state.agents.push({ ...created, busy: false, skills: [] });
    openAgentDialog(agentById(/** @type {any} */ (created).id));
    toast(`${body.name} added. Upload skills or close.`);
  }
});

const THEMES = [
  { id: "system", title: "System", icon: "monitor" },
  { id: "light", title: "Light", icon: "sun" },
  { id: "dark", title: "Dark", icon: "moon" },
];
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const pick = localStorage.getItem("sf-theme") ?? "system";
  const dark = pick === "dark" || (pick === "system" && darkQuery.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}
darkQuery.addEventListener("change", applyTheme);
function renderThemes() {
  const pick = localStorage.getItem("sf-theme") ?? "system";
  $("#themes").replaceChildren(
    ...THEMES.map((t) =>
      h(
        "button",
        {
          type: "button",
          class: "theme-opt",
          "aria-pressed": String(pick === t.id),
          onclick: () => {
            localStorage.setItem("sf-theme", t.id);
            applyTheme();
            renderThemes();
          },
        },
        svg(t.icon, "ico sm"),
        t.title,
      ),
    ),
  );
}

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(settingsForm);
  const ok = await act({
    type: "updateSettings",
    workspaceRoot: String(f.get("workspaceRoot") ?? ""),
    permissionMode: String(f.get("permissionMode") ?? ""),
    autoApprove: f.get("autoApprove") === "on",
    autoMerge: f.get("autoMerge") === "on",
    repoPath: String(f.get("repoPath") ?? ""),
    baseBranch: String(f.get("baseBranch") ?? ""),
    setupCommand: String(f.get("setupCommand") ?? ""),
    checkCommand: String(f.get("checkCommand") ?? ""),
    issueLabel: String(f.get("issueLabel") ?? ""),
  });
  if (ok) {
    settingsDialog.close();
    toast("Settings saved.");
  }
});

$("#new-task").addEventListener("click", () => openNewTask());
const helpDialog = /** @type {HTMLDialogElement} */ ($("#help-dialog"));
// Small screens: the agents list slides over the board.
$("#side-toggle").addEventListener("click", (e) => {
  e.stopPropagation();
  const open = $("#app").classList.toggle("side-open");
  $("#side-toggle").setAttribute("aria-expanded", String(open));
});
document.addEventListener("click", (e) => {
  if ($("#app").classList.contains("side-open") && !$(".sidebar").contains(/** @type {Node} */ (e.target))) {
    $("#app").classList.remove("side-open");
    $("#side-toggle").setAttribute("aria-expanded", "false");
  }
});
$("#open-help").addEventListener("click", () => helpDialog.showModal());
$("#drawer").addEventListener("click", closeDrawer);
$("#add-agent").addEventListener("click", () => openAgentDialog(null));
$("#open-settings").addEventListener("click", () => {
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("workspaceRoot")).value = state.settings.workspaceRoot ?? "";
  /** @type {HTMLSelectElement} */ (settingsForm.elements.namedItem("permissionMode")).value = state.settings.permissionMode ?? "auto";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("autoApprove")).checked = Boolean(state.settings.autoApprove);
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("autoMerge")).checked = Boolean(state.settings.autoMerge);
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("repoPath")).value = state.settings.repoPath ?? "";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("baseBranch")).value = state.settings.baseBranch ?? "";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("setupCommand")).value = state.settings.setupCommand ?? "";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("checkCommand")).value = state.settings.checkCommand ?? "";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("issueLabel")).value = state.settings.issueLabel ?? "";
  renderThemes();
  settingsDialog.showModal();
});
$("#search").addEventListener("input", (e) => {
  filter = /** @type {HTMLInputElement} */ (e.target).value.trim().toLowerCase();
  renderBoard();
});

document.addEventListener("keydown", (e) => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(/** @type {HTMLElement} */ (e.target).tagName);
  if (e.key === "Escape" && selectedId && !document.querySelector("dialog[open]")) closeDrawer();
  if (typing || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
  if (e.key === "n" || e.key === "N") {
    e.preventDefault();
    openNewTask();
  }
  if (e.key === "/") {
    e.preventDefault();
    $("#search").focus();
  }
  if (e.key === "?") {
    e.preventDefault();
    helpDialog.showModal();
  }
  const v = VIEWS.find((x) => x.key === e.key);
  if (v) setView(v.id);
});

// Refresh the "5m ago" labels.
setInterval(() => {
  if (!document.querySelector(".card.dragging")) renderBoard();
}, 60_000);

connect();
