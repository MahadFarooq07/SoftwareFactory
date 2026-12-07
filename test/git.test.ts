import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { branchExists, checkBranchName, currentBranch, ensureWorktree, isRepo, removeWorktree, repoRoot } from "../src/git.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

let dir: string;
let repo: string;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "sf-git-"));
  repo = path.join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  sh(repo, "config", "user.name", "Test");
  sh(repo, "config", "user.email", "test@example.com");
  writeFileSync(path.join(repo, "README.md"), "hi\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "init");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("git helpers", () => {
  it("find the repository and its branch", async () => {
    expect(await isRepo(repo)).toBe(true);
    expect(await isRepo(dir)).toBe(false);
    expect(await repoRoot(repo)).toBe(path.resolve(sh(repo, "rev-parse", "--show-toplevel")));
    expect(await currentBranch(repo)).toBe("main");
  });

  it("make a worktree on a new branch, reuse it, and remove it", async () => {
    const wt = path.join(dir, "wt");
    expect(await ensureWorktree(repo, wt, "sf/one", "main")).toBe("created");
    expect(await branchExists(repo, "sf/one")).toBe(true);
    expect(sh(wt, "rev-parse", "--abbrev-ref", "HEAD")).toBe("sf/one");
    expect(await ensureWorktree(repo, wt, "sf/one", "main")).toBe("existing");

    writeFileSync(path.join(wt, "dirty.txt"), "x");
    expect(await removeWorktree(repo, wt)).toBe(false); // uncommitted work is left alone
    rmSync(path.join(wt, "dirty.txt"));
    expect(await removeWorktree(repo, wt)).toBe(true);
    expect(existsSync(wt)).toBe(false);
    expect(await branchExists(repo, "sf/one")).toBe(true);
  });

  it("refuse branch names that git or a shell would misread", () => {
    expect(checkBranchName("sf/ok-1")).toBe("sf/ok-1");
    for (const bad of ["-x", "a..b", "a b", "a;rm", "a/", "x.lock"]) expect(() => checkBranchName(bad)).toThrow();
  });
});

describe("cards in a git repository", () => {
  it("each get their own branch and worktree, and subtasks branch from their parent", async () => {
    const store = Store.open(undefined, { ...settings, workspaceRoot: path.join(dir, "cards"), repoPath: repo, baseBranch: "main" });
    let factory!: Factory;
    let child = "";
    const runner = new FakeRunner(async (o) => {
      await new Promise((r) => setTimeout(r, 0));
      const card = /# Card (\w+):/.exec(o.prompt)?.[1];
      const task = store.tasks().find((t) => t.id === card)!;
      // The run happens inside the card's worktree, on its branch.
      expect(sh(o.cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe(task.branch);
      if (!task.parentId && !child) {
        const token = factory.runToken(task.id)!;
        const made = factory.agentAction(token, "card_create", { title: "Add a page" }) as { created: string };
        child = made.created;
      }
      return { ok: true, summary: `Built ${card}.` };
    });
    factory = new Factory(store, runner);
    factory.start();
    const parent = factory.createTask({ title: "Make a site" });
    await factory.idle();

    const p = store.getTask(parent.id);
    const c = store.getTask(child);
    expect(p).toMatchObject({ repo, base: "main", branch: `sf/make-a-site-${parent.id}` });
    expect(c).toMatchObject({ repo, base: p.branch, parentId: p.id });
    expect(c.workspace).not.toBe(p.workspace);
    expect(await branchExists(repo, c.branch!)).toBe(true);

    const prompt = runner.calls.find((o) => o.prompt.includes(`# Card ${parent.id}:`))!.prompt;
    expect(prompt).toContain(p.branch);
    expect(prompt).toContain("gh pr create");
    const sub = runner.calls.find((o) => o.prompt.includes(`# Card ${child}:`))!.prompt;
    expect(sub).toContain(c.branch);
  });

  it("fail a card cleanly when its worktree can't be made", async () => {
    const store = Store.open(undefined, { ...settings, workspaceRoot: path.join(dir, "cards"), repoPath: repo, baseBranch: "no-such-branch" });
    const runner = new FakeRunner();
    const factory = new Factory(store, runner);
    factory.start();
    const t = factory.createTask({ title: "Broken" });
    await factory.idle();
    expect(runner.calls).toHaveLength(0);
    expect(store.getTask(t.id).runs.at(-1)?.outcome).toBe("error");
    expect(store.getTask(t.id).log.at(-1)?.text).toContain("git worktree");
  });
});
