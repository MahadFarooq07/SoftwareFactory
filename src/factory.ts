import type { AgentRunner, RunEvent, RunResult } from "./runner.ts";
import { feedbackPrompt, taskPrompt } from "./prompts.ts";
import type { SkillLibrary } from "./skills.ts";
import type { Store } from "./store.ts";
import type { Agent, AgentView, Snapshot, Task, TaskStatus } from "./types.ts";

interface ActiveRun {
  taskId: string;
  controller: AbortController;
  done: Promise<void>;
}

/**
 * Hands To do tasks to idle agents, runs them, and moves cards across the board:
 * To do -> In progress -> Review -> Done (or back to To do with notes).
 */
export class Factory {
  private readonly active = new Map<string, ActiveRun>(); // by agent id
  private running = false;

  constructor(
    readonly store: Store,
    private readonly runner: AgentRunner,
    /** Per-agent skills. Optional so tests can leave it out. */
    readonly skills?: SkillLibrary,
  ) {}

  start(): void {
    this.running = true;
    this.tick();
  }

  /** Stop picking up work and cancel runs in progress. */
  async stop(): Promise<void> {
    this.running = false;
    const runs = [...this.active.values()];
    for (const r of runs) r.controller.abort();
    await Promise.all(runs.map((r) => r.done));
  }

  /** Resolves when no agent is working. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.all([...this.active.values()].map((r) => r.done));
    }
  }

  snapshot(): Snapshot {
    const busy = new Map([...this.active].map(([agentId, r]) => [agentId, r.taskId]));
    const agents: AgentView[] = this.store.agents().map((a) => ({
      ...a,
      busy: busy.has(a.id),
      taskId: busy.get(a.id),
      skills: this.skills?.list(a.id) ?? [],
    }));
    return { tasks: this.store.tasks(), agents, settings: this.store.settings };
  }

  /** Give every free agent the oldest task waiting in To do. */
  tick(): void {
    if (!this.running) return;
    for (const agent of this.store.agents()) {
      if (agent.paused || this.active.has(agent.id)) continue;
      const next = this.store
        .tasks()
        .filter((t) => t.status === "todo" && !this.isRunning(t.id))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
      if (!next) return;
      this.startRun(agent, next);
    }
  }

  private isRunning(taskId: string): boolean {
    return [...this.active.values()].some((r) => r.taskId === taskId);
  }

  private startRun(agent: Agent, task: Task): void {
    const controller = new AbortController();
    const resuming = Boolean(task.sessionId && task.feedback);
    const prompt = resuming ? feedbackPrompt(task) : taskPrompt(task, agent);

    this.store.mutateTask(task.id, (t) => {
      t.status = "in_progress";
      t.agentId = agent.id;
      t.runs.push({ agentId: agent.id, startedAt: new Date().toISOString() });
    });
    this.store.log(task.id, "info", `${agent.name} picked this up${resuming ? " with your notes" : ""}.`);
    if (resuming) this.store.log(task.id, "user", task.feedback ?? "");

    const onEvent = (e: RunEvent) => {
      if (e.type === "session") {
        this.store.mutateTask(task.id, (t) => (t.sessionId = e.sessionId));
      } else {
        this.store.log(task.id, e.type === "stderr" ? "error" : e.type, e.text);
      }
    };

    let started: Promise<RunResult>;
    try {
      started = this.runner.run({
        prompt,
        cwd: task.workspace,
        sessionId: resuming ? task.sessionId : undefined,
        model: agent.model || undefined,
        pluginDir: this.skills?.pluginDirIfAny(agent.id),
        permissionMode: this.store.settings.permissionMode,
        signal: controller.signal,
        onEvent,
      });
    } catch (err) {
      started = Promise.reject(err);
    }

    const done = started
      .catch((err: unknown) => ({ ok: false, summary: `Agent crashed: ${(err as Error).message}` }) as const)
      .then((result) => {
        this.active.delete(agent.id);
        if (!this.hasTask(task.id)) return; // deleted while running
        const cancelled = "cancelled" in result && result.cancelled;
        this.store.mutateTask(task.id, (t) => {
          const run = t.runs.at(-1);
          if (run) {
            run.endedAt = new Date().toISOString();
            run.outcome = cancelled ? "cancelled" : result.ok ? "success" : "error";
            run.summary = result.summary;
            if ("costUsd" in result && result.costUsd !== undefined) run.costUsd = result.costUsd;
          }
          if ("sessionId" in result && result.sessionId) t.sessionId = result.sessionId;
          t.agentId = undefined;
          t.feedback = undefined;
          // A cancel already moved the card where the person wanted it.
          if (!cancelled) t.status = "review";
        });
        this.store.log(task.id, cancelled ? "info" : result.ok ? "result" : "error", result.summary);
      })
      .finally(() => this.tick());

    this.active.set(agent.id, { taskId: task.id, controller, done });
  }

