import { randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import type { WebSocket } from "ws";
import type { AgentRunner, RunEvent, RunOptions, RunResult } from "./runner.ts";

/** What the board sends to an agent's terminal. */
export type ToTerminal =
  | { type: "welcome"; agent: { id: string; name: string }; demo: boolean; board: string }
  | { type: "run"; runId: string; card: string; title: string; options: Omit<RunOptions, "signal" | "onEvent" | "attachInput"> }
  | { type: "input"; runId: string; text: string }
  | { type: "cancel"; runId: string };

/** What an agent's terminal sends back. */
export type FromTerminal =
  | { type: "event"; runId: string; event: RunEvent }
  | { type: "inputReady"; runId: string }
  | { type: "result"; runId: string; result: RunResult };

interface Pending {
  opts: RunOptions;
  resolve: (r: RunResult) => void;
}

/**
 * Agents that run in their own terminal. The board makes an invite for an agent; running the invite's command
 * in a terminal connects that terminal to the board as the agent, and its runs happen there instead of in the
 * board's own process. A new invite replaces the old one.
 */
export class TerminalHub extends EventEmitter {
  private readonly invites = new Map<string, string>(); // agent id -> invite token
  private readonly sockets = new Map<string, WebSocket>(); // agent id -> connected terminal
  private readonly pending = new Map<string, Pending>(); // run id -> run in a terminal

  /** A fresh invite for an agent. Earlier invites for it stop working. */
  invite(agentId: string): string {
    const token = randomBytes(18).toString("base64url");
    this.invites.set(agentId, token);
    return token;
  }

  /** The agent an invite token belongs to, if it is still current. */
  agentFor(token: string | null): string | undefined {
    if (!token) return undefined;
    for (const [agentId, t] of this.invites) {
      const a = Buffer.from(t);
      const b = Buffer.from(token);
      if (a.length === b.length && timingSafeEqual(a, b)) return agentId;
    }
    return undefined;
  }

  connected(agentId: string): boolean {
    return this.sockets.has(agentId);
  }

  /** A terminal connected with a valid invite. It replaces any earlier terminal for the same agent. */
  attach(agentId: string, name: string, ws: WebSocket, info: { demo: boolean; board: string }): void {
    this.sockets.get(agentId)?.close(4000, "Another terminal connected as this agent");
    this.sockets.set(agentId, ws);
    ws.send(JSON.stringify({ type: "welcome", agent: { id: agentId, name }, ...info } satisfies ToTerminal));
    ws.on("message", (data) => {
      let msg: FromTerminal;
      try {
        msg = JSON.parse(data.toString()) as FromTerminal;
      } catch {
        return;
      }
      const p = this.pending.get(msg.runId);
      if (!p) return;
      if (msg.type === "event") p.opts.onEvent(msg.event);
      else if (msg.type === "inputReady") p.opts.attachInput?.((text) => this.sendTo(agentId, { type: "input", runId: msg.runId, text }));
      else if (msg.type === "result") {
        this.pending.delete(msg.runId);
        p.resolve(msg.result);
      }
    });
    ws.on("close", () => {
      if (this.sockets.get(agentId) !== ws) return;
      this.sockets.delete(agentId);
      for (const [runId, p] of this.pending) {
        if ((p as Pending & { agentId?: string }).agentId !== agentId) continue;
        this.pending.delete(runId);
        p.resolve({ ok: false, summary: "The agent's terminal disconnected before the run finished." });
      }
      this.emit("change");
    });
    this.emit("change");
  }

  private sendTo(agentId: string, msg: ToTerminal): boolean {
    const ws = this.sockets.get(agentId);
    if (!ws || ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }

  /** A runner that sends one agent's runs to its terminal. */
  runnerFor(agentId: string): AgentRunner {
    return {
      run: (opts: RunOptions) =>
        new Promise<RunResult>((resolve) => {
          const runId = randomBytes(8).toString("hex");
          const { signal, onEvent: _e, attachInput: _a, ...options } = opts;
          const m = /# Card (\w+): (.*)/.exec(opts.prompt);
          const card = m?.[1] ?? "";
          const title = m?.[2] ?? "";
          const entry: Pending & { agentId: string } = { opts, resolve, agentId };
          this.pending.set(runId, entry);
          if (!this.sendTo(agentId, { type: "run", runId, card, title, options })) {
            this.pending.delete(runId);
            return resolve({ ok: false, summary: "The agent's terminal isn't connected." });
          }
          signal.addEventListener("abort", () => {
            this.sendTo(agentId, { type: "cancel", runId });
            if (this.pending.delete(runId)) resolve({ ok: false, cancelled: true, summary: "Cancelled." });
          });
        }),
    };
  }

  closeAll(): void {
    for (const ws of this.sockets.values()) ws.close(1001, "The board is stopping");
  }
}
