import { createInterface } from "node:readline";
import { WebSocket } from "ws";
import { DemoRunner } from "./demo.js";
import { ClaudeCliRunner } from "./runner.js";
const tty = Boolean(process.stdout.isTTY || process.env.FORCE_COLOR);
const c = (code) => (s) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c("2");
const bold = c("1");
const cyan = c("36");
const green = c("32");
const red = c("31");
const magenta = c("35");
const yellow = c("33");
const say = (s = "") => process.stdout.write(`${s}\n`);
/** How one agent event looks in its terminal. */
export function formatEvent(e) {
    const lines = (text, max) => {
        const all = text.split("\n");
        return all.slice(0, max).join("\n    ") + (all.length > max ? dim(`\n    … ${all.length - max} more lines (see the card)`) : "");
    };
    switch (e.type) {
        case "thinking":
            return magenta(`  💭 ${lines(e.text, 4)}`);
        case "text":
            return `  ${lines(e.text, 20)}`;
        case "tool":
            return cyan(`  ⚙ ${e.text}`);
        case "output":
            return (e.error ? red : dim)(`    ${lines(e.text, 6)}`);
        case "stderr":
            return red(`  ! ${e.text}`);
        case "user":
            return yellow(`  you › ${e.text}`);
        default:
            return undefined;
    }
}
/** Turn an invite link (http://127.0.0.1:4141/agent/<token>) into the socket address. */
export function inviteSocket(invite) {
    const url = new URL(invite);
    if (!/^\/agent\/[\w-]+$/.test(url.pathname))
        throw new Error("That doesn't look like an agent invite. Copy it again from the agent's editor on the board.");
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
}
/**
 * `softwarefactory agent <invite>`: this terminal becomes the agent. It waits for the board to hand it a card,
 * runs Claude Code here, shows the session as it happens, and sends everything back to the card.
 * Lines typed here go into the running session too.
 */
export async function runAgentTerminal(invite, opts) {
    const address = inviteSocket(invite);
    let current;
    let runner;
    let name = "agent";
    let socket;
    const send = (msg) => socket?.readyState === WebSocket.OPEN && socket.send(JSON.stringify(msg));
    // Lines typed here go into the running session, and show on the card.
    if (process.stdin.isTTY) {
        createInterface({ input: process.stdin }).on("line", (line) => {
            const text = line.trim();
            if (!text)
                return;
            if (!current?.send?.(text))
                return say(dim("  (nothing is running; type into a card on the board to give it new work)"));
            send({ type: "event", runId: current.runId, event: { type: "user", text } });
        });
    }
    const connect = () => new Promise((resolve) => {
        const ws = new WebSocket(address);
        socket = ws;
        ws.on("unexpected-response", (_req, res) => {
            say(red(`\n  The board refused this invite (HTTP ${res.statusCode}). Make a new one from the agent's editor on the board.\n`));
            process.exit(1);
        });
        ws.on("error", (err) => {
            if (!current)
                say(red(`  Can't reach the board: ${err.message}. Is it running?`));
        });
        ws.on("close", (code, reason) => {
            current?.controller.abort();
            current = undefined;
            if (code === 4000) {
                say(yellow(`\n  ${reason.toString() || "Another terminal took over this agent."}\n`));
                process.exit(0);
            }
            say(dim("  Lost the board. Trying again in 3 seconds… (Ctrl+C to stop)"));
            setTimeout(() => void connect(), 3000);
            resolve();
        });
        ws.on("message", async (data) => {
            const msg = JSON.parse(data.toString());
            if (msg.type === "welcome") {
                name = msg.agent.name;
                if (msg.demo) {
                    const demo = new DemoRunner();
                    // Demo agents use the board tools over HTTP, like the real MCP server does.
                    demo.attach((token, action, args) => {
                        void fetch(`${msg.board}/api/agent`, {
                            method: "POST",
                            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
                            body: JSON.stringify({ action, args }),
                        });
                        return undefined;
                    });
                    runner = demo;
                }
                else
                    runner = new ClaudeCliRunner({ useApiKey: opts.useApiKey });
                say();
                say(`  ${bold(green(`● ${name}`))} is connected to your board${msg.demo ? dim(" (demo mode: pretend runs)") : ""}.`);
                say(dim(`  Board: ${msg.board}`));
                say(dim("  Waiting for a card. Keep this terminal open; press Ctrl+C to disconnect."));
                say();
                return;
            }
            if (msg.type === "input") {
                if (current?.runId === msg.runId)
                    current.send?.(msg.text);
                return;
            }
            if (msg.type === "cancel") {
                if (current?.runId === msg.runId)
                    current.controller.abort();
                return;
            }
            if (msg.type !== "run" || !runner)
                return;
            const controller = new AbortController();
            const run = { runId: msg.runId, controller };
            current = run;
            say(bold(`▶ ${name} · card ${msg.card}${msg.title ? `: ${msg.title}` : ""}`));
            say(dim(`  ${msg.options.cwd}`));
            let result;
            try {
                result = await runner.run({
                    ...msg.options,
                    signal: controller.signal,
                    onEvent: (event) => {
                        const line = formatEvent(event);
                        if (line)
                            say(line);
                        send({ type: "event", runId: msg.runId, event });
                    },
                    attachInput: (s) => {
                        run.send = s;
                        send({ type: "inputReady", runId: msg.runId });
                    },
                });
            }
            catch (err) {
                result = { ok: false, summary: `Agent crashed: ${err.message}` };
            }
            if (current === run)
                current = undefined;
            say(result.cancelled ? yellow("■ Stopped.") : result.ok ? green(`✓ ${result.summary.split("\n")[0]}`) : red(`✗ ${result.summary.split("\n")[0]}`));
            say(dim("  Waiting for the next card…"));
            say();
            send({ type: "result", runId: msg.runId, result });
        });
    });
    process.on("SIGINT", () => {
        current?.controller.abort();
        say(dim(`\n  ${name} disconnected. Its cards go to the board's own agents.`));
        process.exit(0);
    });
    await connect();
    await new Promise(() => { }); // run until Ctrl+C
}