  private hasTask(id: string): boolean {
    return this.store.tasks().some((t) => t.id === id);
  }

  private cancelRun(taskId: string): Promise<void> | undefined {
    for (const r of this.active.values()) {
      if (r.taskId === taskId) {
        r.controller.abort();
        return r.done;
      }
    }
    return undefined;
  }

  // ---- actions the UI can take ----

  addSkill(agentId: string, fileName: string, content: string) {
    if (!this.skills) throw new Error("Skills are not available");
    this.store.getAgent(agentId);
    const info = this.skills.add(agentId, fileName, content);
    this.store.emit("change");
    return info;
  }

  removeSkill(agentId: string, name: string): void {
    if (!this.skills) throw new Error("Skills are not available");
    this.skills.remove(agentId, name);
    this.store.emit("change");
  }

  createTask(input: { title: string; description?: string; workspace?: string }): Task {
    const task = this.store.createTask(input);
    this.store.log(task.id, "info", `Created. Work folder: ${task.workspace}`);
    this.tick();
    return task;
  }

  updateTask(id: string, patch: { title?: string; description?: string }): Task {
    return this.store.updateTask(id, patch);
  }

  /** Drag a card to a column. Leaving In progress cancels the run. Agents move cards into In progress. */
  async moveTask(id: string, status: TaskStatus): Promise<Task> {
    const task = this.store.getTask(id);
    if (status === "in_progress" && task.status !== "in_progress") {
      throw new Error("Cards move to In progress when an agent picks them up. Put it in To do instead.");
    }
    if (task.status === "in_progress" && status !== "in_progress") {
      this.store.setStatus(id, status);
      await this.cancelRun(id);
      this.store.log(id, "info", `Stopped and moved to ${status}.`);
    } else {
      this.store.setStatus(id, status);
    }
    this.tick();
    return this.store.getTask(id);
  }

  /** Review -> Done. */
  approve(id: string): Task {
    const t = this.store.setStatus(id, "done");
    this.store.log(id, "info", "Approved.");
    return t;
  }

  /** Review -> To do, with notes the agent gets on its next run. */
  sendBack(id: string, notes: string): Task {
    if (!notes.trim()) throw new Error("Say what should change");
    const t = this.store.mutateTask(id, (task) => {
      task.feedback = notes.trim();
      task.status = "todo";
    });
    this.store.log(id, "info", "Sent back with notes.");
    this.tick();
    return t;
  }

  /** Stop a running task and put it in Review, so it is not picked up again straight away. */
  async cancel(id: string): Promise<void> {
    if (this.store.getTask(id).status === "in_progress") await this.moveTask(id, "review");
  }

  async deleteTask(id: string): Promise<void> {
    this.store.getTask(id);
    const running = this.cancelRun(id);
    this.store.deleteTask(id);
    await running;
  }

  addAgent(input: { name: string; model?: string; role?: string }): Agent {
    const a = this.store.addAgent(input);
    this.tick();
    return a;
  }

  updateAgent(id: string, patch: Partial<Omit<Agent, "id">>): Agent {
    const a = this.store.updateAgent(id, patch);
    this.tick();
    return a;
  }

  async removeAgent(id: string): Promise<void> {
    this.store.updateAgent(id, { paused: true }); // so it can't pick the task up again
    const run = this.active.get(id);
    if (run) await this.moveTask(run.taskId, "todo");
    this.store.removeAgent(id);
    this.skills?.removeAgent(id);
    this.tick();
  }
}
