import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** Commands that get a project ready and prove it works. */
export interface ProjectCommands {
  /** Installs dependencies, run once in each new worktree. */
  setup?: string;
  /** Runs the tests, run after every build before review. */
  check?: string;
}

/** Settings value that turns a command off. */
export const NONE = "none";

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Guess how to install and test a project from the files in it. Covers the common setups; Settings can say otherwise. */
export function detectCommands(dir: string): ProjectCommands {
  const has = (f: string) => existsSync(path.join(dir, f));
  const pkg = has("package.json") ? readJson(path.join(dir, "package.json")) : undefined;
  if (pkg) {
    const pm = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lockb") || has("bun.lock") ? "bun" : "npm";
    const setup = pm === "npm" ? (has("package-lock.json") ? "npm ci" : "npm install") : `${pm} install`;
    const test = (pkg.scripts as Record<string, unknown> | undefined)?.test;
    const realTest = typeof test === "string" && test.trim() && !/no test specified/i.test(test);
    return { setup, check: realTest ? (pm === "bun" ? "bun run test" : `${pm} test`) : undefined };
  }
  if (has("Cargo.toml")) return { check: "cargo test" };
  if (has("go.mod")) return { check: "go test ./..." };
  const py = ["pyproject.toml", "requirements.txt", "requirements-dev.txt", "setup.cfg", "pytest.ini", "tox.ini"]
    .filter(has)
    .some((f) => /pytest/.test(readFileSync(path.join(dir, f), "utf8")));
  if (py || has("pytest.ini")) return { check: `${process.platform === "win32" ? "python" : "python3"} -m pytest -q` };
  if (has("Makefile") && /^test\s*:/m.test(readFileSync(path.join(dir, "Makefile"), "utf8"))) return { check: "make test" };
  return {};
}

/** The command to use: what Settings say, or the detected one when Settings are empty. "none" turns it off. */
export function chooseCommand(configured: string | undefined, detected: string | undefined): string | undefined {
  const c = configured?.trim();
  if (c?.toLowerCase() === NONE) return undefined;
  return c || detected;
}

export interface CommandResult {
  ok: boolean;
  code: number | null;
  /** The end of what it printed, stdout and stderr together. */
  output: string;
  timedOut: boolean;
  ms: number;
}

const KEEP = 12_000;

/** Run a shell command in a folder, keeping the tail of its output. Kills the whole process tree on timeout or abort. */
export function runCommand(command: string, cwd: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32",
      env: { ...process.env, CI: "1", FORCE_COLOR: "0", NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const add = (d: Buffer) => {
      output += d.toString();
      if (output.length > KEEP * 2) output = output.slice(-KEEP);
    };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    let timedOut = false;
    const kill = () => {
      if (child.exitCode !== null || !child.pid) return;
      try {
        if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
        else process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs ?? 15 * 60_000);
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort);
    const done = (code: number | null, err?: Error) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      if (err) output += `\n${err.message}`;
      resolve({ ok: code === 0 && !timedOut && !opts.signal?.aborted, code, output: output.slice(-KEEP).trimEnd(), timedOut, ms: Date.now() - started });
    };
    child.on("error", (err) => done(null, err));
    child.on("close", (code) => done(code));
  });
}

/** The last lines of some output, for a card's terminal or a builder's notes. */
export function tail(text: string, lines: number): string {
  return text.split(/\r?\n/).slice(-lines).join("\n");
}
