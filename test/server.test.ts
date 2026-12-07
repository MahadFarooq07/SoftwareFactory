import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { Factory } from "../src/factory.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { startServer, type RunningServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { ControlledRunner, settings } from "./helpers.ts";

const TOKEN = "t".repeat(32);
let running: RunningServer | undefined;
let factory: Factory | undefined;

afterEach(async () => {
  await factory?.stop();
  await running?.close();
  running = undefined;
  factory = undefined;
});

async function boot() {
  const webRoot = mkdtempSync(path.join(tmpdir(), "sf-web-"));
  writeFileSync(path.join(webRoot, "index.html"), "<h1>board</h1>");
  const store = Store.open(undefined, { ...settings });
  const runner = new ControlledRunner();
  factory = new Factory(store, runner);
  factory.start();
  running = await startServer({
    factory,
    token: TOKEN,
    webRoot,
    port: 0,
    version: "test",
    claude: { found: true, version: "9.9.9", demo: false },
  });
  return { store, runner, url: running.url };
}

/** A test client that records every message and can wait for one. */
function connect(url: string, opts: { token?: string; origin?: string } = {}) {
  const ws = new WebSocket(`${url.replace("http", "ws")}/ws?token=${opts.token ?? TOKEN}`, {
    headers: { origin: opts.origin ?? url },
  });
  const seen: ServerMessage[] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void }> = [];
  ws.on("message", (d) => {
    const m = JSON.parse(d.toString()) as ServerMessage;
    seen.push(m);
    for (const w of [...waiters]) if (w.pred(m)) {
      waiters.splice(waiters.indexOf(w), 1);
      w.resolve(m);
    }
  });
  const next = <T extends ServerMessage>(pred: (m: ServerMessage) => boolean, fromSeen = true) =>
    new Promise<T>((resolve) => {
      const hit = fromSeen ? seen.find(pred) : undefined;
      if (hit) return resolve(hit as T);
      waiters.push({ pred, resolve: resolve as (m: ServerMessage) => void });
    });
  let n = 0;
  const call = async (msg: Record<string, unknown>) => {
    const id = `m${++n}`;
    ws.send(JSON.stringify({ id, ...msg }));
    return next<Extract<ServerMessage, { type: "ack" }>>((m) => m.type === "ack" && m.id === id);
  };
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  return { ws, seen, next, call, opened };
}

