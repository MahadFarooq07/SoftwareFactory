#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runAgentTerminal } from "./agent-terminal.ts";
import { DemoRunner } from "./demo.ts";
import { Factory } from "./factory.ts";
import type { ClaudeStatus } from "./protocol.ts";
import { ClaudeCliRunner, type AgentRunner } from "./runner.ts";
import { startServer } from "./server.ts";
import { SkillLibrary } from "./skills.ts";
import { Store } from "./store.ts";
import { DemoPrClient, GhPrClient } from "./prs.ts";
import { TerminalHub } from "./terminals.ts";
import { DemoIssueClient, GhIssueClient } from "./issues.ts";
import { BrowserShooter, findBrowser, ShotStore, SketchShooter } from "./shots.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

const HELP = `SoftwareFactory: a kanban board where AI agents build your tasks with Claude Code.

Usage:
  softwarefactory [options]   Start the board and open it in your browser
  softwarefactory doctor      Check that Node, Claude Code, git and gh are ready
  softwarefactory agent <invite>
                              Run one agent in this terminal (copy the command from the agent's editor)

Options:
  --port <n>         Port for the board (default 4141)
  --host <addr>      Address to listen on (default 127.0.0.1)
  --home <dir>       Where the board and task folders live (default ~/.softwarefactory)
  --no-open          Don't open the browser
  --demo             Pretend agents, no Claude Code needed (to try the board)
  --use-api-key      Let agents use ANTHROPIC_API_KEY instead of your Claude subscription login
  --allow-origin <o> Also accept connections from this web origin (repeatable)
  -v, --version      Print the version
  -h, --help         Show this help
`;

function version(): string {
  try {
    return (JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8")) as { version: string }).version;
  } catch {
    return "0.0.0";
  }
}

function detectClaude(bin: string): ClaudeStatus {
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", shell: process.platform === "win32", windowsHide: true, timeout: 15_000 });
  if (r.status === 0) return { found: true, version: r.stdout.trim().split(/\s+/)[0], demo: false };
  return { found: false, demo: false };
}

function loadToken(home: string): string {
  const file = path.join(home, "token");
  if (existsSync(file)) {
    const t = readFileSync(file, "utf8").trim();
    if (t.length >= 32) return t;
  }
  const t = randomBytes(24).toString("base64url");
  writeFileSync(file, t, { mode: 0o600 });
  return t;
}

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", '""', `"${url}"`]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true, windowsVerbatimArguments: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* the URL is printed anyway */
  }
}

type Check = { ok: boolean | "optional"; name: string; detail: string; fix?: string };

function run(cmd: string, args: string[], input?: string, timeout = 20_000) {
  return spawnSync(cmd, args, { encoding: "utf8", input, shell: process.platform === "win32", windowsHide: true, timeout });
}

/** `softwarefactory doctor`: everything an agent needs, checked one by one with a fix for each problem. */
function doctor(claudeBin: string): number {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({ ok: major >= 22, name: "Node.js", detail: process.versions.node, fix: "Install Node.js 22 or newer from https://nodejs.org" });

  const claude = detectClaude(claudeBin);
  checks.push({
    ok: claude.found,
    name: "Claude Code",
    detail: claude.found ? `version ${claude.version}` : "not found",
    fix: "npm install -g @anthropic-ai/claude-code",
  });
  if (claude.found) {
    process.stdout.write("  Asking Claude Code for a one-word reply to check your login…\n");
    const r = run(claudeBin, ["-p", "--output-format", "json"], "Reply with the single word OK.", 120_000);
    let ok = false;
    let detail = (r.stderr || r.stdout || "no answer").trim().split("\n")[0]!.slice(0, 160);
    try {
      const out = JSON.parse(r.stdout) as { is_error?: boolean; result?: string };
      ok = !out.is_error;
      detail = ok ? "signed in, and it answered" : String(out.result ?? detail).slice(0, 160);
    } catch {
      /* keep the raw first line */
    }
    checks.push({ ok, name: "Claude login", detail, fix: 'Run "claude" in a terminal and sign in with your Claude account' });
  }

  const gitV = run("git", ["--version"]);
  checks.push({ ok: gitV.status === 0, name: "git", detail: gitV.status === 0 ? gitV.stdout.trim() : "not found", fix: "Install git from https://git-scm.com" });
  const gh = run("gh", ["auth", "status"]);
  checks.push({
    ok: gh.status === 0 ? true : "optional",
    name: "GitHub CLI",
    detail: gh.status === 0 ? "signed in" : gh.error ? "not installed" : "not signed in",
    fix: "Only needed for agents to open pull requests: install https://cli.github.com, then run gh auth login",
  });
  const browser = findBrowser();
  checks.push({
    ok: browser ? true : "optional",
    name: "Browser",
    detail: browser ? path.basename(browser) : "not found",
    fix: "Agents take screenshots with Chrome, Edge or Chromium: install one, or set SOFTWAREFACTORY_BROWSER to its path",
  });

  process.stdout.write("\n");
  for (const c of checks) {
    const mark = c.ok === true ? "✓" : c.ok === "optional" ? "–" : "✗";
    process.stdout.write(`  ${mark} ${c.name.padEnd(13)} ${c.detail}\n`);
    if (c.ok !== true && c.fix) process.stdout.write(`    ${" ".repeat(13)} ${c.fix}\n`);
  }
  const bad = checks.filter((c) => c.ok === false).length;
  process.stdout.write(bad ? `\n  ${bad} thing${bad === 1 ? "" : "s"} to fix before agents can work.\n\n` : "\n  All set. Start the board with: npx github:MahadFarooq07/SoftwareFactory\n\n");
  return bad ? 1 : 0;
}

