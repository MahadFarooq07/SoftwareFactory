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

describe("screenshots on pull requests", () => {
  it("are committed to their own branch on the remote, leaving the checkout alone", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { pushShots, SHOTS_BRANCH } = await import("../src/prs.ts");
    const g = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    const root = mkdtempSync(path.join(tmpdir(), "sf-prshots-"));
    const remote = path.join(root, "remote.git");
    const repo = path.join(root, "repo");
    g(root, "init", "--quiet", "--bare", remote);
    g(root, "init", "--quiet", repo);
    g(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--quiet", "--allow-empty", "-m", "start");
    g(repo, "remote", "add", "origin", remote);
    const img = path.join(root, "a.png");
    writeFileSync(img, "png bytes");
    const head = g(repo, "rev-parse", "HEAD");

    const first = await pushShots(repo, "card1", [{ path: img, name: "a.png", caption: "A" }]);
    expect(g(remote, "rev-parse", SHOTS_BRANCH)).toBe(first);
    expect(g(remote, "ls-tree", "-r", "--name-only", SHOTS_BRANCH)).toBe("card1/a.png");
    expect(g(repo, "rev-parse", "HEAD")).toBe(head);
    expect(g(repo, "status", "--porcelain")).toBe("");

    writeFileSync(path.join(root, "b.png"), "more bytes");
    const second = await pushShots(repo, "card2", [{ path: path.join(root, "b.png"), name: "b.png", caption: "B" }]);
    expect(g(remote, "ls-tree", "-r", "--name-only", SHOTS_BRANCH).split("\n")).toEqual(["card1/a.png", "card2/b.png"]);
    expect(g(remote, "rev-parse", `${SHOTS_BRANCH}~1`)).toBe(first);
    // Nothing new: no new commit.
    expect(await pushShots(repo, "card2", [{ path: path.join(root, "b.png"), name: "b.png", caption: "B" }])).toBe(second);
  });

  it("are shown in one comment with their captions", async () => {
    const { shotsComment, parsePrUrl } = await import("../src/prs.ts");
    expect(parsePrUrl("https://github.com/acme/shop/pull/12")).toEqual({ owner: "acme", repo: "shop", number: 12 });
    expect(parsePrUrl("https://example.com/demo/pull/1")).toBeUndefined();
    const body = shotsComment("acme", "shop", "abc123", "card1", [
      { path: "/x/a.png", name: "a.png", caption: "Signup page, on a laptop" },
      { path: "/x/b.png", name: "b.png", caption: "Signup page, on a phone" },
    ]);
    expect(body).toContain("**Signup page, on a laptop**");
    expect(body).toContain('src="https://github.com/acme/shop/blob/abc123/card1/a.png?raw=true"');
    expect(body).toContain('width="320"');
  });

  it("are posted once per new screenshot, then the same comment is updated", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { ShotStore } = await import("../src/shots.ts");
    const { Canvas } = await import("../src/png.ts");
    const posts: Array<{ count: number; commentId?: number }> = [];
    const prs: PrClient = {
      view: async () => open("pending"),
      merge: async () => undefined,
      postShots: async (_u, _r, _c, shots, commentId) => {
        posts.push({ count: shots.length, commentId });
        return 42;
      },
    };
    const store = Store.open(undefined, { ...settings });
    const shots = new ShotStore(mkdtempSync(path.join(tmpdir(), "sf-s-")));
    const factory = new Factory(store, new FakeRunner(), undefined, { prs, shots });
    const t = factory.createTask({ title: "Signup page" });
    const add = () => {
      const saved = shots.save(t.id, new Canvas(4, 4).png());
      store.mutateTask(t.id, (x) => (x.shots = [...(x.shots ?? []), { id: saved.file, file: saved.file, caption: "Signup", at: new Date().toISOString() }]));
    };
    store.mutateTask(t.id, (x) => ((x.status = "review"), (x.prUrl = "https://github.com/o/r/pull/7"), (x.repo = "/repo")));
    add();
    await factory.checkPrs();
    await factory.checkPrs();
    add();
    await factory.checkPrs();
    expect(posts).toEqual([{ count: 1, commentId: undefined }, { count: 2, commentId: 42 }]);
    expect(store.getTask(t.id).prShots).toEqual({ commentId: 42, count: 2 });
  });
});

