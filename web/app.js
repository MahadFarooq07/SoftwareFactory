// @ts-check
// The board. Plain ES modules, no build step: served as-is by the local server.

const COLUMNS = [
  { id: "todo", title: "To do", empty: "Nothing waiting. Press N to add a task." },
  { id: "in_progress", title: "In progress", empty: "Agents pick up To do cards here." },
  { id: "review", title: "Review", empty: "Finished work waits here for you." },
  { id: "done", title: "Done", empty: "Approved work ends up here." },
];
const AVATAR_COLORS = ["#6d5efc", "#e0598b", "#2fb3a1", "#f08c3a", "#4a90e2", "#9b59b6", "#d4a72c", "#3fae5f"];

/** @type {{ tasks: any[], agents: any[], settings: any, claude: any, version: string }} */
const state = { tasks: [], agents: [], settings: {}, claude: null, version: "" };
/** @type {Map<string, any[]>} full logs of tasks we have opened */
const logs = new Map();
let selectedId = /** @type {string|null} */ (null);
let filter = "";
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
  const el = h("div", { class: `toast${err ? " err" : ""}` }, text);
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

function renderSummary() {
  const counts = Object.fromEntries(COLUMNS.map((c) => [c.id, 0]));
  for (const t of state.tasks) counts[t.status]++;
  const busy = state.agents.filter((a) => a.busy).length;
  const cost = state.tasks.flatMap((t) => t.runs).reduce((s, r) => s + (r.costUsd ?? 0), 0);
  const parts = [
    `${busy} of ${state.agents.length} agent${state.agents.length === 1 ? "" : "s"} working`,
    `${counts.todo} waiting`,
    `${counts.review} to review`,
  ];
  if (cost > 0) parts.push(`$${cost.toFixed(2)} of Claude usage`);
  $("#summary").textContent = parts.join(" · ");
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
      const n = new Notification(t.title, { body: labelsFor(t)[0]?.[1] ?? "Waiting for you", tag: t.id, icon: "favicon.svg" });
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
      const cards = h("div", { class: "cards" }, tasks.length ? tasks.map(card) : h("div", { class: "empty" }, filter ? "No matches." : col.empty));
      const column = h(
        "div",
        { class: `column col-${col.id}`, dataset: { status: col.id } },
        h(
          "div",
          { class: "column-head" },
          h("span", { class: "swatch" }),
          col.title,
          h("span", { class: "count" }, String(tasks.length)),
          col.id === "todo" ? h("button", { class: "icon-btn column-add", title: "New task with details", "aria-label": "New task with details", onclick: () => openNewTask() }, "+") : null,
        ),
        cards,
        col.id === "todo" ? composer() : null,
      );
      wireDrop(column, col.id);
      return column;
    }),
  );
}

const ICONS = {
  desc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  log: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 3"/></svg>',
  runs: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><path d="M21 3v5h-5"/></svg>',
};
function icon(/** @type {keyof typeof ICONS} */ name, /** @type {string|number} */ text, /** @type {string} */ title) {
  const el = h("span", { class: "badge-i", title });
  el.innerHTML = ICONS[name];
  el.append(String(text));
  return el;
}

/** The labels a card shows: where it stands, plus the agent's model. */
/** Cards this one waits for that are not Done yet. */
const blockersOf = (/** @type {any} */ t) => (t.dependsOn ?? []).map(taskById).filter((/** @type {any} */ d) => d && d.status !== "done");
const childrenOf = (/** @type {any} */ t) => state.tasks.filter((c) => c.parentId === t.id);
const lastBuild = (/** @type {any} */ t) => t.runs.filter((/** @type {any} */ r) => r.kind !== "review").at(-1);

