import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chooseCommand, detectCommands, runCommand } from "../src/checks.ts";
import { Factory, MAX_CHECK_FIXES } from "../src/factory.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

const dir = (files: Record<string, string>) => {
  const d = mkdtempSync(path.join(tmpdir(), "sf-detect-"));
  for (const [f, body] of Object.entries(files)) writeFileSync(path.join(d, f), body);
  return d;
};

describe("finding a project's commands", () => {
  it("knows the common setups", () => {
    expect(detectCommands(dir({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }), "package-lock.json": "{}" }))).toEqual({ setup: "npm ci", check: "npm test" });
    expect(detectCommands(dir({ "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) }))).toEqual({ setup: "npm install", check: undefined });
    expect(detectCommands(dir({ "package.json": JSON.stringify({ scripts: { test: "jest" } }), "pnpm-lock.yaml": "" }))).toEqual({ setup: "pnpm install", check: "pnpm test" });
    expect(detectCommands(dir({ "Cargo.toml": "" }))).toEqual({ check: "cargo test" });
    expect(detectCommands(dir({ "go.mod": "" }))).toEqual({ check: "go test ./..." });
    expect(detectCommands(dir({ "pyproject.toml": "[tool.pytest.ini_options]" })).check).toMatch(/-m pytest/);
    expect(detectCommands(dir({ Makefile: "build:\n\tcc x.c\ntest: build\n\t./t\n" }))).toEqual({ check: "make test" });
    expect(detectCommands(dir({ "README.md": "hi" }))).toEqual({});
    expect(detectCommands(path.join(tmpdir(), "does-not-exist-sf"))).toEqual({});
  });

  it("lets Settings override or turn them off", () => {
    expect(chooseCommand(undefined, "npm test")).toBe("npm test");
    expect(chooseCommand("  ", "npm test")).toBe("npm test");
    expect(chooseCommand("npm run test:unit", "npm test")).toBe("npm run test:unit");
    expect(chooseCommand("none", "npm test")).toBeUndefined();
  });

  it("runs a command and keeps its output", async () => {
    const d = dir({ "ok.js": "console.log('all good')", "bad.js": "console.error('boom'); process.exit(3)", "slow.js": "setTimeout(() => {}, 20000)" });
    const ok = await runCommand("node ok.js", d);
    expect(ok).toMatchObject({ ok: true, code: 0 });
    expect(ok.output).toBe("all good");
    const bad = await runCommand("node bad.js", d);
    expect(bad).toMatchObject({ ok: false, code: 3 });
    expect(bad.output).toContain("boom");
    const slow = await runCommand("node slow.js", d, { timeoutMs: 300 });
    expect(slow).toMatchObject({ ok: false, timedOut: true });
  }, 30_000);
});

describe("the board running the tests after a build", () => {
  function setup(testScript: (attempt: number) => string) {
    const root = mkdtempSync(path.join(tmpdir(), "sf-checks-"));
    const store = Store.open(undefined, { ...settings, workspaceRoot: root, checkCommand: "node check.js" });
    store.removeAgent("agent-3"); // no reviewer: cards stop in Review
    let attempt = 0;
    const runner = new FakeRunner((o) => {
      mkdirSync(o.cwd, { recursive: true });
      writeFileSync(path.join(o.cwd, "check.js"), testScript(attempt++));
      return { ok: true, summary: "Built it.", sessionId: "s1" };
    });
    const factory = new Factory(store, runner);
    return { store, factory, runner };
  }

  it("sends a card back to its builder with the output when the tests fail, then on to review once they pass", async () => {
    const { store, factory, runner } = setup((n) => (n === 0 ? "console.log('expected 2, got 3'); process.exit(1)" : "console.log('8 passed')"));
    factory.start();
    const t = factory.createTask({ title: "Add a calculator" });
    await factory.idle();
    const after = store.getTask(t.id);
    expect(runner.calls).toHaveLength(2);
    expect(runner.calls[1]!.prompt).toContain("node check.js");
    expect(runner.calls[1]!.prompt).toContain("expected 2, got 3");
    expect(runner.calls[1]!.sessionId).toBe("s1");
    expect(after.status).toBe("review");
    expect(after.checks).toMatchObject({ command: "node check.js", state: "passed" });
    expect(after.checkFixes).toBe(0);
    expect(after.log.map((l) => l.text)).toContain("Sent back to the builder to make the tests pass.");
    await factory.stop();
  });

  it("goes to review with the failure shown after a couple of tries", async () => {
    const { store, factory, runner } = setup(() => "process.exit(1)");
    factory.start();
    const t = factory.createTask({ title: "Hard thing" });
    await factory.idle();
    expect(runner.calls).toHaveLength(MAX_CHECK_FIXES + 1);
    expect(store.getTask(t.id)).toMatchObject({ status: "review", checks: { state: "failed" } });
    await factory.stop();
  });

  it("skips the tests when Settings say none", async () => {
    const { store, factory, runner } = setup(() => "process.exit(1)");
    store.updateSettings({ checkCommand: "none" });
    factory.start();
    const t = factory.createTask({ title: "No tests" });
    await factory.idle();
    expect(runner.calls).toHaveLength(1);
    expect(store.getTask(t.id).checks).toBeUndefined();
    await factory.stop();
  });
});
