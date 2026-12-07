import { spawn, spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { createInterface } from "node:readline";

export type RunEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; text: string }
  | { type: "output"; text: string; error?: boolean }
  | { type: "stderr"; text: string }
  | { type: "user"; text: string };

export interface RunOptions {
  prompt: string;
  cwd: string;
  /** Continue this Claude Code session instead of starting a new one. */
  sessionId?: string;
  model?: string;
  /** A Claude Code plugin folder (the agent's skills) to load for this run. */
  pluginDir?: string;
  /** An MCP config file with the board server, whose tools are pre-approved. */
  mcpConfig?: string;
  /** This run's board token. The demo runner uses it to act on the board directly. */
  boardToken?: string;
  permissionMode: string;
  signal: AbortSignal;
  onEvent: (event: RunEvent) => void;
  /** Claude Code tools this run may not use. */
  disallowedTools?: string[];
  /** Called once the run can take more messages from the person while it works. send returns false once it can't. */
  attachInput?: (send: (text: string) => boolean) => void;
}

export interface RunResult {
  ok: boolean;
  cancelled?: boolean;
  summary: string;
  sessionId?: string;
  costUsd?: number;
  /** Set when the run stopped at the Claude usage limit: when it lifts (ms since epoch), if known. */
  limitResetsAt?: number;
}

/** Something that can carry out a task: the real Claude Code CLI, or a fake in tests. */
export interface AgentRunner {
  run(opts: RunOptions): Promise<RunResult>;
}

/** Characters that could change the meaning of a command line in cmd.exe or a POSIX shell. */
const UNSAFE_ARG = /["%&|<>^!`$;\r\n*?]/;

/** Quote for cmd.exe when needed. UNSAFE_ARG has already ruled out quotes and metacharacters. */
function shellArg(a: string): string {
  return /\s/.test(a) ? `"${a}"` : a;
}

export interface ClaudeCliOptions {
  /** Path or name of the Claude Code CLI. */
  bin?: string;
  /** Override QUIET_MS (tests). */
  quietMs?: number;
  /**
   * Keep ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN in the agent's environment.
   * Off by default, so runs use your Claude subscription login instead of billing an API key.
   */
  useApiKey?: boolean;
}

/** One line of `claude -p --output-format stream-json`, reduced to what we read. */
interface StreamLine {
  type?: string;
  subtype?: string;
  session_id?: string;
  is_error?: boolean;
  result?: string;
  total_cost_usd?: number;
  rate_limit_info?: { status?: string; resetsAt?: number };
  message?: {
    content?: Array<{
      type: string;
      text?: string;
      thinking?: string;
      name?: string;
      input?: Record<string, unknown>;
      content?: string | Array<{ type: string; text?: string }>;
      is_error?: boolean;
    }>;
  };
}

/** A one-line description of a tool call, for the task log. */
export function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const pick = ["description", "command", "file_path", "path", "pattern", "url", "query", "prompt"]
    .map((k) => input[k])
    .find((v): v is string => typeof v === "string" && v.length > 0);
  const detail = pick ? `: ${pick.replace(/\s+/g, " ").slice(0, 160)}` : "";
  return `${name}${detail}`;
}

export const MAX_OUTPUT_CHARS = 4000;
/** How long to wait for the rest of a turn that took in a message sent mid-turn. */
export const QUIET_MS = 20_000;

/** Keep tool output readable in the log: trimmed, and cut in the middle when it is long. */
export function clip(text: string, max = MAX_OUTPUT_CHARS): string {
  const t = text.trim();
  if (t.length <= max) return t;
  const half = Math.floor(max / 2);
  return `${t.slice(0, half)}\n… ${t.length - max} characters cut …\n${t.slice(-half)}`;
}

/** Turn one stream-json line into log events, plus the final result if this is the last line. */
export function parseStreamLine(raw: string): { events: RunEvent[]; result?: RunResult; limitResetsAt?: number } {
  let line: StreamLine;
  try {
    line = JSON.parse(raw) as StreamLine;
  } catch {
    return raw.trim() ? { events: [{ type: "stderr", text: raw.trim() }] } : { events: [] };
  }
  const events: RunEvent[] = [];
  if (line.type === "system" && line.subtype === "init" && line.session_id) {
    events.push({ type: "session", sessionId: line.session_id });
  } else if (line.type === "assistant") {
    for (const block of line.message?.content ?? []) {
      if (block.type === "text" && block.text?.trim()) events.push({ type: "text", text: block.text.trim() });
      if (block.type === "thinking" && block.thinking?.trim()) events.push({ type: "thinking", text: block.thinking.trim() });
      if (block.type === "tool_use" && block.name) events.push({ type: "tool", text: describeTool(block.name, block.input) });
    }
  } else if (line.type === "user") {
    // Tool results come back as a "user" turn.
    for (const block of line.message?.content ?? []) {
      if (block.type !== "tool_result") continue;
      const text = clip(typeof block.content === "string" ? block.content : (block.content ?? []).map((c) => c.text ?? "").join("\n"));
      if (text) events.push({ type: "output", text, error: block.is_error || undefined });
    }
  } else if (line.type === "rate_limit_event") {
    // Claude Code reports the subscription's limits; "rejected" means this run hit one.
    const info = line.rate_limit_info;
    if (info?.status === "rejected" && typeof info.resetsAt === "number") return { events, limitResetsAt: info.resetsAt * 1000 };
  } else if (line.type === "result") {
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

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-pid, "SIGTERM");
  } catch {
    /* already gone */
  }
}

