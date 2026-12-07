import { execFile } from "node:child_process";

/** How a pull request's checks stand overall. */
export type Checks = "none" | "pending" | "passing" | "failing";

export interface PrStatus {
  number?: number;
  state: "open" | "merged" | "closed";
  checks: Checks;
  /** Names of the checks that failed. */
  failing: string[];
}

/** Reads and merges pull requests. The board uses the GitHub CLI; tests and demo mode pass their own. */
export interface PrClient {
  view(url: string, cwd?: string): Promise<PrStatus>;
  merge(url: string, cwd?: string): Promise<void>;
}

interface RollupItem {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
}

const FAILED = new Set(["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"]);

/** Boil `gh pr view --json statusCheckRollup` down to one verdict and the names of what failed. */
export function summarizeChecks(rollup: RollupItem[] | null | undefined): { checks: Checks; failing: string[] } {
  if (!rollup?.length) return { checks: "none", failing: [] };
  const failing: string[] = [];
  let pending = false;
  for (const c of rollup) {
    const result = (c.conclusion || c.state || "").toUpperCase();
    if (FAILED.has(result)) failing.push(c.name || c.context || "check");
    else if ((c.status && c.status.toUpperCase() !== "COMPLETED") || result === "PENDING" || result === "EXPECTED" || !result) pending = true;
  }
  return { checks: failing.length ? "failing" : pending ? "pending" : "passing", failing };
}

export function parsePrView(json: string): PrStatus {
  const raw = JSON.parse(json) as { number?: number; state?: string; statusCheckRollup?: RollupItem[] };
  const state = (raw.state ?? "").toUpperCase();
  return {
    number: raw.number,
    state: state === "MERGED" ? "merged" : state === "CLOSED" ? "closed" : "open",
    ...summarizeChecks(raw.statusCheckRollup),
  };
}

function gh(args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("gh", args, { cwd, timeout: 30_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

/** Pull requests through the GitHub CLI, signed in as the person running the board. */
export class GhPrClient implements PrClient {
  async view(url: string, cwd?: string): Promise<PrStatus> {
    return parsePrView(await gh(["pr", "view", url, "--json", "number,state,statusCheckRollup"], cwd));
  }

  async merge(url: string, cwd?: string): Promise<void> {
    await gh(["pr", "merge", url, "--squash", "--delete-branch"], cwd);
  }
}

/** Pretend pull requests for demo mode: checks run for a moment, then pass. Merging just marks them merged. */
export class DemoPrClient implements PrClient {
  private seen = new Map<string, number>();
  private merged = new Set<string>();

  async view(url: string): Promise<PrStatus> {
    const n = (this.seen.get(url) ?? 0) + 1;
    this.seen.set(url, n);
    const number = Number(/(\d+)$/.exec(url)?.[1]) || undefined;
    if (this.merged.has(url)) return { number, state: "merged", checks: "passing", failing: [] };
    return { number, state: "open", checks: n < 2 ? "pending" : "passing", failing: [] };
  }

  async merge(url: string): Promise<void> {
    this.merged.add(url);
  }
}