describe("people's feedback on pull requests", () => {
  it("reads reviews, comments and line comments, and knows thanks from work", async () => {
    const { parsePrView, actionable } = await import("../src/prs.ts");
    const s = parsePrView(
      JSON.stringify({
        number: 4,
        state: "OPEN",
        mergeable: "CONFLICTING",
        reviews: [{ id: "R1", author: { login: "ana" }, body: "", state: "CHANGES_REQUESTED", submittedAt: "2026-01-02T00:00:00Z" }],
        comments: [{ id: "IC_x", url: "https://github.com/o/r/pull/4#issuecomment-991", author: { login: "bo" }, body: "LGTM!", createdAt: "2026-01-01T00:00:00Z" }],
      }),
      [{ id: 55, user: { login: "cy" }, body: "Use a constant here", path: "src/a.ts", line: 12, created_at: "2026-01-03T00:00:00Z" }],
    );
    expect(s.conflict).toBe(true);
    expect(s.feedback!.map((f) => [f.kind, f.id, f.author])).toEqual([
      ["comment", "991", "bo"],
      ["review", "R1", "ana"],
      ["line", "55", "cy"],
    ]);
    expect(s.feedback!.map(actionable)).toEqual([false, true, true]);
  });

  function withFeedback(status: PrStatus) {
    const store = Store.open(undefined, { ...settings });
    const prs = new FakePrs(status);
    const factory = new Factory(store, new FakeRunner(), undefined, { prs });
    const t = factory.createTask({ title: "Signup page" });
    store.mutateTask(t.id, (x) => {
      x.status = "review";
      x.sessionId = "s1";
      x.base = "main";
      x.prUrl = "https://github.com/o/r/pull/7";
      x.prSeenAt = "2026-01-01T00:00:00Z";
      x.prShots = { commentId: 900, count: 2 };
    });
    return { store, factory, prs, t };
  }

  it("sends new comments back to the builder, ignoring thanks and the board's own screenshots comment", async () => {
    const { store, factory, t } = withFeedback({
      ...open("passing"),
      feedback: [
        { id: "1", author: "ana", body: "Old note", at: "2025-12-31T00:00:00Z", kind: "comment" },
        { id: "900", author: "me", body: "### Screenshots", at: "2026-01-02T00:00:00Z", kind: "comment" },
        { id: "2", author: "bo", body: "Thanks!", at: "2026-01-02T00:00:00Z", kind: "comment" },
        { id: "3", author: "cy", body: "The button overlaps the footer on phones", path: "web/signup.css", line: 40, at: "2026-01-03T00:00:00Z", kind: "line" },
      ],
    });
    await factory.checkPrs();
    const after = store.getTask(t.id);
    expect(after.status).toBe("todo");
    expect(after.feedback).toContain("@cy on web/signup.css line 40: The button overlaps the footer on phones");
    expect(after.feedback).not.toContain("Old note");
    expect(after.feedback).not.toContain("Screenshots");
    expect(after.feedback).not.toContain("Thanks");
    expect(after.prSeenAt).toBe("2026-01-03T00:00:00Z");

    // Seen: nothing new, nothing happens.
    store.mutateTask(t.id, (x) => ((x.status = "review"), (x.feedback = undefined)));
    await factory.checkPrs();
    expect(store.getTask(t.id).status).toBe("review");
  });

  it("sends merge conflicts back once", async () => {
    const { store, factory, prs, t } = withFeedback({ ...open("passing"), conflict: true, feedback: [] });
    await factory.checkPrs();
    expect(store.getTask(t.id).status).toBe("todo");
    expect(store.getTask(t.id).feedback).toContain("git merge origin/main");
    store.mutateTask(t.id, (x) => ((x.status = "review"), (x.feedback = undefined)));
    await factory.checkPrs();
    expect(store.getTask(t.id).status).toBe("review");
    prs.status = { ...open("passing"), feedback: [] };
    await factory.checkPrs();
    expect(store.getTask(t.id).prConflictSent).toBeUndefined();
  });

  it("starts listening from the first look when it doesn't know when the PR was opened", async () => {
    const { store, factory, t } = withFeedback({ ...open("passing"), feedback: [{ id: "1", author: "ana", body: "Please rename this", at: "2026-01-05T00:00:00Z", kind: "comment" }] });
    store.mutateTask(t.id, (x) => (x.prSeenAt = undefined));
    await factory.checkPrs();
    expect(store.getTask(t.id).status).toBe("review");
    expect(store.getTask(t.id).prSeenAt).toBeDefined();
  });
});
