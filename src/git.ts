import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";

/** Run git without a shell. Resolves stdout, rejects with git's own message. */
export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", args, { cwd, windowsHide: true, maxBuffer: 10_000_000, env: env ? { ...process.env, ...env } : undefined }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout.trim());
    });
  });
}

export async function isRepo(dir: string): Promise<boolean> {
  try {
    return (await git(dir, ["rev-parse", "--is-inside-work-tree"])) === "true";
  } catch {
    return false;
  }
}

/** The repository's top folder, so a subfolder path works too. */
export async function repoRoot(dir: string): Promise<string> {
  return path.resolve(await git(dir, ["rev-parse", "--show-toplevel"]));
}

export async function currentBranch(repo: string): Promise<string> {
  try {
    return await git(repo, ["symbolic-ref", "--short", "HEAD"]);
  } catch {
    throw new Error("The repository is on a detached HEAD. Check out a branch, or set a base branch in Settings.");
  }
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function hasRemote(repo: string): Promise<boolean> {
  return (await git(repo, ["remote"])).length > 0;
}

const BRANCH = /^[\w.\-/]+$/;

export function checkBranchName(branch: string): string {
  if (!BRANCH.test(branch) || branch.includes("..") || branch.startsWith("-") || branch.endsWith("/") || branch.endsWith(".lock")) {
    throw new Error(`Bad branch name: ${branch}`);
  }
  return branch;
}

/**
 * Make `dir` a worktree of `repo` on `branch`. Creates the branch from `base` if it doesn't exist.
 * Does nothing if the worktree is already there.
 */
export async function ensureWorktree(repo: string, dir: string, branch: string, base: string): Promise<"created" | "existing"> {
  checkBranchName(branch);
  checkBranchName(base);
  if (existsSync(path.join(dir, ".git"))) return "existing";
  mkdirSync(path.dirname(dir), { recursive: true });
  await git(repo, ["worktree", "prune"]);
  if (await branchExists(repo, branch)) await git(repo, ["worktree", "add", dir, branch]);
  else await git(repo, ["worktree", "add", "-b", branch, dir, base]);
  return "created";
}

/** Remove a worktree folder, keeping its branch. Leaves it alone if it has uncommitted changes. */
export async function removeWorktree(repo: string, dir: string): Promise<boolean> {
  try {
    await git(repo, ["worktree", "remove", dir]);
    return true;
  } catch {
    return false;
  }
}
