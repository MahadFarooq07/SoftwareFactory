import { describe, expect, it } from "vitest";
import { Factory, MAX_AUTO_REVIEWS } from "../src/factory.ts";
import type { RunOptions, RunResult } from "../src/runner.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

type Brain = (ctx: { card: string; review: boolean; act: (action: string, args?: Record<string, unknown>) => unknown; opts: RunOptions; n: number }) => RunResult | void;

/**
 * A team of scripted agents. Each run waits a tick (so the factory has registered it),
 * then the brain can use the board tools exactly as the MCP server would.
 */
function team(brain: Brain, opts: { autoApprove?: boolean } = {}) {
  const store = Store.open(undefined, { ...settings, autoApprove: opts.autoApprove ?? false });
  let factory!: Factory;
  let n = 0;
  const runner = new FakeRunner(async (o) => {
    await new Promise((r) => setTimeout(r, 0));
    const card = /# Card (\w+):/.exec(o.prompt)?.[1] ?? store.tasks().find((t) => t.workspace === o.cwd && factory.runToken(t.id))!.id;
    const token = factory.runToken(card)!;
    const review = o.prompt.includes("You are a reviewer");
    const out = brain({ card, review, act: (a, args = {}) => factory.agentAction(token, a, args), opts: o, n: n++ });
    return out ?? { ok: true, summary: review ? "Reviewed." : `Built ${card}.`, sessionId: review ? "review-session" : `build-${card}` };
  });
  factory = new Factory(store, runner);
  return { store, factory, runner };
}

describe("reviewer agents", () => {
  it("review a finished card and approve it, leaving the final OK to a person", async () => {
    const { store, factory, runner } = team(({ review, act }) => {
      if (review) act("review_approve", { summary: "Runs, tests pass." });
    });
    factory.start();
    const t = factory.createTask({ title: "Make a CLI" });
    await factory.idle();

    const task = store.getTask(t.id);
    expect(runner.calls).toHaveLength(2);
    expect(task.runs.map((r) => [r.agentId, r.kind])).toEqual([
      ["agent-1", "build"],
      ["agent-3", "review"],
    ]);
    expect(task.status).toBe("review");
    expect(task.needsReview).toBe(false);
    expect(task.review).toMatchObject({ agentId: "agent-3", verdict: "approved", notes: "Runs, tests pass." });
    expect(task.sessionId).toBe(`build-${t.id}`); // the review session doesn't replace the builder's
  });

  it("move approved cards to Done when auto-approve is on", async () => {
    const { store, factory } = team(({ review, act }) => void (review && act("review_approve", { summary: "Good" })), { autoApprove: true });
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    expect(store.getTask(t.id).status).toBe("done");
  });

  it("send work back with notes, and the builder continues its own session", async () => {
    let reviews = 0;
    const { store, factory, runner } = team(({ review, act }) => {
      if (!review) return;
      if (reviews++ === 0) act("review_request_changes", { notes: "1. Add a --help flag" });
      else act("review_approve", { summary: "Fixed" });
    });
    factory.start();
    const t = factory.createTask({ title: "CLI" });
    await factory.idle();

    const builds = runner.calls.filter((c) => !c.prompt.includes("You are a reviewer"));
    expect(builds).toHaveLength(2);
    expect(builds[1]!.sessionId).toBe(`build-${t.id}`);
    expect(builds[1]!.prompt).toContain("1. Add a --help flag");
    const task = store.getTask(t.id);
    expect(task.review?.verdict).toBe("approved");
    expect(task.runs.map((r) => r.kind)).toEqual(["build", "review", "build", "review"]);
  });

  it("hand the card to a person when the reviewer gives no verdict", async () => {
    const { store, factory } = team(() => undefined);
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    const task = store.getTask(t.id);
    expect(task.status).toBe("review");
    expect(task.needsReview).toBe(false);
    expect(task.log.at(-1)!.text).toMatch(/without approving or requesting changes/);
  });

  it(`stop reviewing automatically after ${MAX_AUTO_REVIEWS} rounds`, async () => {
    const { store, factory } = team(({ review, act }) => void (review && act("review_request_changes", { notes: "Still wrong" })));
    factory.start();
    const t = factory.createTask({ title: "Never good enough" });
    await factory.idle();
    const task = store.getTask(t.id);
    expect(task.runs.filter((r) => r.kind === "review")).toHaveLength(MAX_AUTO_REVIEWS);
    expect(task.status).toBe("review");
    expect(task.log.at(-1)!.text).toMatch(/Over to you/);
  });

  it("can be asked to review again by a person", async () => {
    const { store, factory } = team(() => undefined);
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    factory.requestReview(t.id);
    await factory.idle();
    expect(store.getTask(t.id).runs.filter((r) => r.kind === "review")).toHaveLength(2);
  });
});

