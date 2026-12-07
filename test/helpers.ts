import type { AgentRunner, RunOptions, RunResult } from "../src/runner.ts";

export type Script = (opts: RunOptions) => Promise<RunResult> | RunResult;

/** A runner that follows a script instead of calling Claude. Records every call. */
export class FakeRunner implements AgentRunner {
  calls: RunOptions[] = [];
  constructor(private script: Script = () => ({ ok: true, summary: "Built it.", sessionId: "sess-1" })) {}

  run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    return Promise.resolve(this.script(opts));
  }
}

/** A runner whose runs only finish when the test says so (or when cancelled). */
export class ControlledRunner implements AgentRunner {
  calls: RunOptions[] = [];
  private pending: Array<(r: RunResult) => void> = [];

  run(opts: RunOptions): Promise<RunResult> {
    this.calls.push(opts);
    return new Promise((resolve) => {
      this.pending.push(resolve);
      opts.signal.addEventListener("abort", () => {
        this.pending = this.pending.filter((r) => r !== resolve);
        resolve({ ok: false, cancelled: true, summary: "Cancelled." });
      });
    });
  }

  finishNext(result: RunResult = { ok: true, summary: "Done." }): void {
    const next = this.pending.shift();
    if (!next) throw new Error("No run in progress");
    next(result);
  }
}

export const settings = { workspaceRoot: "/tmp/sf-test", permissionMode: "acceptEdits" as const, autoApprove: false };
