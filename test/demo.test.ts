import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DemoRunner } from "../src/demo.ts";
import type { RunEvent } from "../src/runner.ts";

describe("DemoRunner", () => {
  it("narrates a pretend run and writes NOTES.md", async () => {
    const cwd = path.join(mkdtempSync(path.join(tmpdir(), "sf-demo-")), "task");
    const events: RunEvent[] = [];
    const r = await new DemoRunner(1).run({
      prompt: "rules\n\n# Card abc: Make tea",
      cwd,
      permissionMode: "acceptEdits",
      signal: new AbortController().signal,
      onEvent: (e) => events.push(e),
    });
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("Make tea");
    expect(events[0]!.type).toBe("session");
    expect(existsSync(path.join(cwd, "NOTES.md"))).toBe(true);
  });
});

describe("DemoRunner on a board", () => {
  it("splits, builds, reviews and finishes a card on its own", async () => {
    const { Store } = await import("../src/store.ts");
    const { Factory } = await import("../src/factory.ts");
    const root = mkdtempSync(path.join(tmpdir(), "sf-demo-"));
    const store = Store.open(undefined, { workspaceRoot: root, permissionMode: "auto", autoApprove: true });
    const demo = new DemoRunner(1);
    const factory = new Factory(store, demo);
    demo.attach((t, a, args) => factory.agentAction(t, a, args));
    factory.start();
    const card = factory.createTask({ title: "Build the API and the dashboard" });
    for (let i = 0; i < 50 && store.getTask(card.id).status !== "done"; i++) await factory.idle();

    const all = store.tasks();
    expect(all.map((t) => t.title).sort()).toEqual(["Build the API and the dashboard", "Build the API", "the dashboard"].sort());
    expect(all.every((t) => t.status === "done")).toBe(true);
    expect(all.flatMap((t) => t.runs).some((r) => r.kind === "review")).toBe(true);
  });
});
