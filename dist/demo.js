import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
/**
 * Pretend agents for trying the board without Claude Code (`--demo`). They narrate a few steps,
 * write NOTES.md, split cards whose title has " and " into subtasks, and review each other's work
 * through the same board actions real agents use.
 */
export class DemoRunner {
    stepMs;
    act;
    reviewed = new Set();
    prs = 0;
    constructor(stepMs = 1200) {
        this.stepMs = stepMs;
    }
    /** Give the demo agents the board, like the MCP server gives it to real ones. */
    attach(act) {
        this.act = act;
    }
    run(opts) {
        const card = /# Card (\w+): (.*)/.exec(opts.prompt);
        const id = card?.[1] ?? "";
        const title = card?.[2] ?? "the task";
        const review = opts.prompt.includes("You are a reviewer");
        const integrating = opts.prompt.includes("they are all done");
        const resumed = opts.prompt.includes("sent back with these notes");
        const act = (action, args) => (this.act && opts.boardToken ? this.act(opts.boardToken, action, args) : undefined);
        const parts = title.split(/\s+and\s+/i);
        const split = !review && !integrating && !resumed && parts.length > 1;
        const say = (text) => () => opts.onEvent({ type: "text", text });
        const tool = (text) => () => opts.onEvent({ type: "tool", text });
        const think = (text) => () => opts.onEvent({ type: "thinking", text });
        const output = (text) => () => opts.onEvent({ type: "output", text });
        const steps = [() => opts.onEvent({ type: "session", sessionId: opts.sessionId ?? `demo-${Date.now().toString(36)}` })];
        if (review) {
            const firstLook = !this.reviewed.has(id);
            this.reviewed.add(id);
            steps.push(think(`I should check that "${title}" does what the card asks.\nFirst read the notes, then run the tests and look at the edge cases.`), say(`Reviewing: ${title}`), tool("Read: NOTES.md"), tool("Bash: npm test"), output(" ✓ 12 tests passed\n ✓ lint clean\n\nTest Files  3 passed (3)\n     Tests  12 passed (12)"));
            steps.push(() => firstLook && id.charCodeAt(0) % 2 === 0
                ? act("review_request_changes", { notes: "1. Add a usage example to NOTES.md\n2. Cover the empty-input case with a test" })
                : act("review_approve", { summary: "Runs, tests pass, and it does what the card asks." }));
        }
        else if (split) {
            steps.push(think(`"${title}" is really ${parts.length} jobs. The first has to exist before the second can use it, so I'll split it and order them.`));
            steps.push(say(`This is two pieces of work. Splitting "${title}".`));
            steps.push(() => {
                const first = act("card_create", { title: parts[0].trim(), description: `Part of: ${title}` });
                act("card_create", { title: parts.slice(1).join(" and ").trim(), description: `Part of: ${title}`, depends_on: first?.created ? [first.created] : [] });
            });
            steps.push(tool("board_view"));
        }
        else {
            steps.push(think(integrating ? "All the subtasks are done. I need to merge them and check the whole thing works end to end." : resumed ? "The reviewer left notes. I'll go through them one by one." : `Plan for "${title}":\n1. Look at what is in the folder\n2. Write the code\n3. Run the tests`));
            steps.push(say(integrating ? `Putting the subtasks of "${title}" together` : resumed ? "Working through the review notes" : `Reading the card: ${title}`));
            steps.push(tool("Write: NOTES.md"), () => {
                mkdirSync(opts.cwd, { recursive: true });
                writeFileSync(path.join(opts.cwd, "NOTES.md"), `# ${title}\n\nDemo run at ${new Date().toISOString()}.\n`);
                // A tiny test suite, so the board's own test run has something to run.
                writeFileSync(path.join(opts.cwd, "package.json"), JSON.stringify({ name: "demo", private: true, scripts: { test: "node test.js" } }, null, 2));
                writeFileSync(path.join(opts.cwd, "test.js"), 'console.log("✓ renders the page\\n✓ handles empty input\\n✓ works on a phone\\n\\n3 tests passed");\n');
            });
            steps.push(tool("Bash: npm test"), output(" ✓ 8 tests passed\n\nTest Files  2 passed (2)\n     Tests  8 passed (8)\n  Duration  1.2s"), say("All tests pass."));
            const page = path.join(opts.cwd, "index.html");
            const shot = (width, caption) => () => {
                try {
                    void Promise.resolve(act("card_screenshot", { url: pathToFileURL(page).href, caption, width, height: width < 600 ? 844 : 800 })).catch(() => undefined);
                }
                catch {
                    /* screenshots off on this board */
                }
            };
            const when = resumed ? "After the review notes: " : integrating ? "All parts together: " : "";
            steps.push(tool("Write: index.html"), () => writeFileSync(page, demoPage(title)), think("Let me look at it in a browser to check everything fits, on a laptop and on a phone."), tool("card_screenshot: desktop, 1280px"), shot(1280, `${when}${title}, on a laptop (1280px)`), tool("card_screenshot: phone, 390px"), shot(390, `${when}${title}, on a phone (390px)`), say("Checked both screenshots: nothing cut off or overlapping."));
            if (!resumed && !opts.prompt.includes("Part of:")) {
                steps.push(tool("Bash: gh pr create"), () => act("card_set_pr", { url: `https://example.com/demo/pull/${++this.prs}` }));
            }
        }
        opts.attachInput?.((text) => {
            setTimeout(() => {
                opts.onEvent({ type: "thinking", text: `The person says: "${text}". I'll fold that into what I'm doing.` });
                opts.onEvent({ type: "text", text: `Got it: ${text}` });
            }, Math.min(this.stepMs, 400));
            return true;
        });
        return new Promise((resolve) => {
            let i = 0;
            const timer = setInterval(() => {
                if (i < steps.length)
                    return steps[i++]();
                clearInterval(timer);
                const summary = review
                    ? "Review done."
                    : split
                        ? `Split "${title}" into ${parts.length} subtasks.`
                        : `Demo finished "${title}". This was a pretend run: start without --demo to use Claude Code.`;
                resolve({ ok: true, summary, costUsd: 0 });
            }, this.stepMs);
            opts.signal.addEventListener("abort", () => {
                clearInterval(timer);
                resolve({ ok: false, cancelled: true, summary: "Cancelled." });
            });
        });
    }
}
function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
/** The page a demo agent "builds", so its screenshots show something. */
export function demoPage(title) {
    const dark = /dark/i.test(title);
    const hues = [245, 172, 330, 24, 212];
    let n = 0;
    for (const ch of title)
        n = (n * 31 + ch.charCodeAt(0)) >>> 0;
    const hue = hues[n % hues.length];
    const t = escapeHtml(title);
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${t}</title><style>
*{box-sizing:border-box}body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:${dark ? "#0f1117" : "#f7f8fb"};color:${dark ? "#e6e8ee" : "#1c2030"}}
header{display:flex;align-items:center;justify-content:space-between;padding:16px 6vw;background:${dark ? "#161922" : "#fff"};border-bottom:1px solid ${dark ? "#262a36" : "#e4e7ee"}}
.logo{font-weight:700;color:hsl(${hue} 70% ${dark ? 70 : 45}%)}nav a{margin-left:20px;color:inherit;opacity:.7;text-decoration:none;font-size:14px}
main{display:grid;grid-template-columns:minmax(0,1.1fr) minmax(0,.9fr);gap:48px;padding:64px 6vw;align-items:start}
h1{font-size:clamp(28px,4vw,44px);line-height:1.1;margin:0 0 16px;letter-spacing:-.02em}p{margin:0 0 28px;opacity:.75;max-width:46ch}
label{display:block;font-size:13px;font-weight:600;margin:0 0 6px}input{width:100%;padding:12px 14px;border-radius:10px;border:1px solid ${dark ? "#2c3140" : "#d7dbe5"};background:${dark ? "#12151d" : "#fff"};color:inherit;font:inherit;margin-bottom:16px}
button{padding:12px 22px;border:0;border-radius:10px;background:hsl(${hue} 70% 50%);color:#fff;font:600 15px system-ui}
.card{background:${dark ? "#161922" : "#fff"};border:1px solid ${dark ? "#262a36" : "#e4e7ee"};border-radius:16px;padding:24px;box-shadow:0 10px 30px rgb(0 0 0 / ${dark ? 30 : 6}%)}
.card h2{margin:0 0 12px;font-size:16px}.row{display:flex;justify-content:space-between;padding:10px 0;border-top:1px solid ${dark ? "#262a36" : "#eef0f4"};font-size:14px}.ok{color:hsl(150 60% ${dark ? 60 : 38}%);font-weight:600}
@media (max-width:700px){nav{display:none}main{grid-template-columns:1fr;padding:32px 20px;gap:28px}}
</style></head><body><header><span class="logo">Acme</span><nav><a href="#">Product</a><a href="#">Pricing</a><a href="#">Sign in</a></nav></header>
<main><section><h1>${t}</h1><p>Built by a demo agent on SoftwareFactory. This page is what its screenshots show.</p>
<label for="e">Email</label><input id="e" placeholder="you@example.com"><label for="p">Password</label><input id="p" type="password" placeholder="At least 8 characters"><button>Continue</button></section>
<aside class="card"><h2>Checks</h2><div class="row"><span>Tests</span><span class="ok">8 passed</span></div><div class="row"><span>Phone layout</span><span class="ok">Fits</span></div><div class="row"><span>Dark mode</span><span class="ok">${dark ? "On" : "Ready"}</span></div></aside></main></body></html>`;
}