describe("server", () => {
  it("serves the board and a health check", async () => {
    const { url } = await boot();
    expect(await (await fetch(url)).text()).toBe("<h1>board</h1>");
    expect(await (await fetch(`${url}/api/health`)).json()).toEqual({ ok: true, version: "test" });
    expect((await fetch(`${url}/..%2f..%2fetc%2fpasswd`)).status).toBe(404);
  });

  it("refuses sockets without the token or from another site", async () => {
    const { url } = await boot();
    await expect(connect(url, { token: "wrong" }).opened).rejects.toThrow(/403/);
    await expect(connect(url, { origin: "https://evil.example" }).opened).rejects.toThrow(/403/);
  });

  it("greets with hello and a snapshot", async () => {
    const { url } = await boot();
    const c = connect(url);
    await c.opened;
    const hello = await c.next((m) => m.type === "hello");
    expect(hello).toMatchObject({ claude: { found: true, version: "9.9.9" } });
    const snap = await c.next<Extract<ServerMessage, { type: "snapshot" }>>((m) => m.type === "snapshot");
    expect(snap.agents.map((a) => a.name)).toEqual(["Ada", "Linus", "Grace"]);
    c.ws.close();
  });

  it("creates a task, broadcasts it, streams its log and runs it to Review", async () => {
    const { url, runner } = await boot();
    const a = connect(url);
    const b = connect(url);
    await Promise.all([a.opened, b.opened]);
    await b.next((m) => m.type === "snapshot");

    const ack = await a.call({ type: "createTask", title: "Build a CLI", description: "in node" });
    expect(ack.ok).toBe(true);
    const taskId = (ack as { result: { id: string } }).result.id;

    const seenByB = await b.next<Extract<ServerMessage, { type: "snapshot" }>>(
      (m) => m.type === "snapshot" && m.tasks.some((t) => t.id === taskId && t.status === "in_progress"),
    );
    const card = seenByB.tasks.find((t) => t.id === taskId)!;
    expect(card).not.toHaveProperty("log");
    expect(card.logCount).toBeGreaterThan(0);
    expect(seenByB.agents.find((x) => x.busy)?.taskId).toBe(taskId);

    runner.calls[0]!.onEvent({ type: "text", text: "hello from the agent" });
    const log = await b.next<Extract<ServerMessage, { type: "log" }>>((m) => m.type === "log" && m.entry.text === "hello from the agent");
    expect(log.taskId).toBe(taskId);

    runner.finishNext({ ok: true, summary: "Done!" });
    await b.next((m) => m.type === "snapshot" && m.tasks.some((t) => t.id === taskId && t.status === "review"), false);

    const full = await a.call({ type: "getLog", taskId });
    expect((full as { result: { text: string }[] }).result.map((e) => e.text)).toContain("Done!");

    expect((await a.call({ type: "approve", taskId })).ok).toBe(true);
    a.ws.close();
    b.ws.close();
  });

  it("answers bad requests with an error ack instead of crashing", async () => {
    const { url } = await boot();
    const c = connect(url);
    await c.opened;
    const bad = await c.call({ type: "moveTask", taskId: "nope", status: "done" });
    expect(bad).toMatchObject({ ok: false, error: "No task with id nope" });
    const unknown = await c.call({ type: "explode" });
    expect(unknown).toMatchObject({ ok: false, error: "Unknown message type: explode" });
    const badModel = await c.call({ type: "addAgent", name: "x", model: "opus; rm -rf /" });
    expect(badModel.ok).toBe(false);
    c.ws.close();
  });

  it("manages agents and settings", async () => {
    const { url, store } = await boot();
    const c = connect(url);
    await c.opened;
    const added = await c.call({ type: "addAgent", name: "Grace", model: "opus", role: "Tests first" });
    const id = (added as { result: { id: string } }).result.id;
    await c.call({ type: "updateAgent", agentId: id, paused: true });
    expect(store.getAgent(id)).toMatchObject({ name: "Grace", model: "opus", paused: true });
    await c.call({ type: "removeAgent", agentId: id });
    expect(store.agents()).toHaveLength(3);
    await c.call({ type: "updateSettings", permissionMode: "bypassPermissions" });
    expect(store.settings.permissionMode).toBe("bypassPermissions");
    expect((await c.call({ type: "updateSettings", permissionMode: "yolo" })).ok).toBe(false);
    expect((await c.call({ type: "updateAgent", agentId: "agent-1", blocked: ["edit"], permissionMode: "auto" })).ok).toBe(true);
    expect(store.getAgent("agent-1")).toMatchObject({ blocked: ["edit"], permissionMode: "auto" });
    expect((await c.call({ type: "updateAgent", agentId: "agent-1", blocked: ["fly"] })).ok).toBe(false);
    expect((await c.call({ type: "updateAgent", agentId: "agent-1", permissionMode: "yolo" })).ok).toBe(false);
    c.ws.close();
  });

  it("connects a git repository, checking that it is one", async () => {
    const { url, store } = await boot();
    const c = connect(url);
    await c.opened;
    const repo = mkdtempSync(path.join(tmpdir(), "sf-repo-"));
    expect((await c.call({ type: "updateSettings", repoPath: repo })).ok).toBe(false);
    execFileSync("git", ["init", "-q", "-b", "trunk", repo]);
    mkdirSync(path.join(repo, "sub"));
    const ok = await c.call({ type: "updateSettings", repoPath: path.join(repo, "sub") });
    expect(ok.ok).toBe(true);
    expect(realpathSync.native(store.settings.repoPath!)).toBe(realpathSync.native(repo)); // native expands Windows short names
    expect(store.settings.baseBranch).toBe("trunk");
    expect((await c.call({ type: "updateSettings", repoPath: repo, baseBranch: "bad name" })).ok).toBe(false);
    await c.call({ type: "updateSettings", repoPath: "" });
    expect(store.settings.repoPath).toBeUndefined();
    c.ws.close();
  });
});