/**
 * Runs a task with your local Claude Code CLI in headless mode:
 * `claude -p --output-format stream-json`, prompt on stdin, in the task's folder.
 */
export class ClaudeCliRunner implements AgentRunner {
  private readonly bin: string;
  private readonly useApiKey: boolean;
  private readonly quietMs: number;

  constructor(opts: ClaudeCliOptions = {}) {
    this.bin = opts.bin ?? process.env.SOFTWAREFACTORY_CLAUDE_BIN ?? "claude";
    this.useApiKey = opts.useApiKey ?? false;
    this.quietMs = opts.quietMs ?? QUIET_MS;
  }

  buildArgs(opts: Pick<RunOptions, "sessionId" | "model" | "permissionMode" | "pluginDir" | "mcpConfig" | "disallowedTools">): string[] {
    // stream-json input keeps the session open, so the person can message the agent while it works.
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--permission-mode", opts.permissionMode];
    if (opts.model) args.push("--model", opts.model);
    if (opts.sessionId) args.push("--resume", opts.sessionId);
    if (opts.pluginDir) args.push("--plugin-dir", opts.pluginDir);
    if (opts.mcpConfig) args.push("--mcp-config", opts.mcpConfig, "--allowedTools", "mcp__board");
    if (opts.disallowedTools?.length) args.push("--disallowedTools", opts.disallowedTools.join(","));
    for (const a of args) {
      if (!a || UNSAFE_ARG.test(a)) throw new Error(`Unsafe CLI argument: ${a}`);
    }
    return args;
  }

  run(opts: RunOptions): Promise<RunResult> {
    mkdirSync(opts.cwd, { recursive: true });
    const env = { ...process.env };
    if (!this.useApiKey) {
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
    }
    const isWindows = process.platform === "win32";
    let args: string[];
    try {
      args = this.buildArgs(opts);
    } catch (err) {
      return Promise.resolve({ ok: false, summary: (err as Error).message });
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

      let result: RunResult | undefined;
      let sessionId = opts.sessionId;
      let stderrTail = "";
      let limitResetsAt: number | undefined;
      let settled = false;
      const finish = (r: RunResult) => {
        if (settled) return;
        settled = true;
        opts.signal.removeEventListener("abort", onAbort);
        resolve({ ...r, sessionId: r.sessionId ?? sessionId });
      };
      const onAbort = () => {
        killTree(child.pid);
        finish({ ok: false, cancelled: true, summary: "Cancelled." });
      };
      if (opts.signal.aborted) return onAbort();
      opts.signal.addEventListener("abort", onAbort);

      // Each message we send gets one result. When every message has its result, close stdin so Claude Code exits.
      // If it folds a message sent mid-turn into the current turn, there is one result fewer: end after a quiet spell.
      let sent = 0;
      let results = 0;
      let inputOpen = true;
      let quiet: NodeJS.Timeout | undefined;
      const endInput = () => {
        clearTimeout(quiet);
        if (!inputOpen) return;
        inputOpen = false;
        child.stdin.end();
      };
      const send = (text: string): boolean => {
        if (!inputOpen || settled) return false;
        clearTimeout(quiet);
        sent++;
        child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
        return true;
      };

      createInterface({ input: child.stdout }).on("line", (raw) => {
        const parsed = parseStreamLine(raw);
        if (quiet && parsed.events.length) quiet.refresh();
        for (const e of parsed.events) {
          if (e.type === "session") sessionId = e.sessionId;
          opts.onEvent(e);
        }
        if (parsed.limitResetsAt) limitResetsAt = parsed.limitResetsAt;
        if (parsed.result) {
          result = parsed.result;
          if (!result.ok && limitResetsAt) result.limitResetsAt = limitResetsAt;
          results++;
          if (results >= sent) endInput();
          else quiet = setTimeout(endInput, this.quietMs);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4000);
      });

      child.on("error", (err: NodeJS.ErrnoException) => {
        const summary =
          err.code === "ENOENT"
            ? `Could not find the Claude Code CLI ("${this.bin}"). Install it with "npm install -g @anthropic-ai/claude-code", run "claude" once to sign in, then try again.`
            : `Could not start Claude Code: ${err.message}`;
        finish({ ok: false, summary });
      });
      child.on("close", (code) => {
        if (result) return finish(result);
        const tail = stderrTail.trim();
        finish({
          ok: false,
          summary: `Claude Code exited with code ${code} before finishing.${tail ? `\n${tail}` : ""}`,
        });
      });

      child.stdin.on("error", () => {
        /* the process may exit before reading stdin; "close" reports it */
      });
      send(opts.prompt);
      opts.attachInput?.(send);
      child.on("close", () => clearTimeout(quiet));
    });
  }
}
