import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentRunner, RunOptions, RunResult } from "./runner.ts";

/**
 * A pretend agent for trying the board without Claude Code: it narrates a few steps,
 * writes a NOTES.md into the task folder and finishes. Started with `--demo`.
 */
export class DemoRunner implements AgentRunner {
  constructor(private readonly stepMs = 1200) {}

  run(opts: RunOptions): Promise<RunResult> {
    const title = /# Task: (.*)/.exec(opts.prompt)?.[1] ?? "the task";
    const steps: Array<() => void> = [
      () => opts.onEvent({ type: "session", sessionId: opts.sessionId ?? `demo-${Date.now().toString(36)}` }),
      () => opts.onEvent({ type: "text", text: `Reading the task: ${title}` }),
      () => opts.onEvent({ type: "tool", text: "Write: NOTES.md" }),
      () => {
        mkdirSync(opts.cwd, { recursive: true });
        writeFileSync(path.join(opts.cwd, "NOTES.md"), `# ${title}\n\nDemo run at ${new Date().toISOString()}.\n`);
      },
      () => opts.onEvent({ type: "tool", text: "Bash: npm test" }),
      () => opts.onEvent({ type: "text", text: "All tests pass." }),
    ];
    return new Promise((resolve) => {
      let i = 0;
      const timer = setInterval(() => {
        if (i < steps.length) return steps[i++]!();
        clearInterval(timer);
        resolve({ ok: true, summary: `Demo finished "${title}". This was a pretend run: start without --demo to use Claude Code.`, costUsd: 0 });
      }, this.stepMs);
      opts.signal.addEventListener("abort", () => {
        clearInterval(timer);
        resolve({ ok: false, cancelled: true, summary: "Cancelled." });
      });
    });
  }
}
