import { describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { LIMIT_ERROR, limitResetsAt } from "../src/limits.ts";
import { parseStreamLine } from "../src/runner.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

describe("usage limits", () => {
  it("recognises Claude Code's usage limit messages", () => {
    for (const m of ["Claude AI usage limit reached|1752418800", "5-hour limit reached ∙ resets 3pm", "You've hit your limit · resets 2am (Europe/London)", "Weekly limit reached"]) {
      expect(LIMIT_ERROR.test(m), m).toBe(true);
    }
    expect(LIMIT_ERROR.test("Tests failed: 3 of 12")).toBe(false);
  });

  it("reads when the limit resets", () => {
    expect(limitResetsAt("Claude AI usage limit reached|1752418800")).toBe(1752418800_000);
    const now = new Date(2026, 11, 7, 13, 0).getTime();
    expect(new Date(limitResetsAt("5-hour limit reached ∙ resets 3pm", now)!).getHours()).toBe(15);
    const early = new Date(limitResetsAt("resets at 2:30 AM", now)!);
    expect([early.getDate(), early.getHours(), early.getMinutes()]).toEqual([8, 2, 30]);
    expect(limitResetsAt("limit reached", now)).toBeUndefined();
  });

  it("takes the reset time from a rejected rate limit event", () => {
    const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: 1752418800 } });
    expect(parseStreamLine(line).limitResetsAt).toBe(1752418800_000);
    expect(parseStreamLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1 } })).limitResetsAt).toBeUndefined();
  });

  it("holds all work at the limit, puts the card back, and carries on after", async () => {
    let limited = true;
    const runner = new FakeRunner(() =>
      limited ? { ok: false, summary: "5-hour limit reached ∙ resets 3pm", sessionId: "s1" } : { ok: true, summary: "Built it.", sessionId: "s1" },
    );
    const store = Store.open(undefined, { ...settings });
    store.removeAgent("agent-3");
    const factory = new Factory(store, runner);
    factory.start();
    const t = factory.createTask({ title: "Big job" });
    await factory.idle();
    expect(runner.calls).toHaveLength(1);
    expect(store.getTask(t.id).status).toBe("todo");
    expect(factory.snapshot().notice).toMatch(/usage limit/);
    expect(factory.snapshot().limitUntil).toBeDefined();

    factory.createTask({ title: "Another" });
    await factory.idle();
    expect(runner.calls).toHaveLength(1); // nothing starts while limited

    limited = false;
    factory.resumeNow();
    await factory.idle();
    expect(factory.snapshot().notice).toBeUndefined();
    expect(store.getTask(t.id).status).toBe("review");
    expect(runner.calls[1]!.sessionId).toBe("s1"); // continued its session
    await factory.stop();
  });
});
