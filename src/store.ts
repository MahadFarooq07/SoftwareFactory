import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { CAPABILITIES, type Agent, type BoardState, type Capability, type Duty, type LogEntry, type LogKind, type PermissionMode, type Settings, type Task, type TaskStatus } from "./types.ts";
import { COLUMNS } from "./types.ts";

export const MAX_LOG_ENTRIES = 2000;
const SAVE_DELAY_MS = 150;

export const REVIEWER_PERSONA =
  "You are a senior code reviewer. You check that the work does what the card asks, that it runs, and that tests cover it. You are specific and kind, and you only block on real problems.";

export function defaultAgents(): Agent[] {
  return [
    { id: "agent-1", name: "Ada", model: "", role: "", paused: false, duties: ["build"] },
    { id: "agent-2", name: "Linus", model: "", role: "", paused: false, duties: ["build"] },
    { id: "agent-3", name: "Grace", model: "", role: REVIEWER_PERSONA, paused: false, duties: ["review"] },
  ];
}

const DUTIES: Duty[] = ["build", "review"];
export function cleanDuties(d: unknown): Duty[] {
  const list = Array.isArray(d) ? d.filter((x): x is Duty => DUTIES.includes(x as Duty)) : [];
  return list.length ? [...new Set(list)] : ["build"];
}

export function cleanBlocked(b: unknown): Capability[] {
  return Array.isArray(b) ? [...new Set(b.filter((x): x is Capability => CAPABILITIES.includes(x as Capability)))] : [];
}

export function emptyState(settings: Settings): BoardState {
  return { version: 1, tasks: [], agents: defaultAgents(), settings };
}

function now(): string {
  return new Date().toISOString();
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "task"
  );
}

/**
 * The board's state, kept in memory and saved to a JSON file.
 * Emits "change" after every mutation.
 */
export class Store extends EventEmitter {
  private saveTimer: NodeJS.Timeout | undefined;

  private constructor(
    private state: BoardState,
    private readonly file: string | undefined,
  ) {
    super();
  }

