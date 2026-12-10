import { describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { parseIssues, type Issue, type IssueClient } from "../src/issues.ts";
import { taskPrompt } from "../src/prompts.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

class FakeIssues implements IssueClient {
  calls: Array<{ repo: string; label?: string }> = [];
  constructor(public issues: Issue[]) {}
  async list(repo: string, label?: string) {
    this.calls.push({ repo, label });
    return this.issues;
  }
}

const issue = (number: number, title: string): Issue => ({ number, title, body: `Body of ${number}`, url: `https://github.com/o/r/issues/${number}` });

describe("GitHub issues", () => {
  it("parses gh issue list output", () => {
    expect(parseIssues(JSON.stringify([{ number: 9, title: " B ", body: null, url: "u9" }, { number: 3, title: "A", body: "x", url: "u3" }, { title: "no number" }]))).toEqual([
      { number: 3, title: "A", body: "x", url: "u3" },
      { number: 9, title: "B", body: "", url: "u9" },
    ]);
  });

  it("become cards once each, and the builder is told to close them", async () => {
    const store = Store.open(undefined, { ...settings, repoPath: "/repo", issueLabel: "agents" });
    const issues = new FakeIssues([issue(4, "Fix the footer"), issue(7, "Add pricing")]);
    const factory = new Factory(store, new FakeRunner(), undefined, { issues });
    const made = await factory.importIssues();
    expect(made.map((t) => t.title)).toEqual(["Fix the footer", "Add pricing"]);
    expect(issues.calls).toEqual([{ repo: "/repo", label: "agents" }]);
    expect(made[0]!.issue).toEqual({ number: 4, url: "https://github.com/o/r/issues/4" });
    expect(made[0]!.description).toContain("From GitHub issue #4");
    expect(await factory.importIssues()).toEqual([]);

    const prompt = taskPrompt(store.getTask(made[0]!.id), store.agents()[0]!, { boardTools: true });
    expect(prompt).toContain("Closes #4");
  });

  it("need a repository", async () => {
    const store = Store.open(undefined, { ...settings });
    const factory = new Factory(store, new FakeRunner(), undefined, { issues: new FakeIssues([]) });
    await expect(factory.importIssues()).rejects.toThrow(/Git repository/);
  });
});