/** The labels a card shows: where it stands in the team's flow. */
function labelsFor(/** @type {any} */ t) {
  const run = t.runs.at(-1);
  const build = lastBuild(t);
  const reviewer = agentById(t.review?.agentId)?.name ?? "reviewer";
  const out = [];
  const blockers = blockersOf(t);
  const kids = childrenOf(t);
  if (t.status === "in_progress") out.push(["blue", kids.length && !blockers.length ? "Integrating" : "Building"]);
  if (t.status === "todo" && blockers.length) out.push(["purple", kids.length && blockers.every((/** @type {any} */ b) => b.parentId === t.id) ? `Waiting on ${blockers.length} subtask${blockers.length === 1 ? "" : "s"}` : `Waiting on ${blockers.length} card${blockers.length === 1 ? "" : "s"}`]);
  if (t.status === "todo" && t.feedback) out.push(["orange", t.review?.verdict === "changes" ? `Changes from ${reviewer}` : "Changes requested"]);
  if (t.status === "review") {
    if (t.agentId) out.push(["sky", `${agentById(t.agentId)?.name ?? "Agent"} reviewing`]);
    else if (t.needsReview) out.push(["sky", "Waiting for reviewer"]);
    else if (t.review?.verdict === "approved" && run?.kind === "review") out.push(["green", `Approved by ${reviewer}`]);
    else if (build?.outcome === "error") out.push(["red", "Failed"]);
    else if (build?.outcome === "cancelled" || run?.outcome === "cancelled") out.push(["gray", "Stopped"]);
    else out.push(["yellow", "Needs your review"]);
  }
  if (t.status === "done") out.push(["green", "Done"]);
  if (t.parentId) out.push(["gray", "Subtask"]);
  if (t.prUrl) out.push(prLabel(t));
  return out;
}

/** The card's pull request chip: its number and how its checks stand. */
function prLabel(/** @type {any} */ t) {
  const pr = t.pr;
  const name = pr?.number ? `PR #${pr.number}` : "PR";
  if (!pr) return ["purple", name];
  if (pr.state === "merged") return ["purple", `${name} merged`];
  if (pr.state === "closed") return ["gray", `${name} closed`];
  if (pr.checks === "failing") return ["red", `${name} checks failing`];
  if (pr.checks === "pending") return ["yellow", `${name} checks running`];
  if (pr.checks === "passing") return ["green", `${name} checks pass`];
  return ["purple", name];
}

