import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { git } from "./git.js";
/** The branch that holds screenshots for pull requests, apart from the code. */
export const SHOTS_BRANCH = "softwarefactory-screenshots";
/** Owner, repository and number of a GitHub pull request URL. */
export function parsePrUrl(url) {
    const m = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url);
    return m ? { owner: m[1], repo: m[2], number: Number(m[3]) } : undefined;
}
const BOARD_AUTHOR = { GIT_AUTHOR_NAME: "SoftwareFactory", GIT_AUTHOR_EMAIL: "softwarefactory@localhost", GIT_COMMITTER_NAME: "SoftwareFactory", GIT_COMMITTER_EMAIL: "softwarefactory@localhost" };
/**
 * Commit images to the screenshots branch and push it, without touching any checkout:
 * the commit is built with a throwaway index. Returns the pushed commit.
 */
export async function pushShots(repo, cardId, shots, remote = "origin") {
    let parent;
    try {
        await git(repo, ["fetch", "--quiet", remote, `refs/heads/${SHOTS_BRANCH}`]);
        parent = await git(repo, ["rev-parse", "FETCH_HEAD"]);
    }
    catch {
        parent = undefined; // the branch doesn't exist yet
    }
    const dir = mkdtempSync(path.join(tmpdir(), "sf-index-"));
    const env = { ...BOARD_AUTHOR, GIT_INDEX_FILE: path.join(dir, "index") };
    try {
        if (parent)
            await git(repo, ["read-tree", parent], env);
        for (const s of shots) {
            const blob = await git(repo, ["hash-object", "-w", s.path]);
            await git(repo, ["update-index", "--add", "--cacheinfo", `100644,${blob},${cardId}/${s.name}`], env);
        }
        const tree = await git(repo, ["write-tree"], env);
        if (parent && (await git(repo, ["rev-parse", `${parent}^{tree}`])) === tree)
            return parent;
        const commit = await git(repo, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", `Screenshots for card ${cardId}`], env);
        await git(repo, ["push", "--quiet", remote, `${commit}:refs/heads/${SHOTS_BRANCH}`]);
        return commit;
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
/** The comment the board keeps on a pull request: every screenshot with its caption. */
export function shotsComment(owner, repo, commit, cardId, shots) {
    const lines = ["### Screenshots", "", `Taken by the agents while they built this (${shots.length}), so you can see it without running it.`, ""];
    for (const s of shots) {
        const url = `https://github.com/${owner}/${repo}/blob/${commit}/${cardId}/${s.name}?raw=true`;
        const caption = s.caption.replace(/[\r\n]+/g, " ").replace(/[[\]]/g, "");
        lines.push(`**${caption}**`, "", `<img src="${url}" alt="${caption.replace(/"/g, "&quot;")}" width="${/phone|390|mobile/i.test(caption) ? 320 : 720}">`, "");
    }
    return lines.join("\n");
}
const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);
/** Boil `gh pr view --json statusCheckRollup` down to one verdict and the names of what failed. */
export function summarizeChecks(rollup) {
    if (!rollup?.length)
        return { checks: "none", failing: [] };
    const failing = [];
    let pending = false;
    for (const c of rollup) {
        const result = (c.conclusion || c.state || "").toUpperCase();
        if (FAILED.has(result))
            failing.push(c.name || c.context || "check");
        else if ((c.status && c.status.toUpperCase() !== "COMPLETED") || result === "PENDING" || result === "EXPECTED" || !result)
            pending = true;
    }
    return { checks: failing.length ? "failing" : pending ? "pending" : "passing", failing };
}
export function parsePrView(json) {
    const raw = JSON.parse(json);
    const state = (raw.state ?? "").toUpperCase();
    return {
        number: raw.number,
        state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
        ...summarizeChecks(raw.statusCheckRollup),
    };
}
function gh(args, cwd) {
    return new Promise((resolve, reject) => {
        execFile("gh", args, { cwd, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
            if (err)
                reject(new Error((stderr || err.message).trim()));
            else
                resolve(stdout);
        });
    });
}
/** Pull requests through the GitHub CLI, signed in as the person running the board. */
export class GhPrClient {
    async view(url, cwd) {
        return parsePrView(await gh(["pr", "view", url, "--json", "number,state,statusCheckRollup"], cwd));
    }
    async merge(url, cwd) {
        await gh(["pr", "merge", url, "--squash", "--delete-branch"], cwd);
    }
    async postShots(url, repo, cardId, shots, commentId) {
        const pr = parsePrUrl(url);
        if (!pr)
            throw new Error("Only GitHub pull requests can show screenshots");
        const commit = await pushShots(repo, cardId, shots);
        const body = shotsComment(pr.owner, pr.repo, commit, cardId, shots);
        if (commentId) {
            try {
                await gh(["api", "-X", "PATCH", `repos/${pr.owner}/${pr.repo}/issues/comments/${commentId}`, "-f", `body=${body}`], repo);
                return commentId;
            }
            catch {
                /* deleted: post a new one */
            }
        }
        return Number((await gh(["api", `repos/${pr.owner}/${pr.repo}/issues/${pr.number}/comments`, "-f", `body=${body}`, "--jq", ".id"], repo)).trim());
    }
}
/** Pretend pull requests for demo mode: checks run for a moment, then pass. Merging just marks them merged. */
export class DemoPrClient {
    seen = new Map();
    merged = new Set();
    async view(url) {
        const n = (this.seen.get(url) ?? 0) + 1;
        this.seen.set(url, n);
        const number = Number(/(\d+)$/.exec(url)?.[1]) || undefined;
        if (this.merged.has(url))
            return { number, state: "merged", checks: "passing", failing: [] };
        return { number, state: "open", checks: n < 2 ? "pending" : "passing", failing: [] };
    }
    async merge(url) {
        this.merged.add(url);
    }
    async postShots(_url, _repo, _cardId, _shots, commentId) {
        return commentId ?? 1;
    }
}
