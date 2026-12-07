import { describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { Store } from "../src/store.ts";
import { ControlledRunner, FakeRunner, settings } from "./helpers.ts";

/** Two builders and no reviewer, so cards stop in Review. Teamwork tests add the reviewer back. */
function setup(runner = new FakeRunner()) {
  const store = Store.open(undefined, { ...settings });
  store.removeAgent("agent-3");
  const factory = new Factory(store, runner);
  return { store, factory, runner };
}

describe("Factory", () => {
  it("passes a message from the card's terminal to the running agent, or runs the card again with it", async () => {
    const heard: string[] = [];
    let release!: () => void;
    const { factory, store } = setup(
      new FakeRunner(async (o) => {
        o.attachInput?.((text) => (heard.push(text), true));
        if (o.prompt.includes("# Card") && !o.prompt.includes("sent back")) await new Promise<void>((r) => (release = r));
        return { ok: true, summary: "Done.", sessionId: "s1" };
      }),
    );
    factory.start();
    const t = factory.createTask({ title: "Chat" });
    await new Promise((r) => setTimeout(r, 0));
    expect(await factory.message(t.id, "Use port 3000")).toBe("delivered");
    expect(heard).toEqual(["Use port 3000"]);
    release();
    await factory.idle();
    expect(store.getTask(t.id).status).toBe("review");

    expect(await factory.message(t.id, "Also add a README")).toBe("queued");
    await factory.idle();
    const after = store.getTask(t.id);
    expect(after.runs).toHaveLength(2);
    expect(after.log.some((e) => e.kind === "user" && e.text === "Also add a README")).toBe(true);
  });

  it("tells the board when Claude Code isn't signed in, until a run works", async () => {
    let ok = false;
    const { factory } = setup(new FakeRunner(() => (ok ? { ok: true, summary: "Done." } : { ok: false, summary: "Authentication error · Claude Code isn't signed in" })));
    factory.start();
    factory.createTask({ title: "One" });
    await factory.idle();
    expect(factory.snapshot().notice).toMatch(/isn't signed in/);
    ok = true;
    factory.createTask({ title: "Two" });
    await factory.idle();
    expect(factory.snapshot().notice).toBeUndefined();
  });

  it("runs each agent with its own model, permissions and limits", async () => {
    const runner = new FakeRunner();
    const { factory, store } = setup(runner);
    store.removeAgent("agent-2");
    factory.updateAgent("agent-1", { model: "claude-opus-5-5", blocked: ["run", "web"], permissionMode: "bypassPermissions" });
    expect(store.getAgent("agent-1")).toMatchObject({ blocked: ["run", "web"], permissionMode: "bypassPermissions" });
    factory.start();
    factory.createTask({ title: "Limited" });
    await factory.idle();
    const o = runner.calls[0]!;
    expect(o.model).toBe("claude-opus-5-5");
    expect(o.permissionMode).toBe("bypassPermissions");
    expect(o.disallowedTools).toEqual(["Bash", "WebFetch", "WebSearch"]);
    expect(o.prompt).toContain("You can't run shell commands, or use the web");

    factory.updateAgent("agent-1", { blocked: [], permissionMode: "" });
    expect(store.getAgent("agent-1").blocked).toBeUndefined();
    expect(store.getAgent("agent-1").permissionMode).toBeUndefined();
  });

  it("writes the agent's thinking, tools and output into the card's log, marked with the agent", async () => {
    const { factory, store } = setup(
      new FakeRunner((o) => {
        o.onEvent({ type: "thinking", text: "Plan: write it, test it." });
        o.onEvent({ type: "tool", text: "Bash: npm test" });
        o.onEvent({ type: "output", text: "1 passed" });
        o.onEvent({ type: "output", text: "boom", error: true });
        return { ok: true, summary: "Done." };
      }),
    );
    factory.start();
    const t = factory.createTask({ title: "Log it" });
    await factory.idle();
    const lines = store.getTask(t.id).log.filter((e) => e.agentId);
    expect(lines.map((e) => [e.kind, e.text, e.agentId])).toEqual([
      ["thinking", "Plan: write it, test it.", "agent-1"],
      ["tool", "Bash: npm test", "agent-1"],
      ["output", "1 passed", "agent-1"],
      ["error", "boom", "agent-1"],
    ]);
  });

  it("moves a new task from To do through In progress to Review", async () => {
    const runner = new ControlledRunner();
    const { factory, store } = setup(runner as never);
    factory.start();
    const task = factory.createTask({ title: "Build a todo CLI" });

    expect(store.getTask(task.id).status).toBe("in_progress");
    expect(factory.snapshot().agents.find((a) => a.busy)?.taskId).toBe(task.id);

    runner.finishNext({ ok: true, summary: "Made it.", sessionId: "s1", costUsd: 0.12 });
    await factory.idle();

    const t = store.getTask(task.id);
    expect(t.status).toBe("review");
    expect(t.sessionId).toBe("s1");
    expect(t.runs[0]).toMatchObject({ outcome: "success", summary: "Made it.", costUsd: 0.12 });
    expect(t.log.at(-1)).toMatchObject({ kind: "result", text: "Made it." });
  });

  it("puts the task title and agent role in the prompt and runs in the task folder", async () => {
    const { factory, runner, store } = setup();
    store.updateAgent("agent-1", { role: "You write Rust only", model: "sonnet" });
    factory.start();
    const task = factory.createTask({ title: "Fizzbuzz", description: "Print 1 to 100" });
    await factory.idle();

    const call = runner.calls[0]!;
    expect(call.prompt).toContain(`# Card ${task.id}: Fizzbuzz`);
    expect(call.prompt).toContain("Print 1 to 100");
    expect(call.prompt).toContain("# Your persona\nYou write Rust only");
    expect(call.prompt).not.toContain("board tools"); // no MCP server in tests
    expect(call.model).toBe("sonnet");
    expect(call.cwd).toBe(task.workspace);
    expect(call.sessionId).toBeUndefined();
  });

  it("runs one task per agent and queues the rest oldest first", async () => {
    const runner = new ControlledRunner();
    const { factory, store } = setup(runner as never);
    factory.start();
    const a = factory.createTask({ title: "A" });
    const b = factory.createTask({ title: "B" });
    const c = factory.createTask({ title: "C" });

    expect(store.getTask(a.id).status).toBe("in_progress");
    expect(store.getTask(b.id).status).toBe("in_progress");
    expect(store.getTask(c.id).status).toBe("todo");

    runner.finishNext();
    await new Promise((r) => setTimeout(r, 0));
    expect(store.getTask(c.id).status).toBe("in_progress");
    runner.finishNext();
    runner.finishNext();
    await factory.idle();
    expect(store.tasks().map((t) => t.status)).toEqual(["review", "review", "review"]);
  });

  it("paused agents take no work", async () => {
    const { factory, store, runner } = setup();
    store.updateAgent("agent-1", { paused: true });
    store.updateAgent("agent-2", { paused: true });
    factory.start();
    const t = factory.createTask({ title: "Waits" });
    await factory.idle();
    expect(store.getTask(t.id).status).toBe("todo");
    expect(runner.calls).toHaveLength(0);

    factory.updateAgent("agent-2", { paused: false });
    await factory.idle();
    expect(store.getTask(t.id).status).toBe("review");
  });

  it("send back resumes the same session with the reviewer's notes", async () => {
    const { factory, runner, store } = setup();
    factory.start();
    const t = factory.createTask({ title: "Landing page" });
    await factory.idle();

    await factory.sendBack(t.id, "Make the button blue");
    await factory.idle();

    const second = runner.calls[1]!;
    expect(second.sessionId).toBe("sess-1");
    expect(second.prompt).toContain("Make the button blue");
    const task = store.getTask(t.id);
    expect(task.status).toBe("review");
    expect(task.feedback).toBeUndefined();
    expect(task.runs).toHaveLength(2);
  });

  it("approve moves Review to Done", async () => {
    const { factory, store } = setup();
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    await factory.approve(t.id);
    expect(store.getTask(t.id).status).toBe("done");
  });

  it("a failed run lands in Review marked as an error", async () => {
    const { factory, store } = setup(new FakeRunner(() => ({ ok: false, summary: "Tests failed" })));
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    const task = store.getTask(t.id);
    expect(task.status).toBe("review");
    expect(task.runs[0]!.outcome).toBe("error");
    expect(task.log.at(-1)).toMatchObject({ kind: "error", text: "Tests failed" });
  });

  it("a runner that throws does not take the factory down", async () => {
    const { factory, store } = setup(
      new FakeRunner(() => {
        throw new Error("boom");
      }),
    );
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    expect(store.getTask(t.id).runs[0]!.outcome).toBe("error");
  });

  it("cancel stops the run and parks the card in Review", async () => {
    const runner = new ControlledRunner();
    const { factory, store } = setup(runner as never);
    factory.start();
    const t = factory.createTask({ title: "Long job" });
    await factory.cancel(t.id);
    await factory.idle();
    const task = store.getTask(t.id);
    expect(task.status).toBe("review");
    expect(task.runs[0]!.outcome).toBe("cancelled");
    expect(runner.calls).toHaveLength(1);
  });

  it("refuses to drag a card into In progress by hand", async () => {
    const { factory } = setup();
    const t = factory.createTask({ title: "x" });
    await expect(factory.moveTask(t.id, "in_progress")).rejects.toThrow(/agent picks them up/);
  });

  it("deleting a running task cancels it", async () => {
    const runner = new ControlledRunner();
    const { factory, store } = setup(runner as never);
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.deleteTask(t.id);
    await factory.idle();
    expect(store.tasks()).toHaveLength(0);
  });

  it("removing a busy agent sends its task back to To do for someone else", async () => {
    const runner = new ControlledRunner();
    const { factory, store } = setup(runner as never);
    store.updateAgent("agent-2", { paused: true });
    factory.start();
    const t = factory.createTask({ title: "x" });
    expect(store.getTask(t.id).agentId).toBe("agent-1");
    await factory.removeAgent("agent-1");
    expect(store.agents().map((a) => a.id)).toEqual(["agent-2"]);
    expect(store.getTask(t.id).status).toBe("todo");
    factory.updateAgent("agent-2", { paused: false });
    expect(store.getTask(t.id).agentId).toBe("agent-2");
    runner.finishNext();
    await factory.idle();
  });

  it("logs agent text and tool calls as they stream", async () => {
    const { factory, store } = setup(
      new FakeRunner((opts) => {
        opts.onEvent({ type: "session", sessionId: "abc" });
        opts.onEvent({ type: "text", text: "Planning the work" });
        opts.onEvent({ type: "tool", text: "Write: index.js" });
        return { ok: true, summary: "ok" };
      }),
    );
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    const task = store.getTask(t.id);
    expect(task.sessionId).toBe("abc");
    expect(task.log.map((l) => l.kind)).toEqual(["info", "info", "text", "tool", "result"]);
    expect(task.runs[0]!.kind).toBe("build");
  });
});
