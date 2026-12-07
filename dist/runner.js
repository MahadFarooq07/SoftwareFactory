import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";
/** Characters that could change the meaning of a command line in cmd.exe or a POSIX shell. */
const UNSAFE_ARG = /["%&|<>^!`$;\r\n*?]/;
/** Quote for cmd.exe when needed. UNSAFE_ARG has already ruled out quotes and metacharacters. */
function shellArg(a) {
    return /\s/.test(a) ? `"${a}"` : a;
}
/** A one-line description of a tool call, for the task log. */
export function describeTool(name, input = {}) {
    const pick = ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt"]
        .map((k) => input[k])
        .find((v) => typeof v === "string" && v.length > 0);
    const detail = pick ? `: ${pick.replace(/\s+/g, " ").slice(0, 160)}` : "";
    return `${name}${detail}`;
}
export const MAX_OUTPUT_CHARS = 4000;
/** Keep tool output readable in the log: trimmed, and cut in the middle when it is long. */
export function clip(text, max = MAX_OUTPUT_CHARS) {
    const t = text.trim();
    if (t.length <= max)
        return t;
    const half = Math.floor(max / 2);
    return `${t.slice(0, half)}\n… ${t.length - max} characters cut …\n${t.slice(-half)}`;
}
/** Turn one stream-json line into log events, plus the final result if this is the last line. */
export function parseStreamLine(raw) {
    let line;
    try {
        line = JSON.parse(raw);
    }
    catch {
        return raw.trim() ? { events: [{ type: "stderr", text: raw.trim() }] } : { events: [] };
    }
    const events = [];
    if (line.type === "system" && line.subtype === "init" && line.session_id) {
        events.push({ type: "session", sessionId: line.session_id });
    }
    else if (line.type === "assistant") {
        for (const block of line.message?.content ?? []) {
            if (block.type === "text" && block.text?.trim())
                events.push({ type: "text", text: block.text.trim() });
            if (block.type === "thinking" && block.thinking?.trim())
                events.push({ type: "thinking", text: block.thinking.trim() });
            if (block.type === "tool_use" && block.name)
                events.push({ type: "tool", text: describeTool(block.name, block.input) });
        }
    }
    else if (line.type === "user") {
        // Tool results come back as a "user" turn.
        for (const block of line.message?.content ?? []) {
            if (block.type !== "tool_result")
                continue;
            const text = clip(typeof block.content === "string" ? block.content : (block.content ?? []).map((c) => c.text ?? "").join("\n"));
            if (text)
                events.push({ type: "output", text, error: block.is_error || undefined });
        }
    }
    else if (line.type === "result") {
        const ok = line.subtype === "success" && !line.is_error;
        return {
            events,
            result: {
                ok,
                summary: line.result?.trim() || (ok ? "Finished." : `Run ended: ${line.subtype ?? "error"}`),
                sessionId: line.session_id,
                costUsd: line.total_cost_usd,
            },
        };
    }
    return { events };
}
function killTree(pid) {
    if (!pid)
        return;
    try {
        if (process.platform === "win32")
            spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
        else
            process.kill(-pid, "SIGTERM");
    }
    catch {
        /* already gone */
    }
}
/**
 * Runs a task with your local Claude Code CLI in headless mode:
 * `claude -p --output-format stream-json`, prompt on stdin, in the task's folder.
 */
export class ClaudeCliRunner {
    bin;
    useApiKey;
    constructor(opts = {}) {
        this.bin = opts.bin ?? process.env.SOFTWAREFACTORY_CLAUDE_BIN ?? "claude";
        this.useApiKey = opts.useApiKey ?? false;
    }
    buildArgs(opts) {
        const args = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", opts.permissionMode];
        if (opts.model)
            args.push("--model", opts.model);
        if (opts.sessionId)
            args.push("--resume", opts.sessionId);
        if (opts.pluginDir)
            args.push("--plugin-dir", opts.pluginDir);
        if (opts.mcpConfig)
            args.push("--mcp-config", opts.mcpConfig, "--allowedTools", "mcp__board");
        if (opts.disallowedTools?.length)
            args.push("--disallowedTools", opts.disallowedTools.join(","));
        for (const a of args) {
            if (!a || UNSAFE_ARG.test(a))
                throw new Error(`Unsafe CLI argument: ${a}`);
        }
        return args;
    }
    run(opts) {
        mkdirSync(opts.cwd, { recursive: true });
        const env = { ...process.env };
        if (!this.useApiKey) {
            delete env.ANTHROPIC_API_KEY;
            delete env.ANTHROPIC_AUTH_TOKEN;
        }
        const isWindows = process.platform === "win32";
        let args;
        try {
            args = this.buildArgs(opts);
        }
        catch (err) {
            return Promise.resolve({ ok: false, summary: err.message });
        }
        return new Promise((resolve) => {
            const child = spawn(isWindows ? shellArg(this.bin) : this.bin, isWindows ? args.map(shellArg) : args, {
                cwd: opts.cwd,
                env,
                // On Windows `claude` is a .cmd shim, which needs a shell. Every argument is checked by UNSAFE_ARG,
                // and the prompt goes over stdin, so nothing user-written reaches the shell.
                shell: isWindows,
                detached: !isWindows,
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
            });
            let result;
            let sessionId = opts.sessionId;
            let stderrTail = "";
            let settled = false;
            const finish = (r) => {
                if (settled)
                    return;
                settled = true;
                opts.signal.removeEventListener("abort", onAbort);
                resolve({ ...r, sessionId: r.sessionId ?? sessionId });
            };
            const onAbort = () => {
                killTree(child.pid);
                finish({ ok: false, cancelled: true, summary: "Cancelled." });
            };
            if (opts.signal.aborted)
                return onAbort();
            opts.signal.addEventListener("abort", onAbort);
            createInterface({ input: child.stdout }).on("line", (raw) => {
                const parsed = parseStreamLine(raw);
                for (const e of parsed.events) {
                    if (e.type === "session")
                        sessionId = e.sessionId;
                    opts.onEvent(e);
                }
                if (parsed.result)
                    result = parsed.result;
            });
            child.stderr.on("data", (chunk) => {
                stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
            });
            child.on("error", (err) => {
                const summary = err.code === "ENOENT"
                    ? `Could not find the Claude Code CLI ("${this.bin}"). Install it with "npm install -g @anthropic-ai/claude-code", run "claude" once to sign in, then try again.`
                    : `Could not start Claude Code: ${err.message}`;
                finish({ ok: false, summary });
            });
            child.on("close", (code) => {
                if (result)
                    return finish(result);
                const tail = stderrTail.trim();
                finish({
                    ok: false,
                    summary: `Claude Code exited with code ${code} before finishing.${tail ? `\n${tail}` : ""}`,
                });
            });
            child.stdin.on("error", () => {
                /* the process may exit before reading stdin; "close" reports it */
            });
            child.stdin.end(opts.prompt);
        });
    }
}
