import { describe, expect, it } from "vitest";
import { Factory, MAX_CI_FIXES } from "../src/factory.ts";
import { parsePrView, summarizeChecks, type PrClient, type PrStatus } from "../src/prs.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

class FakePrs implements PrClient {
  merged: string[] = [];
  constructor(public status: PrStatus) {}
  async view(): Promise<PrStatus> {
    return this.status;
  }
  async merge(url: string): Promise<void> {
    this.merged.push(url);
    this.status = { ...this.status, state: "merged" };
  }
}

function setup(status: PrStatus) {
  const store = Store.open(undefined, { ...settings });
  store.removeAgent("agent-3");
  const prs = new FakePrs(status);
  const factory = new Factory(store, new FakeRunner(), undefined, { prs, prPollMs: 60_000 });
  return { store, factory, prs };
}

const open = (checks: PrStatus["checks"], failing: string[] = []): PrStatus => ({ number: 7, state: "open", checks, failing });

describe("pull request checks", () => {
  it("boils the check rollup down to one verdict", () => {
    expect(summarizeChecks([])).toEqual({ checks: "none", failing: [] });
    expect(summarizeChecks([{ name: "test", status: "COMPLETED", conclusion: "SUCCESS" }]).checks).toBe("passing");
    expect(summarizeChecks([{ name: "test", status: "IN_PROGRESS", conclusion: "" }]).checks).toBe("pending");
    expect(summarizeChecks([{ context: "ci/legacy", state: "PENDING" }]).checks).toBe("pending");
    expect(summarizeChecks([{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }, { name: "test", status: "COMPLETED", conclusion: "FAILURE" }])).toEqual({
      checks: "failing",
      failing: ["test"],
    });
    expect(parsePrView(JSON.stringify({ number: 3, state: "MERGED", statusCheckRollup: [] }))).toEqual({ number: 3, state: "merged", checks: "none", failing: [] });
  });
});

describe("Factory pull request tracking", () => {
  it("moves a card to Done when its pull request is merged", async () => {
    const { store, factory } = setup({ number: 7, state: "merged", checks: "passing", failing: [] });
    const t = factory.createTask({ title: "Ship it" });
    store.mutateTask(t.id, (x) => ((x.status = "review"), (x.prUrl = "https://github.com/o/r/pull/7")));
    await factory.checkPrs();
    const after = store.getTask(t.id);
    expect(after.status).toBe("done");
    expect(after.pr).toMatchObject({ number: 7, state: "merged" });
    expect(after.log.some((e) => e.text === "Pull request #7 was merged.")).toBe(true);
  });

  it("sends failing checks back to the builder, then stops after a few tries", async () => {
    const { store, factory, prs } = setup(open("failing", ["test (ubuntu)"]));
    const t = factory.createTask({ title: "Fix CI" });
    store.mutateTask(t.id, (x) => ((x.status = "review"), (x.prUrl = "https://github.com/o/r/pull/7")));
    await factory.checkPrs();
    let after = store.getTask(t.id);
    expect(after.status).toBe("todo");
    expect(after.feedback).toMatch(/checks failed: test \(ubuntu\)/);
    expect(after.ciFixes).toBe(1);

    for (let i = 1; i < MAX_CI_FIXES + 1; i++) {
      store.mutateTask(t.id, (x) => (x.status = "review"));
      prs.status = open("pending");
      await factory.checkPrs();
      prs.status = open("failing", ["test (ubuntu)"]);
      await factory.checkPrs();
    }
    after = store.getTask(t.id);
    expect(after.status).toBe("review");
    expect(after.ciFixes).toBe(MAX_CI_FIXES);
    expect(after.log.at(-1)?.text).toMatch(/Over to you/);
  });

  it("merges a Done card's pull request once checks pass, only with auto-merge on", async () => {
    const { store, factory, prs } = setup(open("passing"));
    const t = factory.createTask({ title: "Merge me" });
    store.mutateTask(t.id, (x) => ((x.status = "done"), (x.prUrl = "https://github.com/o/r/pull/7")));
    await factory.checkPrs();
    expect(prs.merged).toEqual([]);
    expect(store.getTask(t.id).pr?.checks).toBe("passing");

    store.updateSettings({ autoMerge: true });
    await factory.checkPrs();
    expect(prs.merged).toEqual(["https://github.com/o/r/pull/7"]);
    expect(store.getTask(t.id).pr?.state).toBe("merged");
  });

  it("does not merge while checks are still running", async () => {
    const { store, factory, prs } = setup(open("pending"));
    store.updateSettings({ autoMerge: true });
    const t = factory.createTask({ title: "Wait" });
    store.mutateTask(t.id, (x) => ((x.status = "done"), (x.prUrl = "https://github.com/o/r/pull/7")));
    await factory.checkPrs();
    expect(prs.merged).toEqual([]);
  });
});