function card(/** @type {any} */ t) {
  const agent = agentById(t.agentId) ?? agentById(t.runs.at(-1)?.agentId);
  const run = t.runs.at(-1);
  const labels = labelsFor(t);
  const live =
    t.status === "in_progress" && liveText(t.lastLog)
      ? h("div", { class: "card-live", "data-live": t.id }, liveText(t.lastLog))
      : h("div", { class: "card-live", "data-live": t.id, hidden: true });
  const el = h(
    "article",
    {
      class: `card${t.id === selectedId ? " selected" : ""}`,
      draggable: "true",
      tabindex: "0",
      dataset: { id: t.id },
      onclick: () => openDrawer(t.id),
      onkeydown: (/** @type {KeyboardEvent} */ e) => e.key === "Enter" && openDrawer(t.id),
      ondragstart: (/** @type {DragEvent} */ e) => {
        e.dataTransfer?.setData("text/plain", t.id);
        el.classList.add("dragging");
      },
      ondragend: () => el.classList.remove("dragging"),
    },
    labels.length ? h("div", { class: "labels" }, labels.map(([c, text]) => h("span", { class: `label ${c}` }, text))) : null,
    h("div", { class: "card-title" }, t.title),
    live,
    h(
      "div",
      { class: "card-foot" },
      t.status === "in_progress" ? h("span", { class: "spinner", title: "Working" }) : null,
      t.description ? icon("desc", "", "Has details") : null,
      t.logCount ? icon("log", t.logCount, "Log lines") : null,
      t.runs.length > 1 ? icon("runs", t.runs.length, "Runs") : null,
      run?.costUsd ? h("span", { title: "Claude usage" }, `$${run.costUsd.toFixed(2)}`) : null,
      h("span", { class: "spacer" }),
      agent
        ? h("span", { class: "members" }, h("span", { class: "mini-avatar", style: `background:${colorFor(agent.id)}`, title: agent.name }, initials(agent.name)))
        : null,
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
    const ta = /** @type {HTMLTextAreaElement} */ (h("textarea", { placeholder: "Enter a title for this card…", maxlength: "300" }));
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
          h("button", { class: "primary", onclick: submit }, "Add card"),
          h("button", { class: "icon-btn x", title: "Cancel", "aria-label": "Cancel", onclick: hide }, "×"),
          h("span", { class: "spacer", style: "flex:1" }),
          h("button", { class: "ghost", title: "Add with details", onclick: () => (hide(), openNewTask(ta.value)) }, "Details…"),
        ),
      ),
    );
    ta.focus();
  };
  const hide = () => {
    composing = false;
    wrap.replaceChildren(h("button", { class: "add-card-btn", onclick: show }, "+ Add a card"));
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
      const duty = a.duties?.includes("review") ? (a.duties.includes("build") ? "Builds and reviews" : "Reviewer") : "Builder";
      const status = a.paused ? "Paused" : a.busy ? `${a.doing === "review" ? "Reviewing" : "Building"} ${task?.title ?? "a card"}` : `Idle · ${duty}`;
      return h(
        "li",
        {
          class: `agent${a.busy ? " busy" : ""}${a.paused ? " paused" : ""}`,
          title: a.role || undefined,
          onclick: () => openAgentDialog(a),
        },
        h("div", { class: "avatar", style: `background:${colorFor(a.id)}` }, initials(a.name)),
        h(
          "div",
          { style: "min-width:0" },
          h("div", { class: "agent-name" }, a.name, a.model ? h("span", { class: "chip" }, a.model) : null, a.terminal ? h("span", { class: "chip term-chip", title: "Running in its own terminal" }, "terminal") : null, a.skills?.length ? h("span", { class: "chip", title: a.skills.map((/** @type {any} */ k) => k.name).join(", ") }, `${a.skills.length} skill${a.skills.length === 1 ? "" : "s"}`) : null),
          h("div", { class: "agent-state" }, status),
        ),
        h(
          "div",
          { class: "agent-menu" },
          h(
            "button",
            {
              class: "mini",
              title: a.paused ? "Resume" : "Pause",
              "aria-label": a.paused ? "Resume" : "Pause",
              onclick: (/** @type {Event} */ e) => {
                e.stopPropagation();
                act({ type: "updateAgent", agentId: a.id, paused: !a.paused });
              },
            },
            a.paused ? "▶" : "❚❚",
          ),
          h(
            "button",
            {
              class: "mini",
              title: "Edit",
              "aria-label": "Edit",
              onclick: (/** @type {Event} */ e) => {
                e.stopPropagation();
                openAgentDialog(a);
              },
            },
            "✎",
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
    el.textContent = `Claude Code ${c.version ?? ""} · runs on your Claude login · v${state.version}`;
  } else {
    el.textContent = "Claude Code not found. Install it (npm install -g @anthropic-ai/claude-code) and run claude once to sign in.";
    el.classList.add("warn");
  }
}

// ---------------------------------------------------------------- drawer

function openDrawer(/** @type {string} */ id) {
  selectedId = id;
  if (!logs.has(id)) act({ type: "getLog", taskId: id });
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  renderDrawer();
  renderBoard();
}

function closeDrawer() {
  selectedId = null;
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  renderBoard();
}

const COVER = { todo: "#8590a2", in_progress: "#579dff", review: "#f5cd47", done: "#4bce97" };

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
  const agent = agentById(t.agentId);
  const lastAgent = agentById(t.runs.at(-1)?.agentId);
  const run = t.runs.at(-1);
  const col = COLUMNS.find((c) => c.id === t.status);

  const title = h("input", { class: "title-input", value: t.title, maxlength: "300", "aria-label": "Title" });
  title.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, title: /** @type {HTMLInputElement} */ (title).value }));
  const desc = h("textarea", { class: "desc-input", rows: "4", placeholder: "Add a more detailed description for the agent…", "aria-label": "Description" }, t.description);
  desc.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, description: /** @type {HTMLTextAreaElement} */ (desc).value }));

  const side = [];
  if (t.status === "in_progress") side.push(h("button", { class: "ghost", onclick: () => act({ type: "cancel", taskId: t.id }) }, "■  Stop agent"));
  if (t.status === "review") {
    side.push(h("button", { class: "success", onclick: () => act({ type: "approve", taskId: t.id }) }, "✓  Approve"));
    if (!t.needsReview && !t.agentId && state.agents.some((a) => a.duties?.includes("review") && !a.paused)) {
      side.push(h("button", { class: "ghost", onclick: () => act({ type: "requestReview", taskId: t.id }) }, "👀  Ask a reviewer"));
    }
    side.push(h("button", { class: "ghost", onclick: () => act({ type: "moveTask", taskId: t.id, status: "todo" }) }, "↻  Run again"));
  }
  if (t.status === "done") side.push(h("button", { class: "ghost", onclick: () => act({ type: "moveTask", taskId: t.id, status: "review" }) }, "↩  Reopen"));
  if (t.status === "todo" && t.runs.length === 0) side.push(h("p", { class: "hint" }, "Waiting for a free agent."));
  if (side.length) side.unshift(h("div", { class: "mini-label" }, "Actions"));
  side.push(h("div", { class: "mini-label" }, "Move"));
  for (const c of COLUMNS) {
    if (c.id === t.status || c.id === "in_progress") continue;
    side.push(h("button", { class: "ghost", onclick: () => (c.id === "done" && t.status === "review" ? act({ type: "approve", taskId: t.id }) : act({ type: "moveTask", taskId: t.id, status: c.id })) }, `→  ${c.title}`));
  }
  side.push(
    h(
      "button",
      {
        class: "danger",
        style: "margin-top:12px",
        onclick: async () => {
          if (!confirm(`Delete "${t.title}"? Its folder stays on disk.`)) return;
          const ok = await act({ type: "deleteTask", taskId: t.id });
          if (ok !== undefined) closeDrawer();
        },
      },
      "🗑  Delete",
    ),
  );

  let sendBack = null;
  if (t.status === "review" && t.sessionId) {
    const notes = /** @type {HTMLTextAreaElement} */ (h("textarea", { rows: "3", placeholder: "What should change? The agent continues where it left off." }));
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
            class: "primary",
            onclick: async () => {
              if (!notes.value.trim()) return toast("Write what should change first.", true);
              await act({ type: "sendBack", taskId: t.id, notes: notes.value });
            },
          },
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
    h("li", { class: "linked", onclick: () => openDrawer(c.id) }, h("span", { class: `dot-s col-${c.status}` }), h("span", {}, c.title), h("span", { class: "hint" }, COLUMNS.find((x) => x.id === c.status)?.title ?? ""));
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
    t.prUrl
      ? h(
          "section",
          { class: "section" },
          h("h3", {}, "Pull request", t.pr ? h("span", { class: `label ${prLabel(t)[0]} right` }, prLabel(t)[1]) : null),
          h("a", { href: t.prUrl, target: "_blank", rel: "noopener noreferrer", class: "pr-link" }, t.prUrl),
          t.pr?.failing?.length ? h("p", { class: "hint" }, `Failing: ${t.pr.failing.join(", ")}`) : null,
          t.pr?.mergeError ? h("p", { class: "hint" }, `Couldn't merge: ${t.pr.mergeError}`) : null,
        )
      : null,
    t.review
      ? h(
          "section",
          { class: "section" },
          h("h3", {}, t.review.verdict === "approved" ? `${reviewerName} approved` : `${reviewerName} requested changes`, h("span", { class: "right" }, ago(t.review.at))),
          h("div", { class: `summary${t.review.verdict === "changes" ? " err" : ""}` }, t.review.notes),
        )
      : null,
  ].filter(Boolean);

  const logBox = h("div", { class: "log", id: "log" });
  const labels = labelsFor(t);
  const who = agent ?? lastAgent;

  drawer.replaceChildren(
    h(
      "div",
      { class: "card-back", role: "dialog", "aria-modal": "true", "aria-label": t.title, onclick: (/** @type {Event} */ e) => e.stopPropagation() },
      h("div", { class: "back-cover", style: `background:${COVER[/** @type {keyof typeof COVER} */ (t.status)]}` }),
      h("button", { class: "icon-btn close", title: "Close", "aria-label": "Close", onclick: closeDrawer }, "×"),
      h("div", { class: "back-head" }, title, h("div", { class: "in-list" }, "in list ", h("b", {}, col?.title ?? t.status))),
      h(
        "div",
        { class: "back-body" },
        h(
          "div",
          { class: "back-main" },
          h(
            "div",
            { class: "row", style: "gap:24px;align-items:flex-start" },
            who
              ? h("div", {}, h("div", { class: "mini-label" }, agent ? "Working on it" : "Last agent"), h("div", { class: "row" }, h("span", { class: "mini-avatar", style: `background:${colorFor(who.id)}` }, initials(who.name)), who.name))
              : null,
            labels.length ? h("div", {}, h("div", { class: "mini-label" }, "Labels"), h("div", { class: "labels" }, labels.map(([c, text]) => h("span", { class: `label ${c}` }, text)))) : null,
          ),
          h("section", { class: "section" }, h("h3", {}, "Description"), desc),
          h(
            "section",
            { class: "section" },
            h("h3", {}, "Terminal", agent ? h("span", { class: "live-dot" }, "Live") : null, h("span", { class: "right" }, `${t.logCount} lines`)),
            terminal(t, agent, logBox),
          ),
          summary ?? "",
          ...teamwork,
          sendBack ?? "",
          h(
            "section",
            { class: "section" },
            h("h3", {}, "Details"),
            h(
              "dl",
              { class: "meta" },
              h("dt", {}, "Folder"),
              h("dd", {}, h("code", {}, t.workspace)),
              ...(t.branch ? [h("dt", {}, "Branch"), h("dd", {}, h("code", {}, t.branch), t.base ? ` from ${t.base}` : "")] : []),
              h("dt", {}, "Runs"),
              h("dd", {}, t.runs.length ? `${t.runs.length} · last ${run?.outcome ?? "running"}${run?.costUsd ? ` · $${run.costUsd.toFixed(2)}` : ""}` : "Not started"),
              h("dt", {}, "Created"),
              h("dd", {}, new Date(t.createdAt).toLocaleString()),
            ),
          ),
        ),
        h("div", { class: "back-side" }, side),
      ),
    ),
  );
  for (const e of logs.get(t.id) ?? []) appendLogTo(logBox, e);
  logBox.scrollTop = logBox.scrollHeight;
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
    h("div", { class: "term-bar" }, h("i"), h("i"), h("i"), h("span", {}, `${who}@softwarefactory — ${t.id}`)),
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

