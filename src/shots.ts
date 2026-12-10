import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Canvas } from "./png.ts";

/** Image types a card can show. SVG is left out on purpose: it can carry scripts. */
export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" } as const;
export type ImageType = keyof typeof IMAGE_TYPES;

export const MAX_SHOT_BYTES = 10_000_000;
export const MAX_SHOTS_PER_CARD = 60;

/** What kind of image the bytes are, from their first bytes, or undefined if they aren't one we show. */
export function imageType(b: Buffer): ImageType | undefined {
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length > 6 && (b.subarray(0, 6).toString("latin1") === "GIF87a" || b.subarray(0, 6).toString("latin1") === "GIF89a")) return "gif";
  if (b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  return undefined;
}

/** Width and height of a PNG, read from its header. */
export function pngSize(b: Buffer): { width: number; height: number } | undefined {
  if (imageType(b) !== "png" || b.length < 24) return undefined;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

const TASK_ID = /^[\w-]{1,64}$/;
const FILE = /^[\w-]{1,64}\.(png|jpg|gif|webp)$/;

/** Screenshots and other images attached to cards, kept in one folder per card. */
export class ShotStore {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
  }

  dir(taskId: string): string {
    if (!TASK_ID.test(taskId)) throw new Error("Bad card id");
    return path.join(this.root, taskId);
  }

  /** Save image bytes for a card. Returns the stored file's name. */
  save(taskId: string, bytes: Buffer): { file: string; path: string } {
    if (bytes.length > MAX_SHOT_BYTES) throw new Error(`Images can be at most ${MAX_SHOT_BYTES / 1_000_000} MB`);
    const type = imageType(bytes);
    if (!type) throw new Error("That file isn't a PNG, JPEG, GIF or WebP image");
    const dir = this.dir(taskId);
    mkdirSync(dir, { recursive: true });
    const file = `${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.${type}`;
    const full = path.join(dir, file);
    writeFileSync(full, bytes);
    return { file, path: full };
  }

  /** Full path of a stored file, or undefined if the name isn't one of ours. */
  path(taskId: string, file: string): string | undefined {
    if (!TASK_ID.test(taskId) || !FILE.test(file)) return undefined;
    return path.join(this.root, taskId, file);
  }

  read(taskId: string, file: string): { bytes: Buffer; type: string } | undefined {
    const full = this.path(taskId, file);
    if (!full || !existsSync(full)) return undefined;
    const bytes = readFileSync(full);
    const type = imageType(bytes);
    return type ? { bytes, type: IMAGE_TYPES[type] } : undefined;
  }

  removeCard(taskId: string): void {
    if (TASK_ID.test(taskId)) rmSync(path.join(this.root, taskId), { recursive: true, force: true });
  }
}

/** Takes a picture of a web page. */
export interface Shooter {
  /** Why screenshots can't be taken, or undefined when they can. */
  unavailable(): string | undefined;
  shoot(opts: { url: string; width: number; height: number; signal?: AbortSignal }): Promise<Buffer>;
}

