import { execFile } from "node:child_process";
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
}
