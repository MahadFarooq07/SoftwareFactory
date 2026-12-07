#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DemoRunner } from "./demo.ts";
import { Factory } from "./factory.ts";
import type { ClaudeStatus } from "./protocol.ts";
import { ClaudeCliRunner, type AgentRunner } from "./runner.ts";
import { startServer } from "./server.ts";
import { SkillLibrary } from "./skills.ts";
import { Store } from "./store.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");

const HELP = `SoftwareFactory: a kanban board where AI agents build your tasks with Claude Code.

Usage: npx softwarefactory [options]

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

async function main(): Promise<void> {
  const { values } = parseArgs({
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
  const factory = new Factory(store, runner, new SkillLibrary(path.join(home, "agents")), { mcpServer: values.demo ? undefined : mcpServer });
  demo?.attach((t, action, args) => factory.agentAction(t, action, args));
  const token = loadToken(home);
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