  /** Load from file, or start empty. Pass no file for an in-memory store (tests). */
  static open(file: string | undefined, settings: Settings): Store {
    let state = emptyState(settings);
    if (file) {
      try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as BoardState;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.tasks)) {
          state = { ...parsed, settings: { ...settings, ...parsed.settings } };
          if (!Array.isArray(state.agents) || state.agents.length === 0) state.agents = defaultAgents();
          // Fill fields added in later versions.
          for (const a of state.agents) a.duties = cleanDuties(a.duties);
          for (const t of state.tasks) t.dependsOn = Array.isArray(t.dependsOn) ? t.dependsOn : [];
        }
      } catch {
        // no file yet, or unreadable: start fresh
      }
    }
    const store = new Store(state, file);
    store.recoverInterrupted();
    return store;
  }

  /** Tasks that were running when the process stopped go back to To do. */
  private recoverInterrupted(): void {
    for (const t of this.state.tasks) {
      if (t.status === "in_progress") {
        t.status = "todo";
        t.agentId = undefined;
        const run = t.runs.at(-1);
        if (run && !run.endedAt) {
          run.endedAt = now();
          run.outcome = "cancelled";
        }
        this.pushLog(t, "info", "The factory restarted while this task was running. It is back in To do.");
      }
    }
  }

  get settings(): Settings {
    return this.state.settings;
  }

  tasks(): Task[] {
    return this.state.tasks;
  }

  agents(): Agent[] {
    return this.state.agents;
  }

  getTask(id: string): Task {
    const t = this.state.tasks.find((x) => x.id === id);
    if (!t) throw new Error(`No task with id ${id}`);
    return t;
  }

  getAgent(id: string): Agent {
    const a = this.state.agents.find((x) => x.id === id);
    if (!a) throw new Error(`No agent with id ${id}`);
    return a;
  }

  createTask(input: { title: string; description?: string; workspace?: string; parentId?: string; dependsOn?: string[]; issue?: Task["issue"] }): Task {
    const title = input.title.trim();
    if (!title) throw new Error("A task needs a title");
    const id = randomUUID().slice(0, 8);
    const parent = input.parentId ? this.getTask(input.parentId) : undefined;
    const dependsOn = [...new Set(input.dependsOn ?? [])];
    for (const dep of dependsOn) this.getTask(dep); // must exist
    const own = path.join(this.state.settings.workspaceRoot, `${slugify(title)}-${id}`);
    // With a repository, every card (subtasks too) gets its own worktree so agents can work in parallel.
    // Without one, subtasks share their parent's folder.
    const repo = parent ? parent.repo : input.workspace?.trim() ? undefined : this.state.settings.repoPath || undefined;
    const workspace = repo ? own : parent ? parent.workspace : input.workspace?.trim() ? path.resolve(input.workspace.trim()) : own;
    const git = repo
      ? { repo, branch: `sf/${slugify(title)}-${id}`, base: parent ? parent.branch : this.state.settings.baseBranch || undefined }
      : {};
    const task: Task = {
      id,
      title,
      description: (input.description ?? "").trim(),
      status: "todo",
      workspace,
      parentId: parent?.id,
      dependsOn,
      ...(input.issue ? { issue: input.issue } : {}),
      ...git,
      runs: [],
      log: [],
      createdAt: now(),
      updatedAt: now(),
    };
    this.state.tasks.push(task);
    this.changed();
    return task;
  }

  updateTask(id: string, patch: Partial<Pick<Task, "title" | "description">>): Task {
    const t = this.getTask(id);
    if (patch.title !== undefined) {
      if (!patch.title.trim()) throw new Error("A task needs a title");
      t.title = patch.title.trim();
    }
    if (patch.description !== undefined) t.description = patch.description.trim();
    t.updatedAt = now();
    this.changed();
    return t;
  }

  setStatus(id: string, status: TaskStatus): Task {
    if (!COLUMNS.includes(status)) throw new Error(`Unknown column: ${status}`);
    const t = this.getTask(id);
    t.status = status;
    t.updatedAt = now();
    this.changed();
    return t;
  }

  /** Apply any other change to a task, then save and notify. */
  mutateTask(id: string, fn: (t: Task) => void): Task {
    const t = this.getTask(id);
    fn(t);
    t.updatedAt = now();
    this.changed();
    return t;
  }

  deleteTask(id: string): void {
    const i = this.state.tasks.findIndex((x) => x.id === id);
    if (i === -1) throw new Error(`No task with id ${id}`);
    this.state.tasks.splice(i, 1);
    for (const t of this.state.tasks) {
      t.dependsOn = t.dependsOn.filter((d) => d !== id);
      if (t.parentId === id) t.parentId = undefined;
    }
    this.changed();
  }

  log(id: string, kind: LogKind, text: string, agentId?: string): LogEntry {
    const t = this.getTask(id);
    const entry = this.pushLog(t, kind, text, agentId);
    this.emit("log", { taskId: id, entry });
    this.scheduleSave();
    return entry;
  }

  private pushLog(t: Task, kind: LogKind, text: string, agentId?: string): LogEntry {
    const entry: LogEntry = agentId ? { at: now(), kind, text, agentId } : { at: now(), kind, text };
    t.log.push(entry);
    if (t.log.length > MAX_LOG_ENTRIES) t.log.splice(0, t.log.length - MAX_LOG_ENTRIES);
    return entry;
  }

  addAgent(input: { name: string; model?: string; role?: string; duties?: Duty[]; blocked?: Capability[]; permissionMode?: PermissionMode | "" }): Agent {
    const name = input.name.trim();
    if (!name) throw new Error("An agent needs a name");
    const agent: Agent = {
      id: `agent-${randomUUID().slice(0, 6)}`,
      name,
      model: (input.model ?? "").trim(),
      role: (input.role ?? "").trim(),
      paused: false,
      duties: cleanDuties(input.duties),
    };
    const blocked = cleanBlocked(input.blocked);
    if (blocked.length) agent.blocked = blocked;
    if (input.permissionMode) agent.permissionMode = input.permissionMode;
    this.state.agents.push(agent);
    this.changed();
    return agent;
  }

  updateAgent(id: string, patch: Partial<Omit<Agent, "id" | "permissionMode">> & { permissionMode?: PermissionMode | "" }): Agent {
    const a = this.getAgent(id);
    if (patch.name !== undefined) {
      if (!patch.name.trim()) throw new Error("An agent needs a name");
      a.name = patch.name.trim();
    }
    if (patch.model !== undefined) a.model = patch.model.trim();
    if (patch.role !== undefined) a.role = patch.role.trim();
    if (patch.paused !== undefined) a.paused = patch.paused;
    if (patch.duties !== undefined) a.duties = cleanDuties(patch.duties);
    if (patch.blocked !== undefined) {
      const blocked = cleanBlocked(patch.blocked);
      if (blocked.length) a.blocked = blocked;
      else delete a.blocked;
    }
    if (patch.permissionMode !== undefined) {
      if (patch.permissionMode) a.permissionMode = patch.permissionMode;
      else delete a.permissionMode;
    }
    this.changed();
    return a;
  }

  removeAgent(id: string): void {
    const i = this.state.agents.findIndex((x) => x.id === id);
    if (i === -1) throw new Error(`No agent with id ${id}`);
    this.state.agents.splice(i, 1);
    this.changed();
  }

  updateSettings(patch: Partial<Settings>): Settings {
    Object.assign(this.state.settings, patch);
    this.changed();
    return this.state.settings;
  }

  private changed(): void {
    this.emit("change");
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      this.saveNow();
    }, SAVE_DELAY_MS);
  }

  /** Write the state atomically: to a temp file, then rename over the old one. */
  saveNow(): void {
    if (!this.file) return;
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2), "utf8");
    renameSync(tmp, this.file);
  }
}
