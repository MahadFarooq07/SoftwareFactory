import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ClaudeCliRunner, clip, describeTool, parseStreamLine, type RunEvent } from "../src/runner.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

/** The fake CLI, wrapped in a .cmd on Windows the way npm wraps the real one. */
function fakeBin(): string {
  const script = path.join(here, "fixtures", "fake-claude.mjs");
  if (process.platform !== "win32") return script;
  const dir = mkdtempSync(path.join(tmpdir(), "sf-bin-"));
  const cmd = path.join(dir, "claude.cmd");
  writeFileSync(cmd, `@node "${script}" %*\r\n`);
  return cmd;
}

describe("parseStreamLine", () => {
  it("reads thinking and tool output, so the card shows them", () => {
    const thinking = { type: "assistant", message: { content: [{ type: "thinking", thinking: " Plan first. " }, { type: "text", text: "Hi" }] } };
    expect(parseStreamLine(JSON.stringify(thinking)).events).toEqual([
      { type: "thinking", text: "Plan first." },
      { type: "text", text: "Hi" },
    ]);
    const results = {
      type: "user",
      message: {
        content: [
          { type: "tool_result", content: "ok\n" },
          { type: "tool_result", content: [{ type: "text", text: "boom" }], is_error: true },
          { type: "text", text: "not a result" },
        ],
      },
    };
    expect(parseStreamLine(JSON.stringify(results)).events).toEqual([
      { type: "output", text: "ok" },
      { type: "output", text: "boom", error: true },
    ]);
  });

  it("cuts long output in the middle", () => {
    const long = "a".repeat(3000) + "b".repeat(3000);
    const out = clip(long, 100);
    expect(out.startsWith("a".repeat(50))).toBe(true);
    expect(out.endsWith("b".repeat(50))).toBe(true);
    expect(out).toContain("5900 characters cut");
  });

  it("reads the session id from the init line", () => {
    expect(parseStreamLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s" })).events).toEqual([
      { type: "session", sessionId: "s" },
    ]);
  });

  it("turns assistant text and tool calls into log events", () => {
    const line = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: " Hello " },
          { type: "tool_use", name: "Bash", input: { command: "npm   test", description: "" } },
        ],
      },
    });
    expect(parseStreamLine(line).events).toEqual([
      { type: "text", text: "Hello" },
      { type: "tool", text: "Bash: npm test" },
    ]);
  });

  it("reads the final result", () => {
    const ok = parseStreamLine(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done", session_id: "s", total_cost_usd: 0.5 }),
    );
    expect(ok.result).toEqual({ ok: true, summary: "Done", sessionId: "s", costUsd: 0.5 });
    const bad = parseStreamLine(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));
    expect(bad.result).toMatchObject({ ok: false, summary: "Run ended: error_max_turns" });
  });

  it("passes non-JSON lines through as stderr and ignores blank ones", () => {
    expect(parseStreamLine("oops").events).toEqual([{ type: "stderr", text: "oops" }]);
    expect(parseStreamLine("  ").events).toEqual([]);
  });
});

describe("describeTool", () => {
  it("prefers the description, then the command or path", () => {
    expect(describeTool("Bash", { command: "ls", description: "List files" })).toBe("Bash: List files");
    expect(describeTool("Read", { file_path: "/a/b.ts" })).toBe("Read: /a/b.ts");
    expect(describeTool("TodoWrite", {})).toBe("TodoWrite");
  });
});

