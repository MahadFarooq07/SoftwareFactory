// Records the README walkthrough videos: a terminal on the left (real CLI output), the board on the right,
// with captions. Needs Playwright and ffmpeg. Usage: node scripts/videos/record.cjs [getting-started|agents|your-repo]
// Writes docs/videos/<name>.mp4 and a .png poster for each.
const { chromium } = require("playwright");
const { spawn, execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const ROOT = path.resolve(__dirname, "../..");
const CLI = path.join(ROOT, "dist/cli.js");
const WORK = path.join(os.tmpdir(), "sf-studio");
fs.mkdirSync(WORK, { recursive: true });
const W = 1600, H = 900;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function session(name, fn) {
  const home = path.join(WORK, `home-${name}`);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(path.join(WORK, `raw-${name}`), { recursive: true, force: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, recordVideo: { dir: path.join(WORK, `raw-${name}`), size: { width: W, height: H } } });
  const page = await ctx.newPage();
  await page.goto(`file://${path.join(__dirname, "stage.html")}`);
  const procs = [];
  const pipe = (child) => {
    const push = (d) => page.evaluate((s) => window.term.write(s), d.toString()).catch(() => {});
    child.stdout.on("data", push);
    child.stderr.on("data", push);
  };
  const run = (args, env = {}) => {
    const child = spawn("node", [CLI, ...args], { env: { ...process.env, FORCE_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    procs.push(child);
    pipe(child);
    return child;
  };
  const board = () => page.frameLocator("#board");
  const cap = (t, s) => page.evaluate(([a, b]) => window.caption(a, b), [t, s]);
  const title = (a, b) => page.evaluate(([x, y]) => window.title(x, y), [a, b]);
  const layout = async (full) => {
    await page.evaluate((f) => window.layout(f), full);
  };
  const type = (cmd) => page.evaluate((c) => window.term.type(c), cmd);
  try {
    await fn({ page, board, cap, title, layout, type, run, home });
  } finally {
    for (const p of procs) p.kill("SIGINT");
    await ctx.close();
    await browser.close();
  }
  const raw = fs.readdirSync(path.join(WORK, `raw-${name}`)).find((f) => f.endsWith(".webm"));
  return path.join(path.join(WORK, `raw-${name}`), raw);
}

async function startBoard({ page, type, run, home, cap }, demo = true) {
  await type(`npx github:MahadFarooq07/SoftwareFactory${demo ? " --demo" : ""}`);
  const child = run(["--no-open", "--port", "4141", "--home", home, ...(demo ? ["--demo"] : [])]);
  let link = "";
  await new Promise((resolve) => child.stdout.on("data", (d) => { const m = /http\S+#token=\S+/.exec(d.toString()); if (m) { link = m[0]; resolve(); } }));
  await sleep(1200);
  await page.evaluate((u) => (document.getElementById("board").src = u), link);
  await sleep(1500);
  return link;
}

async function addCard(board, text) {
  await board().locator(".add-card-btn").click();
  await sleep(300);
  await board().locator(".composer textarea").pressSequentially(text, { delay: 35 });
  await board().locator(".composer textarea").press("Enter");
  await sleep(500);
  await board().locator(".composer textarea").press("Escape").catch(() => {});
}

const videos = {
  async "getting-started"(s) {
    const { board, cap, title, layout, page } = s;
    await title("SoftwareFactory", "Getting started in one minute");
    await sleep(2500);
    await title();
    await cap("1. Start the board with one command", "Drop --demo to use your own Claude Code login");
    await startBoard(s);
    await sleep(1500);
    await cap("2. It opens in your browser", "Your agents are in the sidebar: two builders and a reviewer");
    await sleep(3000);
    await layout(true);
    await cap("3. Add a card", "Describe what you want built");
    await addCard(board, "Build a signup API and a signup page");
    await sleep(800);
    await addCard(board, "Add dark mode");
    await sleep(1000);
    await cap("4. An agent picks it up and splits it into subtasks", "Free agents build them, in order");
    await sleep(6000);
    await cap("5. Click a card to open it", "What happens next is at the top; below is its terminal, live");
    await board().locator(".card", { hasText: "Build a signup API" }).filter({ hasNotText: "and a signup page" }).first().click();
    await sleep(4000);
    await cap("6. Type to talk to the agent while it works");
    await board().locator(".term-input").pressSequentially("Return 400 when the email is missing", { delay: 35 });
    await board().locator(".term-input").press("Enter");
    await sleep(4500);
    await board().locator(".term-input").blur();
    await board().locator(".card-back .close").click();
    await cap("7. Agents show their work with screenshots", "On a laptop and a phone. The board also runs the tests before anyone reviews it");
    const dark = board().locator(".card", { hasText: "Add dark mode" });
    await dark.locator(".card-cover img").waitFor({ timeout: 30000 }).catch(() => {});
    await sleep(1500);
    await dark.click();
    await sleep(1500);
    await board().locator(".shot").first().click().catch(() => {});
    await sleep(2500);
    await page.keyboard.press("ArrowRight");
    await sleep(2500);
    await page.keyboard.press("Escape");
    await sleep(400);
    await page.keyboard.press("Escape");
    await cap("8. A reviewer agent checks the work", "It approves it, or sends it back with notes");
    const approved = board().locator(".card", { hasText: "Approved by" }).first();
    await approved.waitFor({ timeout: 25000 }).catch(() => {});
    await sleep(1500);
    await cap("9. Cards waiting on you get a colored edge", "Open one and press Approve. Needs you at the top lists them all");
    await approved.click().catch(() => {});
    await sleep(1500);
    await board().locator("button", { hasText: "Approve" }).first().click().catch(() => {});
    await sleep(3000);
    await cap();
    await title("That's it", "npx github:MahadFarooq07/SoftwareFactory");
    await sleep(3000);
  },

  async agents(s) {
    const { board, cap, title, layout, type, run, page } = s;
    await title("Agents", "Personas, skills, models, and a terminal of their own");
    await sleep(2500);
    await title();
    await startBoard(s);
    await layout(true);
    await cap("Click an agent to open its editor");
    await board().locator(".agent", { hasText: "Ada" }).click();
    await sleep(2000);
    await cap("Pick its model and what it's allowed to do");
    await board().locator("select[name=model]").selectOption("sonnet");
    await sleep(800);
    await board().locator("input[name=cap-web]").uncheck();
    await sleep(1500);
    await cap("Give it a persona", "Who it is and how it works");
    await board().locator("textarea[name=role]").pressSequentially("You are a careful backend engineer. You write tests first.", { delay: 25 });
    await sleep(1000);
    await cap("Upload skills", "Markdown files with instructions it should follow");
    await board().locator("#skill-file").setInputFiles(path.join(__dirname, "skill.md"));
    await sleep(2500);
    await cap("Make an invite to run it in its own terminal");
    await board().locator("#invite-make").scrollIntoViewIfNeeded();
    await board().locator("#invite-make").click();
    await sleep(2500);
    const cmd = (await board().locator("#invite-command").textContent()).trim();
    await board().locator("#agent-form button[type=submit]").click();
    await sleep(800);
    await layout(false);
    await page.evaluate(() => { window.term.clear(); window.term.name("Ada's terminal"); });
    await cap("Paste the command into a new terminal", "That terminal is now Ada");
    await type(cmd.replace("npx github:MahadFarooq07/SoftwareFactory", "npx github:MahadFarooq07/SoftwareFactory"));
    run(["agent", cmd.split(" ").pop()]);
    await sleep(3000);
    await cap("Add a card: Ada works on it in her terminal", "The card shows the same session");
    await addCard(board, "Add a health check endpoint");
    await sleep(14000);
    await cap();
    await title("Every agent, your way", "Click an agent on the board to set it up");
    await sleep(3000);
  },

  async "your-repo"(s) {
    const { board, cap, title, layout, type, page } = s;
    const repo = path.join(WORK, "my-app");
    fs.rmSync(repo, { recursive: true, force: true });
    execSync(`git init -q -b main ${repo} && cd ${repo} && echo '# my app' > README.md && git add . && git -c user.name=me -c user.email=me@example.com commit -qm init`);
    await title("Work on your own repo", "Every card gets its own branch, and ends in a pull request");
    await sleep(2500);
    await title();
    await startBoard(s);
    await layout(true);
    await cap("Open Settings and set your git repository");
    await board().locator("#open-settings").click();
    await sleep(800);
    await board().locator("input[name=repoPath]").pressSequentially(repo, { delay: 30 });
    await sleep(800);
    await board().locator("#settings-form button[type=submit]").click();
    await sleep(1500);
    await cap("Add a card", "It gets its own branch and folder, so agents never clash");
    await addCard(board, "Add a contact form");
    await sleep(1500);
    await cap("Or add your GitHub issues as cards", "One click, or label them and they arrive by themselves");
    await board().locator("[aria-label='Add open GitHub issues as cards']").click();
    await sleep(2500);
    await board().locator(".card", { hasText: "Add a contact form" }).click();
    await sleep(1200);
    await board().locator(".meta").evaluate((el) => el.scrollIntoView({ block: "center" }));
    await cap("The card shows its branch", "With Claude Code and gh signed in, the builder pushes it and opens a pull request");
    await sleep(6000);
    await board().locator(".card-back .close").click();
    await layout(false);
    await page.evaluate(() => window.term.clear());
    await cap("Your repo now has a branch for the card");
    await type(`git -C ${repo} branch`);
    await page.evaluate((s) => window.term.write(s), execSync(`git -C ${repo} branch`).toString());
    await sleep(4000);
    await layout(true);
    await cap("The card follows its pull request", "Failing checks and your PR comments go back to the builder; screenshots go on the PR; merged moves it to Done");
    await board().locator(".card", { hasText: "Add a contact form" }).locator(".pr-badge.ok").waitFor({ timeout: 60000 }).catch(() => {});
    await sleep(3000);
    await cap("Turn on auto-merge in Settings", "The board merges the PR once the card is Done and its checks pass");
    await board().locator("#open-settings").click();
    await sleep(800);
    await board().locator("#settings-form").waitFor({ state: "visible" });
    await board().locator("input[name=autoMerge]").check();
    await sleep(2500);
    await board().locator("#settings-form button[type=submit]").click();
    await sleep(1500);
    await cap();
    await title("One card, one branch, one pull request");
    await sleep(3000);
  },
};

(async () => {
  const only = process.argv[2];
  for (const [name, fn] of Object.entries(videos)) {
    if (only && only !== name) continue;
    const file = await session(name, fn);
    const out = path.join(ROOT, "docs/videos", name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    execSync(`ffmpeg -v error -y -i "${file}" -vf "scale=1280:-2,fps=24" -c:v libx264 -preset slow -crf 28 -pix_fmt yuv420p -movflags +faststart -an "${out}.mp4"`);
    execSync(`ffmpeg -v error -y -sseof -20 -i "${out}.mp4" -vframes 1 -vf scale=640:-2 "${out}.png"`);
    console.log("recorded", `${out}.mp4`);
  }
})();
