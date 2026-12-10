// Records the README GIF: the board in demo mode, agents splitting, building, screenshotting and reviewing cards.
// Needs Playwright and ffmpeg. Usage: node scripts/videos/gif.cjs  ->  docs/demo.gif
const { chromium } = require("playwright");
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const WORK = path.join(os.tmpdir(), "sf-gif");
const W = 1280, H = 760;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.rmSync(WORK, { recursive: true, force: true });
  const board = spawn("node", [path.join(ROOT, "dist/cli.js"), "--demo", "--no-open", "--port", "4143", "--home", path.join(WORK, "home")], { stdio: ["ignore", "pipe", "inherit"] });
  const link = await new Promise((resolve) => board.stdout.on("data", (d) => { const m = /http\S+#token=\S+/.exec(d.toString()); if (m) resolve(m[0]); }));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, colorScheme: "light", recordVideo: { dir: path.join(WORK, "raw"), size: { width: W, height: H } } });
  const page = await ctx.newPage();
  try {
    await page.goto(link);
    await sleep(1500);
    const add = async (title) => {
      const welcome = page.locator(".welcome input");
      if (await welcome.isVisible()) {
        await welcome.pressSequentially(title, { delay: 30 });
        return welcome.press("Enter");
      }
      await page.locator(".add-card-btn").click();
      await page.locator(".composer textarea").pressSequentially(title, { delay: 30 });
      await page.locator(".composer textarea").press("Enter");
      await page.locator(".composer textarea").press("Escape").catch(() => {});
    };
    await add("Build a signup API and a signup page");
    await sleep(800);
    await add("Add dark mode");
    await page.locator(".card", { hasText: "Add dark mode" }).locator(".card-cover img").waitFor({ timeout: 60000 });
    await sleep(2500);
    await page.locator(".card", { hasText: "Add dark mode" }).click();
    await sleep(2500);
    await page.locator(".shot").first().click();
    await sleep(2500);
    await page.keyboard.press("ArrowRight");
    await sleep(2500);
    await page.keyboard.press("Escape");
    await sleep(600);
    await page.keyboard.press("Escape");
    await sleep(7000);
    await page.locator(".view.you").click();
    await sleep(2500);
    await page.locator(".view.all").click();
    await sleep(1500);
  } finally {
    await ctx.close();
    await browser.close();
    board.kill("SIGINT");
  }
  const raw = path.join(WORK, "raw", fs.readdirSync(path.join(WORK, "raw")).find((f) => f.endsWith(".webm")));
  const out = path.join(ROOT, "docs/demo.gif");
  execSync(`ffmpeg -loglevel error -y -i ${raw} -vf "fps=6,scale=900:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=bayer:bayer_scale=4" ${out}`);
  console.log(`recorded ${out} (${Math.round(fs.statSync(out).size / 1024)} KB)`);
})();