describe("ClaudeCliRunner", () => {
  it("builds headless stream-json arguments", () => {
    const r = new ClaudeCliRunner({ bin: "claude" });
    expect(r.buildArgs({ permissionMode: "acceptEdits", model: "opus", sessionId: "abc-123" })).toEqual([
      "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--model", "opus", "--resume", "abc-123",
    ]);
  });

  it("turns off the tools an agent isn't allowed to use", () => {
    const r = new ClaudeCliRunner({ bin: "claude" });
    expect(r.buildArgs({ permissionMode: "auto", disallowedTools: ["Bash", "WebFetch"] }).slice(-2)).toEqual(["--disallowedTools", "Bash,WebFetch"]);
  });

  it("refuses arguments that could reach a shell", () => {
    const r = new ClaudeCliRunner({ bin: "claude" });
    expect(() => r.buildArgs({ permissionMode: "acceptEdits", model: "opus & calc" })).toThrow(/Unsafe/);
  });

  it("lets the person message the agent while it works", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sf-run-"));
    const events: RunEvent[] = [];
    let send: ((text: string) => boolean) | undefined;
    const result = await new ClaudeCliRunner({ bin: fakeBin(), quietMs: 300 }).run({
      prompt: "Build a thing WAIT_FOR_MESSAGE",
      cwd,
      permissionMode: "acceptEdits",
      signal: new AbortController().signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "tool") send?.("Use port 3000 please");
      },
      attachInput: (s) => (send = s),
    });
    expect(result).toMatchObject({ ok: true, summary: "Done, and noted: Use port 3000 please" });
    expect(events).toContainEqual({ type: "text", text: "Heard: Use port 3000 please" });
    expect(JSON.parse(readFileSync(path.join(cwd, "fake-claude-call.json"), "utf8")).messages).toEqual(["Build a thing WAIT_FOR_MESSAGE", "Use port 3000 please"]);
    expect(send!("too late")).toBe(false);
  });

  it("runs the CLI in the task folder, streams events and returns the result", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sf-run-"));
    const events: RunEvent[] = [];
    process.env.ANTHROPIC_API_KEY = "sk-test-should-not-leak";
    try {
      const result = await new ClaudeCliRunner({ bin: fakeBin() }).run({
        prompt: "Build a thing",
        cwd,
        permissionMode: "acceptEdits",
        signal: new AbortController().signal,
        onEvent: (e) => events.push(e),
      });
      expect(result).toEqual({ ok: true, summary: "Wrote hello.txt", sessionId: "fake-session", costUsd: 0.01 });
      expect(events).toEqual([
        { type: "session", sessionId: "fake-session" },
        { type: "text", text: "Working on it" },
        { type: "tool", text: "Write: hello.txt" },
      ]);
      const call = JSON.parse(readFileSync(path.join(cwd, "fake-claude-call.json"), "utf8"));
      expect(call.prompt).toBe("Build a thing");
      expect(call.hasApiKey).toBe(false); // runs use the subscription login, not an API key
      expect(readFileSync(path.join(cwd, "hello.txt"), "utf8")).toBe("hi\n");
    } finally {
      delete process.env.ANTHROPIC_API_KEY;
    }
  });

  it("reports a crash with the end of stderr", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sf-run-"));
    const result = await new ClaudeCliRunner({ bin: fakeBin() }).run({
      prompt: "FAIL_HARD",
      cwd,
      permissionMode: "acceptEdits",
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.summary).toMatch(/exited with code 3/);
    expect(result.summary).toMatch(/something broke/);
  });

  it("cancels a running CLI", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "sf-run-"));
    const controller = new AbortController();
    const pending = new ClaudeCliRunner({ bin: fakeBin() }).run({
      prompt: "SLOW",
      cwd,
      permissionMode: "acceptEdits",
      signal: controller.signal,
      onEvent: (e) => {
        if (e.type === "tool") controller.abort();
      },
    });
    const result = await pending;
    expect(result).toMatchObject({ ok: false, cancelled: true, sessionId: "fake-session" });
  });

  it("explains how to install Claude Code when the CLI is missing", async () => {
    if (process.platform === "win32") return; // cmd.exe reports this as exit code 1 instead
    const result = await new ClaudeCliRunner({ bin: "definitely-not-claude-xyz" }).run({
      prompt: "x",
      cwd: mkdtempSync(path.join(tmpdir(), "sf-run-")),
      permissionMode: "acceptEdits",
      signal: new AbortController().signal,
      onEvent: () => {},
    });
    expect(result.summary).toMatch(/npm install -g @anthropic-ai\/claude-code/);
  });
});
