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
      prompt: "rules\n\n# Task: Make tea",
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
