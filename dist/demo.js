import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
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
            });
            steps.push(tool("Bash: npm test"), output(" ✓ 8 tests passed\n\nTest Files  2 passed (2)\n     Tests  8 passed (8)\n  Duration  1.2s"), say("All tests pass."));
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
