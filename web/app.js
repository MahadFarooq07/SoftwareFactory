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
/** @type {Array<{taskId: string, entry: any}>} */
const activity = [];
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
      activity.unshift({ taskId: m.taskId, entry: m.entry });
      activity.length = Math.min(activity.length, 60);
      renderActivity();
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
  renderBoard();
  renderAgents();
  renderSummary();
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
          col.id === "todo" ? h("button", { class: "icon-btn column-add", title: "New task", "aria-label": "New task", onclick: openNewTask }, "+") : null,
        ),
        cards,
      );
      wireDrop(column, col.id);
      return column;
    }),
  );
}

function card(/** @type {any} */ t) {
  const agent = agentById(t.agentId);
  const run = t.runs.at(-1);
  let badge = null;
  if (t.status === "review" && run?.outcome === "success") badge = h("span", { class: "badge ok" }, "Ready");
  if (t.status === "review" && run?.outcome === "error") badge = h("span", { class: "badge err" }, "Failed");
  if (t.status === "review" && run?.outcome === "cancelled") badge = h("span", { class: "badge cancel" }, "Stopped");
  if (t.status === "todo" && t.feedback) badge = h("span", { class: "badge notes" }, "Has notes");
  const live =
    t.status === "in_progress" && t.lastLog && t.lastLog.kind !== "info"
      ? h("div", { class: "card-live", "data-live": t.id }, t.lastLog.text.split("\n")[0])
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
    h("div", { class: "card-title" }, t.title),
    t.description ? h("div", { class: "card-desc" }, t.description) : null,
    live,
    h(
      "div",
      { class: "card-foot" },
      agent && t.status === "in_progress"
        ? [h("span", { class: "spinner" }), h("span", { class: "mini-avatar", style: `background:${colorFor(agent.id)}` }, initials(agent.name)), agent.name]
        : null,
      badge,
      h("span", { class: "spacer" }),
      run?.costUsd ? `$${run.costUsd.toFixed(2)}` : null,
      h("span", { title: new Date(t.updatedAt).toLocaleString() }, ago(t.updatedAt)),
    ),
  );
  return el;
}