/** If a board is already running on this port, open it instead of failing. */
async function openRunning(host: string, port: number, home: string, open: boolean): Promise<boolean> {
  try {
    const res = await fetch(`http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return false;
    const link = `http://${host}:${port}/#token=${loadToken(home)}`;
    process.stdout.write(`\n  SoftwareFactory is already running.\n\n  Board:   ${link}\n\n`);
    if (open) openBrowser(link);
    return true;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: "string", default: process.env.SOFTWAREFACTORY_PORT ?? "4141" },
      host: { type: "string", default: "127.0.0.1" },
      home: { type: "string", default: process.env.SOFTWAREFACTORY_HOME ?? path.join(homedir(), ".softwarefactory") },
      "no-open": { type: "boolean", default: false },
      demo: { type: "boolean", default: false },
      "use-api-key": { type: "boolean", default: false },
      "allow-origin": { type: "string", multiple: true, default: [] },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${version()}\n`);
  const command = positionals[0] ?? "start";
  if (command === "doctor") process.exit(doctor(process.env.SOFTWAREFACTORY_CLAUDE_BIN ?? "claude"));
  if (command === "agent") {
    if (!positionals[1]) throw new Error("Paste the agent's invite link after 'agent'. Copy it from the agent's editor on the board.");
    return runAgentTerminal(positionals[1], { useApiKey: values["use-api-key"] });
  }
  if (command !== "start") throw new Error(`Unknown command: ${command}. Run with --help to see the commands.`);

  const home = path.resolve(values.home);
  mkdirSync(home, { recursive: true });
  const store = Store.open(path.join(home, "state.json"), {
    workspaceRoot: path.join(home, "workspaces"),
    permissionMode: "auto",
    autoApprove: false,
  });

  let runner: AgentRunner;
  let claude: ClaudeStatus;
  let demo: DemoRunner | undefined;
  if (values.demo) {
    runner = demo = new DemoRunner();
    claude = { found: false, demo: true };
  } else {
    const cli = new ClaudeCliRunner({ useApiKey: values["use-api-key"] });
    runner = cli;
    claude = detectClaude(process.env.SOFTWAREFACTORY_CLAUDE_BIN ?? "claude");
  }

  // The board MCP server sits next to this file: board-mcp.js when built, board-mcp.ts under tsx.
  const self = fileURLToPath(import.meta.url);
  const mcpScript = path.join(here, `board-mcp${path.extname(self)}`);
  const mcpServer = {
    command: process.execPath,
    args: self.endsWith(".ts") ? ["--import", "tsx", mcpScript] : [mcpScript],
  };
  const factory = new Factory(store, runner, new SkillLibrary(path.join(home, "agents")), {
    mcpServer: values.demo ? undefined : mcpServer,
    terminals: new TerminalHub(),
    demo: values.demo,
    prs: values.demo ? new DemoPrClient() : new GhPrClient(),
    prPollMs: values.demo ? 3000 : 60_000,
    issues: values.demo ? new DemoIssueClient() : new GhIssueClient(),
    shots: new ShotStore(path.join(home, "shots")),
    // Demo boards still show screenshots without Chrome: they draw a sketch of the page instead.
    shooter: values.demo && !findBrowser() ? new SketchShooter() : new BrowserShooter(),
  });
  demo?.attach((t, action, args) => factory.agentAction(t, action, args));
  const token = loadToken(home);
  if (await openRunning(values.host, Number(values.port), home, !values["no-open"])) process.exit(0);
  const running = await startServer({
    factory,
    token,
    webRoot: path.join(pkgRoot, "web"),
    host: values.host,
    port: Number(values.port),
    version: version(),
    claude,
    allowedOrigins: values["allow-origin"],
  });
  factory.start();

  const link = `${running.url}/#token=${token}`;
  const lines = [
    "",
    `  SoftwareFactory ${version()} is running.`,
    "",
    `  Board:   ${link}`,
    `  Data:    ${home}`,
    claude.demo
      ? "  Agents:  demo mode (pretend runs, no Claude Code)"
      : claude.found
        ? `  Agents:  Claude Code ${claude.version ?? ""} on your Claude login`
        : '  Agents:  Claude Code not found. Install it: npm install -g @anthropic-ai/claude-code, then run "claude" once to sign in.',
    "",
    "  Press Ctrl+C to stop.",
    "",
  ];
  process.stdout.write(lines.join("\n") + "\n");
  if (!values["no-open"]) openBrowser(link);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) process.exit(1);
    stopping = true;
    process.stdout.write("\n  Stopping agents...\n");
    await factory.stop();
    store.saveNow();
    await running.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err: unknown) => {
  const e = err as NodeJS.ErrnoException;
  if (e.code === "EADDRINUSE") {
    process.stderr.write(`Port in use. Is SoftwareFactory already running? Try --port 4142.\n`);
  } else {
    process.stderr.write(`${e.stack ?? e.message}\n`);
  }
  process.exit(1);
});
