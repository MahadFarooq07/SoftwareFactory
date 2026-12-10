import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { startServer, type RunningServer } from "../src/server.ts";
import { BrowserShooter, checkShotUrl, findBrowser, imageType, pngSize, ShotStore, SketchShooter, type Shooter } from "../src/shots.ts";
import { Store } from "../src/store.ts";
import { ControlledRunner, settings } from "./helpers.ts";

/** A plain white PNG of the given size. */
function png(width: number, height: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rows = Buffer.alloc((width * 3 + 1) * height, 0xff);
  for (let y = 0; y < height; y++) rows[y * (width * 3 + 1)] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

class FakeShooter implements Shooter {
  shots: Array<{ url: string; width: number; height: number }> = [];
  unavailable() {
    return undefined;
  }
  async shoot(o: { url: string; width: number; height: number }) {
    this.shots.push(o);
    return png(o.width, o.height);
  }
}

describe("images", () => {
  it("know an image from its first bytes", () => {
    expect(imageType(png(2, 2))).toBe("png");
    expect(imageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("jpg");
    expect(imageType(Buffer.from("GIF89a......"))).toBe("gif");
    expect(imageType(Buffer.from("<svg onload=alert(1)>"))).toBeUndefined();
    expect(pngSize(png(30, 20))).toEqual({ width: 30, height: 20 });
  });

  it("are stored per card, and only by names the store made", () => {
    const store = new ShotStore(mkdtempSync(path.join(tmpdir(), "sf-shots-")));
    const { file } = store.save("card1", png(4, 4));
    expect(store.read("card1", file)?.type).toBe("image/png");
    expect(store.path("card1", "../state.json")).toBeUndefined();
    expect(store.path("..", file)).toBeUndefined();
    expect(() => store.save("card1", Buffer.from("not an image"))).toThrow(/isn't a PNG/);
    store.removeCard("card1");
    expect(store.read("card1", file)).toBeUndefined();
  });

  it("only screenshot web pages and local files", () => {
    expect(checkShotUrl("http://localhost:3000/a")).toBe("http://localhost:3000/a");
    expect(() => checkShotUrl("javascript:alert(1)")).toThrow(/http/);
    expect(() => checkShotUrl("localhost:3000")).toThrow();
  });

  it("use the browser named in SOFTWAREFACTORY_BROWSER", () => {
    const fake = path.join(mkdtempSync(path.join(tmpdir(), "sf-br-")), "chrome");
    writeFileSync(fake, "");
    expect(findBrowser({ SOFTWAREFACTORY_BROWSER: fake }, "linux")).toBe(fake);
    expect(findBrowser({ SOFTWAREFACTORY_BROWSER: "/nowhere/chrome" }, "linux")).toBeUndefined();
    expect(new BrowserShooter("").unavailable()).toMatch(/No Chrome/);
  });

  it("sketch a page for demo boards without a browser", async () => {
    const bytes = await new SketchShooter().shoot({ url: "file:///demo/index.html", width: 390, height: 844 });
    expect(pngSize(bytes)).toEqual({ width: 390, height: 844 });
  });

  const browser = findBrowser();
  it.runIf(browser && !process.env.SF_SKIP_BROWSER)(
    "are taken with the real browser on this machine",
    async () => {
      const dir = mkdtempSync(path.join(tmpdir(), "sf-page-"));
      writeFileSync(path.join(dir, "page.html"), "<h1 style='color:#4f46e5'>Hello</h1>");
      const bytes = await new BrowserShooter(browser).shoot({ url: pathToFileURL(path.join(dir, "page.html")).href, width: 640, height: 400 });
      expect(pngSize(bytes)).toEqual({ width: 640, height: 400 });
    },
    90_000,
  );
});

const TOKEN = "s".repeat(32);
let running: RunningServer | undefined;
let factory: Factory | undefined;

afterEach(async () => {
  await factory?.stop();
  await running?.close();
  running = factory = undefined;
});

async function boot() {
  const home = mkdtempSync(path.join(tmpdir(), "sf-home-"));
  const store = Store.open(undefined, { ...settings, workspaceRoot: path.join(home, "work") });
  const runner = new ControlledRunner();
  const shooter = new FakeShooter();
  factory = new Factory(store, runner, undefined, { shots: new ShotStore(path.join(home, "shots")), shooter });
  factory.start();
  running = await startServer({ factory, token: TOKEN, webRoot: home, port: 0, version: "test", claude: { found: true, version: "1", demo: false } });
  const card = factory.createTask({ title: "Make a signup page" });
  await new Promise((r) => setTimeout(r, 0));
  const runToken = factory.runToken(card.id)!;
  const act = async (action: string, args: Record<string, unknown>) => {
    const res = await fetch(`${running!.url}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${runToken}` },
      body: JSON.stringify({ action, args }),
    });
    return (await res.json()) as { ok: boolean; result?: Record<string, unknown>; error?: string };
  };
  return { store, runner, shooter, card, act, url: running.url };
}

describe("agents attaching screenshots", () => {
  it("take a screenshot through the board tools, and the card shows it", async () => {
    const { store, shooter, card, act, url } = await boot();
    const r = await act("card_screenshot", { url: "http://localhost:5173/signup", caption: "Signup page on a phone", width: 390, height: 844 });
    expect(r.ok).toBe(true);
    expect(shooter.shots).toEqual([{ url: "http://localhost:5173/signup", width: 390, height: 844 }]);
    expect(r.result).toMatchObject({ width: 390, height: 844 });
    expect(String(r.result!.file)).toContain(card.id);

    const shot = store.getTask(card.id).shots![0]!;
    expect(shot).toMatchObject({ caption: "Signup page on a phone", url: "http://localhost:5173/signup", width: 390, height: 844, agentId: "agent-1" });
    expect(store.getTask(card.id).log.at(-1)?.text).toBe("Ada attached a screenshot: Signup page on a phone");

    const img = await fetch(`${url}/api/shots/${card.id}/${shot.file}?token=${TOKEN}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("content-security-policy")).toContain("sandbox");
    expect((await fetch(`${url}/api/shots/${card.id}/${shot.file}`)).status).toBe(404);
    expect((await fetch(`${url}/api/shots/${card.id}/${shot.file}?token=wrong`)).status).toBe(404);

    const got = await act("card_get", { card_id: card.id });
    expect((got.result!.screenshots as unknown[])[0]).toMatchObject({ caption: "Signup page on a phone" });
  });

  it("attach an image file from the card's folder, and refuse anything else", async () => {
    const { store, card, act } = await boot();
    const dir = store.getTask(card.id).workspace;
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "after.png"), png(10, 10));
    writeFileSync(path.join(dir, "notes.txt"), "hello");

    expect((await act("card_attach", { path: "after.png", caption: "After" })).ok).toBe(true);
    expect((await act("card_attach", { path: "notes.txt", caption: "Notes" })).error).toMatch(/isn't a PNG/);
    expect((await act("card_attach", { path: "missing.png", caption: "x" })).error).toMatch(/No file/);
    expect((await act("card_screenshot", { url: "javascript:alert(1)", caption: "x" })).error).toMatch(/http/);
    expect(store.getTask(card.id).shots).toHaveLength(1);
  });

  it("delete a card's screenshots with the card", async () => {
    const { store, card, act } = await boot();
    await act("card_screenshot", { url: "http://localhost:1/", caption: "Home" });
    const file = store.getTask(card.id).shots![0]!.file;
    expect(factory!.shots!.read(card.id, file)).toBeDefined();
    await factory!.deleteTask(card.id);
    expect(factory!.shots!.read(card.id, file)).toBeUndefined();
  });
});
