import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { formatEvent, inviteSocket } from "../src/agent-terminal.ts";
import { Factory } from "../src/factory.ts";
import { startServer, type RunningServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { TerminalHub, type ToTerminal } from "../src/terminals.ts";
import { FakeRunner, settings } from "./helpers.ts";

let running: RunningServer | undefined;
let factory: Factory | undefined;
afterEach(async () => {
  await factory?.stop();
  await running?.close();
  running = factory = undefined;
});

async function boot() {
  const webRoot = mkdtempSync(path.join(tmpdir(), "sf-web-"));
  writeFileSync(path.join(webRoot, "index.html"), "<h1>board</h1>");
  const store = Store.open(undefined, { ...settings });
  store.removeAgent("agent-2");
  store.removeAgent("agent-3");
  const local = new FakeRunner(() => ({ ok: true, summary: "Ran in the board." }));
  factory = new Factory(store, local, undefined, { terminals: new TerminalHub() });
  running = await startServer({ factory, token: "t".repeat(32), webRoot, port: 0, version: "test", claude: { found: true, demo: false } });
  factory.start();
  return { store, local, factory };
}

/** A pretend agent terminal: answers each run with a thought, takes one message, and finishes. */
function terminal(url: string, headers: Record<string, string> = {}) {
  const ws = new WebSocket(inviteSocket(url), { headers });
  const got: ToTerminal[] = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString()) as ToTerminal;
    got.push(m);
    if (m.type === "run") {
      ws.send(JSON.stringify({ type: "event", runId: m.runId, event: { type: "thinking", text: "In my own terminal." } }));
      ws.send(JSON.stringify({ type: "inputReady", runId: m.runId }));
    }
    if (m.type === "input") ws.send(JSON.stringify({ type: "result", runId: m.runId, result: { ok: true, summary: `Ran in the terminal, heard ${m.text}` } }));
  });
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_q, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return { ws, got, opened };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("agent terminals", () => {
  it("connect with an invite, take the agent's runs, and take messages from the card", async () => {
    const { store, local, factory } = await boot();
    const { url, command } = factory.agentInvite("agent-1");
    expect(command).toBe(`npx github:MahadFarooq07/SoftwareFactory agent ${url}`);
    const t = terminal(url);
    await t.opened;
    await until(() => factory.snapshot().agents[0]!.terminal);
    expect(t.got[0]).toMatchObject({ type: "welcome", agent: { id: "agent-1" } });

    const card = factory.createTask({ title: "Remote" });
    await until(() => store.getTask(card.id).log.some((e) => e.kind === "thinking"));
    expect(await factory.message(card.id, "port 3000")).toBe("delivered");
    await factory.idle();

    const task = store.getTask(card.id);
    expect(local.calls).toHaveLength(0);
    expect(task.status).toBe("review");
    expect(task.runs[0]!.summary).toBe("Ran in the terminal, heard port 3000");
    expect(task.log.find((e) => e.kind === "thinking")).toMatchObject({ text: "In my own terminal.", agentId: "agent-1" });
    t.ws.close();
  });

  it("refuse old invites and web pages, and fall back to the board when the terminal leaves", async () => {
    const { local, factory, store } = await boot();
    const old = factory.agentInvite("agent-1").url;
    const fresh = factory.agentInvite("agent-1").url;
    await expect(terminal(old).opened).rejects.toThrow(/403/);
    await expect(terminal(fresh, { origin: "http://evil.example" }).opened).rejects.toThrow(/403/);
    const t = terminal(fresh);
    await t.opened;
    await until(() => factory.snapshot().agents[0]!.terminal);
    t.ws.close();
    await until(() => !factory.snapshot().agents[0]!.terminal);
    const card = factory.createTask({ title: "Local again" });
    await factory.idle();
    expect(local.calls).toHaveLength(1);
    expect(store.getTask(card.id).runs[0]!.summary).toBe("Ran in the board.");
  });

  it("show a run's steps readably in the terminal", () => {
    expect(formatEvent({ type: "tool", text: "Bash: npm test" })).toContain("⚙ Bash: npm test");
    expect(formatEvent({ type: "output", text: "1\n2\n3\n4\n5\n6\n7\n8" })).toContain("2 more lines");
    expect(() => inviteSocket("http://127.0.0.1:4141/ws")).toThrow(/invite/);
  });
});