const LOG_ICON = /** @type {Record<string, string>} */ ({ thinking: "💭", tool: "⚙", output: "↳", text: "", result: "✓", error: "!", user: "✎", comment: "💬", info: "·" });

/** One line of a card's activity. Thinking and tool output fold away so the story stays readable. */
function logLine(/** @type {any} */ e) {
  const time = h("time", { datetime: e.at }, clock(e.at));
  const icon = h("span", { class: "ico", "aria-hidden": "true" }, LOG_ICON[e.kind] ?? "");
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
            h("button", { type: "button", class: "mini", style: "color:var(--red)", title: `Remove ${sk.name}`, onclick: () => act({ type: "removeSkill", agentId: agent.id, name: sk.name }) }, "Remove"),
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
      h("button", { type: "button", class: "mini", onclick: () => (agentDialog.close(), openDrawer(task.id)) }, "Watch it work"),
    );
  /** @type {HTMLTextAreaElement} */ (els.namedItem("role")).value = agent?.role ?? "";
  const duties = agent?.duties ?? ["build"];
  /** @type {HTMLInputElement} */ (els.namedItem("duty-build")).checked = duties.includes("build");
  /** @type {HTMLInputElement} */ (els.namedItem("duty-review")).checked = duties.includes("review");
  const actions = agentForm.querySelector(".dialog-actions");
  actions?.querySelector(".danger")?.remove();
  if (agent) {
    actions?.prepend(
      h(
        "button",
        {
          type: "button",
          class: "danger",
          style: "margin-right:auto",
          onclick: async () => {
            if (state.agents.length <= 1) return toast("Keep at least one agent.", true);
            if (!confirm(`Remove ${agent.name}?${agent.busy ? " Its current task goes back to To do." : ""}`)) return;
            await act({ type: "removeAgent", agentId: agent.id });
            agentDialog.close();
          },
        },
        "Remove agent",
      ),
    );
  }
  renderSkills();
  renderInvite(true);
  if (!agentDialog.open) agentDialog.showModal();
}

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
  const duties = [f.get("duty-build") ? "build" : null, f.get("duty-review") ? "review" : null].filter(Boolean);
  if (!duties.length) return toast("Pick at least one thing this agent does.", true);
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