describe("agents splitting work", () => {
  it("split a card into ordered subtasks, build them, then come back to integrate", async () => {
    const order: string[] = [];
    const { store, factory, runner } = team(
      ({ card, review, act, opts }) => {
        if (review) return void act("review_approve", { summary: "ok" });
        const t = store.getTask(card);
        order.push(t.title);
        if (t.title === "Blog" && !opts.prompt.includes("subtasks, and they are all done")) {
          const api = act("card_create", { title: "API", description: "REST endpoints" }) as { created: string };
          act("card_create", { title: "UI", description: "Pages", depends_on: [api.created] });
        }
      },
      { autoApprove: true },
    );
    factory.start();
    const blog = factory.createTask({ title: "Blog" });
    await factory.idle();

    const [api, ui] = store.tasks().filter((t) => t.parentId === blog.id);
    expect(api!.title).toBe("API");
    expect(ui!.dependsOn).toEqual([api!.id]);
    expect(api!.workspace).toBe(blog.workspace);
    expect(order).toEqual(["Blog", "API", "UI", "Blog"]);
    expect(store.tasks().every((t) => t.status === "done")).toBe(true);
    const integrate = runner.calls.filter((c) => c.prompt.includes(`# Card ${blog.id}`) && !c.prompt.includes("You are a reviewer")).at(-1)!;
    expect(integrate.prompt).toContain("they are all done");
    expect(integrate.prompt).toContain("- " + api!.id + " API");
  });

  it("waits for dependencies before starting a card", async () => {
    const { store, factory } = team(() => undefined);
    store.updateAgent("agent-3", { paused: true });
    const a = store.createTask({ title: "A" });
    const b = store.createTask({ title: "B", dependsOn: [a.id] });
    expect(factory.blockers(store.getTask(b.id)).map((t) => t.id)).toEqual([a.id]);
    factory.start();
    await factory.idle();
    expect(store.getTask(a.id).status).toBe("review");
    expect(store.getTask(b.id).status).toBe("todo"); // A isn't Done yet
    await factory.approve(a.id);
    await factory.idle();
    expect(store.getTask(b.id).status).toBe("review");
  });
});

describe("board tools", () => {
  it("show the board and a card, and accept comments", async () => {
    let view: any, card: any;
    const { store, factory } = team(({ card: id, review, act }) => {
      if (review) return;
      view = act("board_view");
      act("card_comment", { card_id: id, text: "Halfway there" });
      card = act("card_get", { card_id: id });
    });
    store.updateAgent("agent-3", { paused: true });
    factory.start();
    const t = factory.createTask({ title: "Look around", description: "d" });
    await factory.idle();
    expect(view.you).toEqual({ agent: "Ada", card: t.id, doing: "build" });
    expect(view.cards[0]).toMatchObject({ id: t.id, title: "Look around", column: "In progress", agent: "Ada" });
    expect(card).toMatchObject({ id: t.id, description: "d" });
    expect(store.getTask(t.id).log.some((l) => l.kind === "comment" && l.text === "Ada: Halfway there")).toBe(true);
  });

  it("refuse what an agent shouldn't do", async () => {
    const errors: string[] = [];
    const { store, factory } = team(({ card, review, act }) => {
      if (review) return;
      const tryIt = (a: string, args: Record<string, unknown> = {}) => {
        try {
          act(a, args);
        } catch (e) {
          errors.push((e as Error).message);
        }
      };
      tryIt("review_approve", { summary: "self approval" });
      tryIt("card_move", { card_id: card, column: "Done" });
      tryIt("card_move", { card_id: card, column: "In progress" });
      tryIt("card_get", { card_id: "nope" });
      tryIt("card_set_pr", { url: "javascript:alert(1)" });
      tryIt("explode");
    });
    store.updateAgent("agent-3", { paused: true });
    factory.start();
    factory.createTask({ title: "x" });
    await factory.idle();
    expect(errors).toEqual([
      "Only a reviewer run can approve or request changes.",
      "The board moves your own card when your run ends.",
      'column must be "To do", "Review" or "Done"',
      "No task with id nope",
      "url must start with http",
      "Unknown board action: explode",
    ]);
    expect(() => factory.agentAction("stale-token", "board_view", {})).toThrow(/run has ended/);
  });

  it("record a pull request on the card", async () => {
    const { store, factory } = team(({ review, act }) => void (!review && act("card_set_pr", { url: "https://github.com/o/r/pull/7" })));
    store.updateAgent("agent-3", { paused: true });
    factory.start();
    const t = factory.createTask({ title: "x" });
    await factory.idle();
    expect(store.getTask(t.id).prUrl).toBe("https://github.com/o/r/pull/7");
  });
});

describe("subtasks", () => {
  it("go to Done when a reviewer approves them, while the parent waits for a person", async () => {
    const { store, factory } = team(({ card, review, act, opts }) => {
      if (review) return void act("review_approve", { summary: "ok" });
      if (store.getTask(card).title === "Parent" && !opts.prompt.includes("they are all done")) act("card_create", { title: "Child", description: "c" });
    });
    factory.start();
    const p = factory.createTask({ title: "Parent" });
    await factory.idle();
    const child = store.tasks().find((t) => t.parentId === p.id)!;
    expect(child.status).toBe("done");
    expect(store.getTask(p.id).status).toBe("review");
    expect(store.getTask(p.id).review?.verdict).toBe("approved");
  });
});