/** Where Chrome, Edge or Chromium usually live, by platform. */
function candidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env["LOCALAPPDATA"]].filter((x): x is string => Boolean(x));
    return roots.flatMap((r) => [
      path.join(r, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(r, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(r, "Chromium", "Application", "chrome.exe"),
      path.join(r, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
    ]);
  }
  if (platform === "darwin") {
    return [
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    ];
  }
  const dirs = (env.PATH ?? "/usr/bin:/usr/local/bin").split(path.delimiter);
  const names = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"];
  return [...names.flatMap((n) => dirs.map((d) => path.join(d, n))), "/snap/bin/chromium"];
}

/** A Chrome-family browser on this machine, for headless screenshots. SOFTWAREFACTORY_BROWSER wins. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | undefined {
  const own = env.SOFTWAREFACTORY_BROWSER?.trim();
  if (own) return existsSync(own) ? own : undefined;
  return candidates(platform, env).find((p) => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  });
}

/**
 * Screenshots with the person's own Chrome, Edge or Chromium, run headless. No extra downloads.
 * `chrome --headless --screenshot` loads the page, waits for it to settle, and writes a PNG.
 */
export class BrowserShooter implements Shooter {
  private readonly browser: string | undefined;
  constructor(browser: string | undefined = findBrowser()) {
    this.browser = browser;
  }

  unavailable(): string | undefined {
    return this.browser
      ? undefined
      : "No Chrome, Edge or Chromium was found on this computer, so the board can't take screenshots. Install one, or set SOFTWAREFACTORY_BROWSER to its path. You can still attach image files with card_attach.";
  }

  shoot(opts: { url: string; width: number; height: number; signal?: AbortSignal }): Promise<Buffer> {
    const why = this.unavailable();
    if (why) return Promise.reject(new Error(why));
    const dir = mkdtempSync(path.join(tmpdir(), "sf-shot-"));
    const out = path.join(dir, "shot.png");
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--mute-audio",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      `--user-data-dir=${path.join(dir, "profile")}`,
      `--window-size=${opts.width},${opts.height}`,
      "--virtual-time-budget=8000",
      `--screenshot=${out}`,
    ];
    // Chrome refuses to run as root with its sandbox on (containers, CI).
    if (process.platform === "linux" && process.getuid?.() === 0) args.push("--no-sandbox");
    args.push(opts.url);
    return new Promise<Buffer>((resolve, reject) => {
      execFile(this.browser!, args, { timeout: 60_000, windowsHide: true, signal: opts.signal }, (err, _stdout, stderr) => {
        try {
          if (existsSync(out)) resolve(readFileSync(out));
          else reject(new Error(`The browser didn't save a screenshot${err ? `: ${(stderr || err.message).trim().split("\n").slice(-3).join(" ")}` : ""}`));
        } finally {
          rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
        }
      });
    });
  }
}

/** Only web pages and local files: no javascript:, data: or other schemes. */
export function checkShotUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("url must be a full address like http://localhost:3000 or file:///path/to/page.html");
  }
  if (!["http:", "https:", "file:"].includes(url.protocol)) throw new Error("url must start with http://, https:// or file://");
  return url.href;
}

/**
 * For demo mode on a computer without Chrome: draws a wireframe of a page instead of loading it,
 * so the board still shows what screenshots look like.
 */
export class SketchShooter implements Shooter {
  unavailable(): string | undefined {
    return undefined;
  }

  async shoot(opts: { url: string; width: number; height: number }): Promise<Buffer> {
    const { width: w, height: h } = opts;
    let hash = 0;
    for (const ch of opts.url) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
    const accents: Array<[number, number, number]> = [[79, 70, 229], [13, 148, 136], [219, 39, 119], [234, 88, 12], [37, 99, 235]];
    const accent = accents[hash % accents.length]!;
    const ink: [number, number, number] = [30, 34, 45];
    const soft: [number, number, number] = [226, 230, 238];
    const c = new Canvas(w, h, [248, 249, 252]);
    const pad = Math.max(20, Math.round(w * 0.06));
    c.rect(0, 0, w, 56, [255, 255, 255]);
    c.rect(0, 56, w, 1, soft);
    c.rect(pad, 20, 90, 16, accent);
    if (w > 600) for (let i = 0; i < 3; i++) c.rect(w - pad - 70 - i * 90, 24, 60, 8, soft);
    const col = Math.min(w - pad * 2, 560);
    const x = w > 900 ? pad : (w - col) / 2;
    c.rect(x, 100, Math.min(col, 420), 26, ink);
    c.rect(x, 140, Math.min(col, 300), 26, ink);
    for (let i = 0; i < 3; i++) c.rect(x, 190 + i * 18, col - i * 60, 8, [160, 166, 180]);
    for (let i = 0; i < 2; i++) {
      c.rect(x, 270 + i * 70, 80, 8, [120, 126, 140]);
      c.rect(x, 286 + i * 70, col, 40, [255, 255, 255]);
      c.frame(x, 286 + i * 70, col, 40, soft, 2);
    }
    c.rect(x, 430, 150, 42, accent);
    if (w > 900) {
      const px = x + col + pad;
      c.rect(px, 100, w - px - pad, Math.min(372, h - 140), [255, 255, 255]);
      c.frame(px, 100, w - px - pad, Math.min(372, h - 140), soft, 2);
      c.rect(px + 24, 124, (w - px - pad) * 0.5, 14, accent);
      for (let i = 0; i < 6; i++) c.rect(px + 24, 160 + i * 34, (w - px - pad - 48) * (0.9 - (i % 3) * 0.2), 10, soft);
    }
    return c.png();
  }
}