const BACKDROPS = [
  "linear-gradient(135deg, #0c66e4 0%, #6e5dc6 55%, #c25ea3 100%)",
  "linear-gradient(135deg, #0079bf 0%, #5067c5 100%)",
  "linear-gradient(135deg, #1f845a 0%, #2898bd 100%)",
  "linear-gradient(135deg, #d29034 0%, #c9372c 100%)",
  "linear-gradient(135deg, #22272b 0%, #44546f 100%)",
  "#838c91",
];
function applyBackdrop(/** @type {string} */ bg) {
  document.documentElement.style.setProperty("--backdrop", bg);
  localStorage.setItem("sf-backdrop", bg);
}
const savedBackdrop = localStorage.getItem("sf-backdrop");
if (savedBackdrop && BACKDROPS.includes(savedBackdrop)) applyBackdrop(savedBackdrop);
function renderBackdrops() {
  const current = getComputedStyle(document.documentElement).getPropertyValue("--backdrop").trim();
  $("#backdrops").replaceChildren(
    ...BACKDROPS.map((bg) =>
      h("button", { type: "button", class: `backdrop-swatch${bg === current ? " on" : ""}`, style: `background:${bg}`, "aria-label": "Use this background", onclick: () => (applyBackdrop(bg), renderBackdrops()) }),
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
  });
  if (ok) {
    settingsDialog.close();
    toast("Settings saved.");
  }
});

$("#new-task").addEventListener("click", () => openNewTask());
$("#drawer").addEventListener("click", closeDrawer);
$("#add-agent").addEventListener("click", () => openAgentDialog(null));
$("#open-settings").addEventListener("click", () => {
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("workspaceRoot")).value = state.settings.workspaceRoot ?? "";
  /** @type {HTMLSelectElement} */ (settingsForm.elements.namedItem("permissionMode")).value = state.settings.permissionMode ?? "auto";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("autoApprove")).checked = Boolean(state.settings.autoApprove);
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("autoMerge")).checked = Boolean(state.settings.autoMerge);
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("repoPath")).value = state.settings.repoPath ?? "";
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("baseBranch")).value = state.settings.baseBranch ?? "";
  renderBackdrops();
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
});

// Refresh the "5m ago" labels.
setInterval(() => {
  if (!document.querySelector(".card.dragging")) renderBoard();
}, 60_000);

connect();