function updateCardLive(/** @type {string} */ taskId) {
  const t = taskById(taskId);
  const el = /** @type {HTMLElement|null} */ (document.querySelector(`[data-live="${taskId}"]`));
  if (!t || !el || t.status !== "in_progress" || !t.lastLog || t.lastLog.kind === "info") return;
  el.hidden = false;
  el.textContent = t.lastLog.text.split("\n")[0];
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
      const status = a.paused ? "Paused" : a.busy ? `Working on ${task?.title ?? "a task"}` : "Idle";
      return h(
        "li",
        {
          class: `agent${a.busy ? " busy" : ""}${a.paused ? " paused" : ""}`,
          title: a.role || undefined,
          onclick: () => (a.busy && a.taskId ? openDrawer(a.taskId) : openAgentDialog(a)),
        },
        h("div", { class: "avatar", style: `background:${colorFor(a.id)}` }, initials(a.name)),
        h(
          "div",
          { style: "min-width:0" },
          h("div", { class: "agent-name" }, a.name, a.model ? h("span", { class: "chip" }, a.model) : null),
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

function renderActivity() {
  const list = $("#activity");
  const items = activity.filter((a) => a.entry.kind !== "info").slice(0, 30);
  if (!items.length) {
    list.replaceChildren(h("li", { class: "hint" }, "Agent steps show up here as they happen."));
    return;
  }
  list.replaceChildren(
    ...items.map(({ taskId, entry }) => {
      const t = taskById(taskId);
      const agent = agentById(t?.agentId);
      return h(
        "li",
        { onclick: () => openDrawer(taskId), title: entry.text },
        h("b", {}, agent?.name ?? t?.title ?? "Task"),
        " ",
        h("span", { class: `k-${entry.kind}` }, entry.text.split("\n")[0].slice(0, 90)),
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
  const run = t.runs.at(-1);
  const col = COLUMNS.find((c) => c.id === t.status);

  const title = h("input", { class: "title-input", value: t.title, maxlength: "300", "aria-label": "Title" });
  title.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, title: /** @type {HTMLInputElement} */ (title).value }));
  const desc = h("textarea", { class: "desc-input", rows: "3", placeholder: "Add details for the agent…", "aria-label": "Details" }, t.description);
  desc.addEventListener("change", () => act({ type: "updateTask", taskId: t.id, description: /** @type {HTMLTextAreaElement} */ (desc).value }));

  const actions = [];
  if (t.status === "in_progress") actions.push(h("button", { class: "ghost", onclick: () => act({ type: "cancel", taskId: t.id }) }, "Stop"));
  if (t.status === "review") {
    actions.push(h("button", { class: "success", onclick: () => act({ type: "approve", taskId: t.id }) }, "Approve"));
    actions.push(h("button", { class: "ghost", onclick: () => act({ type: "moveTask", taskId: t.id, status: "todo" }) }, "Run again"));
  }
  if (t.status === "done") actions.push(h("button", { class: "ghost", onclick: () => act({ type: "moveTask", taskId: t.id, status: "review" }) }, "Reopen"));
  actions.push(
    h(
      "button",
      {
        class: "danger right",
        onclick: async () => {
          if (!confirm(`Delete "${t.title}"? Its folder stays on disk.`)) return;
          const ok = await act({ type: "deleteTask", taskId: t.id });
          if (ok !== undefined) closeDrawer();
        },
      },
      "Delete",
    ),
  );

  let sendBack = null;
  if (t.status === "review" && t.sessionId) {
    const notes = /** @type {HTMLTextAreaElement} */ (h("textarea", { rows: "3", placeholder: "What should change? The agent continues where it left off." }));
    sendBack = h(
      "div",
      { class: "sendback" },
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
          "Send back with notes",
        ),
      ),
    );
  }

  const summary =
    run?.summary && t.status !== "in_progress"
      ? h("div", { class: `summary${run.outcome === "error" ? " err" : ""}` }, run.summary)
      : null;

  const logBox = h("div", { class: "log", id: "log" });
  drawer.replaceChildren(
    h(
      "div",
      { class: "drawer-head" },
      h(
        "div",
        { class: "drawer-top" },
        h("span", {}, col?.title ?? t.status),
        agent ? h("span", {}, "· ", agent.name) : null,
        h("button", { class: "icon-btn close", title: "Close", "aria-label": "Close", onclick: closeDrawer }, "×"),
      ),
      title,
      desc,
      h(
        "dl",
        { class: "meta" },
        h("dt", {}, "Folder"),
        h("dd", {}, h("code", {}, t.workspace)),
        h("dt", {}, "Runs"),
        h(
          "dd",
          {},
          t.runs.length
            ? `${t.runs.length} · last ${run?.outcome ?? "running"}${run?.costUsd ? ` · $${run.costUsd.toFixed(2)}` : ""}`
            : "Not started",
        ),
        h("dt", {}, "Created"),
        h("dd", {}, new Date(t.createdAt).toLocaleString()),
      ),
    ),
    h("div", { class: "drawer-actions" }, actions),
    sendBack ?? "",
    summary ?? "",
    h("div", { class: "log-head" }, h("span", {}, "Activity"), h("span", {}, `${t.logCount} lines`)),
    logBox,
  );
  for (const e of logs.get(t.id) ?? []) logBox.append(logLine(e));
  logBox.scrollTop = logBox.scrollHeight;
}

function refreshLogOnly(/** @type {any} */ t) {
  const box = document.getElementById("log");
  if (!box) return;
  box.replaceChildren(...(logs.get(t.id) ?? []).map(logLine));
  box.scrollTop = box.scrollHeight;
}

function logLine(/** @type {any} */ e) {
  return h("div", { class: `log-line ${e.kind}` }, h("time", { datetime: e.at }, clock(e.at)), h("span", { class: "txt" }, e.text));
}

function appendLog(/** @type {any} */ e) {
  const box = document.getElementById("log");
  if (!box) return;
  const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.append(logLine(e));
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

function openNewTask() {
  taskForm.reset();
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

function openAgentDialog(/** @type {any} */ agent) {
  editingAgentId = agent?.id ?? null;
  agentForm.reset();
  $("#agent-dialog-title").textContent = agent ? `Edit ${agent.name}` : "Add agent";
  const els = agentForm.elements;
  /** @type {HTMLInputElement} */ (els.namedItem("name")).value = agent?.name ?? "";
  const model = /** @type {HTMLSelectElement} */ (els.namedItem("model"));
  if (agent?.model && ![...model.options].some((o) => o.value === agent.model)) model.append(h("option", { value: agent.model }, agent.model));
  model.value = agent?.model ?? "";
  /** @type {HTMLTextAreaElement} */ (els.namedItem("role")).value = agent?.role ?? "";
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
        "Remove",
      ),
    );
  }
  agentDialog.showModal();
}

agentForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(agentForm);
  const body = { name: String(f.get("name") ?? ""), model: String(f.get("model") ?? ""), role: String(f.get("role") ?? "") };
  const ok = editingAgentId ? await act({ type: "updateAgent", agentId: editingAgentId, ...body }) : await act({ type: "addAgent", ...body });
  if (ok) agentDialog.close();
});

settingsForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = new FormData(settingsForm);
  const ok = await act({ type: "updateSettings", workspaceRoot: String(f.get("workspaceRoot") ?? ""), permissionMode: String(f.get("permissionMode") ?? "") });
  if (ok) {
    settingsDialog.close();
    toast("Settings saved.");
  }
});

$("#new-task").addEventListener("click", openNewTask);
$("#add-agent").addEventListener("click", () => openAgentDialog(null));
$("#open-settings").addEventListener("click", () => {
  /** @type {HTMLInputElement} */ (settingsForm.elements.namedItem("workspaceRoot")).value = state.settings.workspaceRoot ?? "";
  /** @type {HTMLSelectElement} */ (settingsForm.elements.namedItem("permissionMode")).value = state.settings.permissionMode ?? "acceptEdits";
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

renderActivity();
connect();
