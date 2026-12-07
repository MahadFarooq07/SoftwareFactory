import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS, handle } from "../src/board-mcp.ts";
import { Factory } from "../src/factory.ts";
import { ClaudeCliRunner } from "../src/runner.ts";
import { startServer, type RunningServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { ControlledRunner, settings } from "./helpers.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
let running: RunningServer | undefined;
let factory: Factory | undefined;
afterEach(async () => {
  await factory?.stop();
  await running?.close();
  running = factory = undefined;
});

async function boardWithRun() {
  const webRoot = mkdtempSync(path.join(tmpdir(), "sf-web-"));
  writeFileSync(path.join(webRoot, "index.html"), "x");
  const store = Store.open(undefined, { ...settings });
  const runner = new ControlledRunner();
  factory = new Factory(store, runner, undefined, { mcpServer: { command: process.execPath, args: ["board-mcp.js"] } });
  running = await startServer({ factory, token: "t".repeat(32), webRoot, port: 0, version: "test", claude: { found: true, demo: false } });
  factory.start();
  const task = factory.createTask({ title: "Wire it up" });
  return { store, runner, task, token: factory.runToken(task.id)!, url: running.url };
}

describe("board MCP server", () => {
  it("answers initialize, ping and tools/list, and ignores notifications", async () => {
    const env = { url: "http://127.0.0.1:1", token: "x" };
    const init = await handle({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }, env);
    expect(init).toMatchObject({ id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } });
    expect(await handle({ jsonrpc: "2.0", method: "notifications/initialized" }, env)).toBeUndefined();
    expect(await handle({ jsonrpc: "2.0", id: 2, method: "ping" }, env)).toMatchObject({ result: {} });
    const list = (await handle({ jsonrpc: "2.0", id: 3, method: "tools/list" }, env)) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(await handle({ jsonrpc: "2.0", id: 4, method: "nope" }, env)).toMatchObject({ error: { code: -32601 } });
  });

  it("reports an unreachable board as a tool error, not a crash", async () => {
    const r = (await handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "board_view", arguments: {} } }, { url: "http://127.0.0.1:1", token: "x" })) as any;
    expect(r.result.isError).toBe(true);
    expect(r.result.content[0].text).toMatch(/Can't reach the board/);
  });

  it("gives the run an MCP config and pre-approves the board tools", async () => {
    const { runner } = await boardWithRun();
    const call = runner.calls[0]!;
    expect(call.mcpConfig).toMatch(/softwarefactory-mcp/);
    expect(call.prompt).toContain('through the "board" tools');
    const args = new ClaudeCliRunner({ bin: "claude" }).buildArgs({ permissionMode: "auto", mcpConfig: call.mcpConfig });
    expect(args.slice(-4)).toEqual(["--mcp-config", call.mcpConfig, "--allowedTools", "mcp__board"]);
  });

  it("works end to end: a real MCP process talks to the board over HTTP", async () => {
    const { store, task, token, url } = await boardWithRun();
    const child = spawn(process.execPath, ["--import", "tsx", path.join(here, "..", "src", "board-mcp.ts")], {
      env: { ...process.env, SOFTWAREFACTORY_URL: url, SOFTWAREFACTORY_RUN_TOKEN: token },
      stdio: ["pipe", "pipe", "inherit"],
    });
    const lines = createInterface({ input: child.stdout });
    const replies = new Map<number, any>();
    const waiters = new Map<number, (v: any) => void>();
    lines.on("line", (l) => {
      const m = JSON.parse(l);
      waiters.get(m.id)?.(m);
      replies.set(m.id, m);
    });
    const rpc = (id: number, method: string, params?: unknown) =>
      new Promise<any>((resolve) => {
        waiters.set(id, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    try {
      await rpc(1, "initialize", { protocolVersion: "2025-06-18" });
      const created = await rpc(2, "tools/call", { name: "card_create", arguments: { title: "Sub", description: "part" } });
      expect(created.result.isError).toBe(false);
      const id = JSON.parse(created.result.content[0].text).created;
      expect(store.getTask(id).parentId).toBe(task.id);
      const bad = await rpc(3, "tools/call", { name: "review_approve", arguments: { summary: "x" } });
      expect(bad.result).toMatchObject({ isError: true, content: [{ text: "Only a reviewer run can approve or request changes." }] });
    } finally {
      child.kill();
    }
  });

  it("keeps web pages out of the agent API", async () => {
    const { token, url } = await boardWithRun();
    const fromPage = await fetch(`${url}/api/agent`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ action: "board_view" }),
    });
    expect(fromPage.status).toBe(403);
    const noToken = await fetch(`${url}/api/agent`, { method: "POST", body: "{}" });
    expect(noToken.status).toBe(401);
    const ok = await fetch(`${url}/api/agent`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ action: "board_view" }) });
    expect((await ok.json()).result.you.agent).toBe("Ada");
  });
});
