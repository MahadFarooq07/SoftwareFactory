import { execFile } from "node:child_process";

/** An open GitHub issue that can become a card. */
export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
}

/** Lists a repository's open issues. The board uses the GitHub CLI; tests and demo mode pass their own. */
export interface IssueClient {
  list(repo: string, label?: string): Promise<Issue[]>;
}

export function parseIssues(json: string): Issue[] {
  const raw = JSON.parse(json) as Array<{ number?: number; title?: string; body?: string; url?: string }>;
  return raw
    .filter((i) => typeof i.number === "number" && i.title && i.url)
    .map((i) => ({ number: i.number!, title: i.title!.trim(), body: (i.body ?? "").trim(), url: i.url! }))
    .sort((a, b) => a.number - b.number);
}

export class GhIssueClient implements IssueClient {
  list(repo: string, label?: string): Promise<Issue[]> {
    const args = ["issue", "list", "--state", "open", "--limit", "50", "--json", "number,title,body,url", ...(label ? ["--label", label] : [])];
    return new Promise((resolve, reject) => {
      execFile("gh", args, { cwd: repo, timeout: 30_000, windowsHide: true, maxBuffer: 10_000_000 }, (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || err.message).trim().split("\n")[0]));
        else {
          try {
            resolve(parseIssues(stdout));
          } catch (e) {
            reject(e as Error);
          }
        }
      });
    });
  }
}

/** Pretend issues for demo mode. */
export class DemoIssueClient implements IssueClient {
  async list(): Promise<Issue[]> {
    return [
      { number: 12, title: "Signup button overlaps the footer on phones", body: "On a 390px wide screen the Continue button sits on top of the footer links.", url: "https://example.com/demo/issues/12" },
      { number: 15, title: "Add a pricing page", body: "Three plans side by side, stacked on phones.", url: "https://example.com/demo/issues/15" },
    ];
  }
}
