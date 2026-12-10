import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { currentBranch, ensureWorktree, removeWorktree } from "./git.js";
import { chooseCommand, detectCommands, runCommand, tail } from "./checks.js";
import { feedbackPrompt, reviewPrompt, taskPrompt } from "./prompts.js";
import { DEFAULT_LIMIT_WAIT_MS, LIMIT_ERROR, limitResetsAt } from "./limits.js";
import { actionable } from "./prs.js";
import { checkShotUrl, MAX_SHOTS_PER_CARD, pngSize } from "./shots.js";
import { CAPABILITY_TOOLS, COLUMN_TITLES } from "./types.js";
/** After this many automatic reviews of one card, a person decides. Stops endless ping-pong. */
export const MAX_AUTO_REVIEWS = 3;
/** After this many trips back to fix failing pull request checks, a person decides. */
export const MAX_CI_FIXES = 2;
/** After this many trips back because the project's tests failed on the board, the card goes to review anyway. */
export const MAX_CHECK_FIXES = 2;
/**
 * The team lead. Hands work to free agents and moves cards across the board:
 * To do -> In progress -> Review (a reviewer agent checks it) -> Done, or back to To do with notes.
 * Agents can split cards into subtasks and wire them in order through the board tools.
 */
/** How Claude Code reports that it has no working login. */
export const AUTH_ERROR = /(not|n't) (signed|logged) in|authenticat|invalid api key|please run \/login|log ?in (again|required)|OAuth token/i;
export class Factory {
    store;
    runner;
    skills;
    opts;
    active = new Map(); // by agent id
    running = false;
    boardUrl;
    /** Git commands on one repository run one at a time; parallel `worktree add`s fight over locks. */
    gitQueue = Promise.resolve();
    notice;
    prTimer;
    /** The Claude usage limit was hit: start nothing until then (ms since epoch). */
    limitUntil;
    limitTimer;
    checkingPrs;
    /** Cards whose tests the board is running now, after a build. */
    checking = new Map();
    checkRuns = new Set();
    constructor(store, runner, 
    /** Per-agent skills. Optional so tests can leave it out. */
    skills, opts = {}) {
        this.store = store;
        this.runner = runner;
        this.skills = skills;
        this.opts = opts;
        opts.terminals?.on("change", () => this.store.emit("change"));
    }
    get terminals() {
        return this.opts.terminals;
    }
    /** Cards' screenshots, if the board keeps them. */
    get shots() {
        return this.opts.shots;
    }
    get demo() {
        return Boolean(this.opts.demo);
    }
    get url() {
        return this.boardUrl;
    }
    /** A fresh invite for running an agent in its own terminal: the link and the command to paste. */
    agentInvite(agentId) {
        const agent = this.store.getAgent(agentId);
        if (!this.opts.terminals || !this.boardUrl)
            throw new Error("Agent terminals aren't available");
        const url = `${this.boardUrl}/agent/${this.opts.terminals.invite(agent.id)}`;
        return { url, command: `npx github:MahadFarooq07/SoftwareFactory agent ${url}` };
    }
    /** Where the board API listens, so agents' board tools can reach it. Set by the server. */
    setBoardUrl(url) {
        this.boardUrl = url;
    }
    start() {
        this.running = true;
        this.tick();
        if (this.opts.prs) {
            this.prTimer = setInterval(() => void this.checkPrs().then(() => this.autoImport()), this.opts.prPollMs ?? 60_000);
            this.prTimer.unref();
            void this.checkPrs().then(() => this.autoImport());
        }
    }
    /** Stop picking up work and cancel runs in progress. */
    async stop() {
        this.running = false;
        clearInterval(this.prTimer);
        clearTimeout(this.limitTimer);
        const runs = [...this.active.values()];
        for (const id of [...this.checking.keys()])
            this.stopChecks(id);
        for (const r of runs)
            r.controller.abort();
        await Promise.all([...runs.map((r) => r.done), ...this.checkRuns]);
    }
    /** Resolves when no agent is working. For tests and shutdown. */
    async idle() {
        while (this.active.size > 0 || this.checkRuns.size > 0) {
            await Promise.all([...[...this.active.values()].map((r) => r.done), ...this.checkRuns]);
            await new Promise((r) => setTimeout(r, 0));
        }
    }
    snapshot() {
        const agents = this.store.agents().map((a) => {
            const run = this.active.get(a.id);
            return {
                ...a,
                busy: Boolean(run),
                taskId: run?.taskId,
                doing: run?.kind,
                skills: this.skills?.list(a.id) ?? [],
                terminal: this.opts.terminals?.connected(a.id) ?? false,
            };
        });
        return {
            tasks: this.store.tasks(),
            agents,
            settings: this.store.settings,
            ...(this.notice ? { notice: this.notice } : {}),
            ...(this.limitUntil ? { limitUntil: new Date(this.limitUntil).toISOString() } : {}),
        };
    }
    // ---------------------------------------------------------------- scheduling
    runFor(taskId) {
        return [...this.active.values()].find((r) => r.taskId === taskId);
    }
    workspaceBusy(workspace) {
        return ([...this.active.values()].some((r) => this.findTask(r.taskId)?.workspace === workspace) ||
            [...this.checking.keys()].some((id) => this.findTask(id)?.workspace === workspace));
    }
    findTask(id) {
        return this.store.tasks().find((t) => t.id === id);
    }
    /** Cards it waits for that are not Done yet. Missing cards don't block. */
    blockers(t) {
        return t.dependsOn.map((id) => this.findTask(id)).filter((d) => Boolean(d) && d.status !== "done");
    }
    hasReviewer() {
        return this.store.agents().some((a) => a.duties.includes("review") && !a.paused);
    }
    nextFor(agent, duty) {
        const byAge = (a, b) => a.createdAt.localeCompare(b.createdAt);
        const candidates = this.store.tasks().filter((t) => !this.runFor(t.id) && !this.workspaceBusy(t.workspace));
        if (duty === "review") {
            // Don't review your own work when someone else could.
            const reviewable = candidates.filter((t) => t.status === "review" && t.needsReview).sort(byAge);
            const others = reviewable.filter((t) => t.runs.filter((r) => r.kind !== "review").at(-1)?.agentId !== agent.id);
            return others[0] ?? (this.reviewersOtherThan(agent) ? undefined : reviewable[0]);
        }
        return candidates.filter((t) => t.status === "todo" && this.blockers(t).length === 0).sort(byAge)[0];
    }
    reviewersOtherThan(agent) {
        return this.store.agents().some((a) => a.id !== agent.id && a.duties.includes("review") && !a.paused);
    }
    /** Give every free agent the next card it can work on. Reviews come first: they unblock the flow. */
    tick() {
        if (!this.running || this.limitUntil)
            return;
        let assigned = true;
        while (assigned) {
            assigned = false;
            for (const agent of this.store.agents()) {
                if (agent.paused || this.active.has(agent.id))
                    continue;
                for (const duty of ["review", "build"]) {
                    if (!agent.duties.includes(duty))
                        continue;
                    const task = this.nextFor(agent, duty);
                    if (!task)
                        continue;
                    this.startRun(agent, task, duty);
                    assigned = true;
                    break;
                }
            }
        }
    }
    mcpConfigFor(token) {
        if (!this.opts.mcpServer || !this.boardUrl)
            return undefined;
        const dir = path.join(tmpdir(), "softwarefactory-mcp");
        mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${token}.json`);
        const config = {
            mcpServers: {
                board: {
                    command: this.opts.mcpServer.command,
                    args: this.opts.mcpServer.args,
                    env: { SOFTWAREFACTORY_URL: this.boardUrl, SOFTWAREFACTORY_RUN_TOKEN: token },
                },
            },
        };
        writeFileSync(file, JSON.stringify(config), { mode: 0o600 });
        return file;
    }
    startRun(agent, task, kind) {
        const controller = new AbortController();
        const token = randomBytes(18).toString("base64url");
        const mcpConfig = this.mcpConfigFor(token);
        const children = this.store.tasks().filter((t) => t.parentId === task.id);
        const resuming = kind === "build" && Boolean(task.sessionId && task.feedback);
        const builder = this.store.agents().find((a) => a.id === task.runs.filter((r) => r.kind !== "review").at(-1)?.agentId);
        // Built when the run starts, after the worktree is ready (it can fill in the base branch).
        const prompt = () => {
            const t = this.store.getTask(task.id);
            if (kind === "review")
                return reviewPrompt(t, agent, builder);
            if (resuming)
                return feedbackPrompt(t);
            return taskPrompt(t, agent, { boardTools: Boolean(mcpConfig), subtasksDone: children.length ? children : undefined });
        };
        this.store.mutateTask(task.id, (t) => {
            if (kind === "build") {
                t.status = "in_progress";
                t.needsReview = false;
            }
            t.agentId = agent.id;
            t.runs.push({ agentId: agent.id, kind, startedAt: new Date().toISOString() });
        });
        const what = kind === "review" ? "is reviewing this" : `picked this up${resuming ? " with the review notes" : children.length ? " to put the subtasks together" : ""}`;
        this.store.log(task.id, "info", `${agent.name} ${what}.`);
        if (resuming)
            this.store.log(task.id, "user", task.feedback ?? "");
        const onEvent = (e) => {
            if (!this.findTask(task.id))
                return;
            if (e.type === "session") {
                if (kind === "build")
                    this.store.mutateTask(task.id, (t) => (t.sessionId = e.sessionId));
            }
            else {
                const kind = e.type === "stderr" || (e.type === "output" && e.error) ? "error" : e.type;
                this.store.log(task.id, kind, e.text, agent.id);
            }
        };
        const input = {};
        const runOptions = () => ({
            prompt: prompt(),
            cwd: task.workspace,
            sessionId: resuming ? task.sessionId : undefined,
            model: agent.model || undefined,
            pluginDir: this.skills?.pluginDirIfAny(agent.id),
            mcpConfig,
            boardToken: token,
            permissionMode: agent.permissionMode ?? this.store.settings.permissionMode,
            disallowedTools: (agent.blocked ?? []).flatMap((c) => CAPABILITY_TOOLS[c]),
            attachInput: (send) => (input.send = send),
            signal: controller.signal,
            onEvent,
        });
        let started;
        try {
            // An agent with its own terminal runs there; the rest run in the board's process.
            const runner = this.opts.terminals?.connected(agent.id) ? this.opts.terminals.runnerFor(agent.id) : this.runner;
            started = task.repo
                ? this.prepareWorktree(task.id)
                    .then((created) => (created ? this.setUp(task.id, controller.signal) : undefined))
                    .then(() => runner.run(runOptions()))
                : runner.run(runOptions());
        }
        catch (err) {
            started = Promise.reject(err);
        }
        const run = { taskId: task.id, kind, controller, token, input, done: Promise.resolve() };
        run.done = started
            .catch((err) => ({ ok: false, summary: `Agent crashed: ${err.message}` }))
            .then((result) => {
            this.active.delete(agent.id);
            const limited = !result.ok && !result.cancelled && (Boolean(result.limitResetsAt) || LIMIT_ERROR.test(result.summary));
            if (limited)
                this.hitLimit(result);
            else
                this.noteHealth(result);
            if (mcpConfig)
                rmSync(mcpConfig, { force: true });
            if (!this.findTask(task.id))
                return; // deleted while running
            if (limited)
                this.parkForLimit(task.id, kind, result);
            else if (kind === "review")
                this.finishReview(agent, task.id, run, result);
            else
                this.finishBuild(task.id, result);
        })
            .finally(() => this.tick());
        this.active.set(agent.id, run);
    }
    /** Spot runs that failed because Claude Code can't work at all, and say so on the board until a run works. */
    noteHealth(result) {
        const before = this.notice;
        if (result.ok)
            this.notice = undefined;
        else if (!result.cancelled && AUTH_ERROR.test(result.summary)) {
            this.notice = "Claude Code isn't signed in. Open a terminal, run claude, sign in, then press Run again on the card.";
        }
        else if (!result.cancelled && /not found|ENOENT/i.test(result.summary) && /claude/i.test(result.summary)) {
            this.notice = "Claude Code isn't installed. Run: npm install -g @anthropic-ai/claude-code, then run claude once to sign in.";
        }
        if (this.notice !== before)
            this.store.emit("change");
    }
    /** The subscription's usage limit was hit: hold all new work until it resets, then carry on by itself. */
    hitLimit(result) {
        const until = Math.max(result.limitResetsAt ?? limitResetsAt(result.summary) ?? Date.now() + DEFAULT_LIMIT_WAIT_MS, Date.now() + 60_000);
        if (this.limitUntil && this.limitUntil >= until)
            return;
        this.limitUntil = until;
        const time = new Date(until).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        this.notice = `Your Claude usage limit is reached. Agents wait and carry on by themselves at ${time}.`;
        clearTimeout(this.limitTimer);
        this.limitTimer = setTimeout(() => this.resumeNow(), until - Date.now() + 5_000);
        this.limitTimer.unref();
        this.store.emit("change");
    }
    /** Stop waiting for the usage limit and let agents pick up work again. */
    resumeNow() {
        clearTimeout(this.limitTimer);
        if (!this.limitUntil)
            return;
        this.limitUntil = undefined;
        this.notice = undefined;
        this.store.emit("change");
        this.tick();
    }
    /** A run cut short by the usage limit goes back where it was, to start again when the limit resets. */
    parkForLimit(taskId, kind, result) {
        this.closeRun(taskId, { ...result, ok: false, cancelled: true, summary: "Stopped at the Claude usage limit." });
        this.store.mutateTask(taskId, (t) => {
            if (result.sessionId)
                t.sessionId = result.sessionId;
            if (kind === "review")
                t.needsReview = true;
            else {
                t.status = "todo";
                if (t.sessionId)
                    t.feedback ??= "You were stopped by the usage limit. Carry on where you left off.";
            }
        });
        this.store.log(taskId, "info", kind === "review" ? "The review starts again when the limit resets." : "Back in To do. An agent picks it up again when the limit resets.");
    }
    withGit(fn) {
        const next = this.gitQueue.then(fn, fn);
        this.gitQueue = next.catch(() => undefined);
        return next;
    }
    /** Give a git card its own worktree on its own branch before an agent starts. */
    prepareWorktree(taskId) {
        return this.withGit(async () => {
            const t = this.store.getTask(taskId);
            if (!t.repo || !t.branch)
                return false;
            try {
                const base = t.base ?? (await currentBranch(t.repo));
                if (!t.base)
                    this.store.mutateTask(taskId, (x) => (x.base = base));
                if ((await ensureWorktree(t.repo, t.workspace, t.branch, base)) === "created") {
                    this.store.log(taskId, "info", `Made branch ${t.branch} from ${base}, in its own worktree.`);
                    return true;
                }
                return false;
            }
            catch (err) {
                throw new Error(`Couldn't set up the git worktree: ${err.message}`);
            }
        });
    }
    /** Install a new worktree's dependencies, so the agent can build and test straight away. A failure doesn't stop the run. */
    async setUp(taskId, signal) {
        const t = this.store.getTask(taskId);
        const command = chooseCommand(this.store.settings.setupCommand, detectCommands(t.workspace).setup);
        if (!command || signal.aborted)
            return;
        this.store.log(taskId, "info", `Installing dependencies: ${command}`);
        const r = await runCommand(command, t.workspace, { signal });
        if (signal.aborted || !this.findTask(taskId))
            return;
        if (r.ok)
            this.store.log(taskId, "info", `Installed in ${seconds(r.ms)}.`);
        else {
            this.store.log(taskId, "output", tail(r.output, 25));
            this.store.log(taskId, "error", `${command} ${r.timedOut ? "timed out" : "failed"}. The agent carries on and can fix it.`);
        }
    }
    /** The tests to run on a card's folder after its build, if there are any. */
    checkCommandFor(t) {
        return chooseCommand(this.store.settings.checkCommand, detectCommands(t.workspace).check);
    }
    /**
     * Run the project's tests on the card's folder before anyone reviews it. Failing tests go straight back
     * to the builder with the output, a couple of times; after that the card goes to review with the failure shown.
     */
    async runChecks(taskId, command, result) {
        const ctl = new AbortController();
        this.checking.set(taskId, ctl);
        const workspace = this.store.getTask(taskId).workspace;
        this.store.mutateTask(taskId, (t) => {
            t.checks = { command, state: "running", at: new Date().toISOString() };
            if (result.sessionId)
                t.sessionId = result.sessionId;
            t.feedback = undefined;
        });
        this.store.log(taskId, "info", `Running the tests: ${command}`);
        const r = await runCommand(command, workspace, { signal: ctl.signal });
        if (this.checking.get(taskId) === ctl)
            this.checking.delete(taskId);
        if (!this.findTask(taskId))
            return;
        if (ctl.signal.aborted) {
            this.store.mutateTask(taskId, (t) => (t.checks = undefined));
            return;
        }
        const at = new Date().toISOString();
        if (r.ok) {
            this.store.mutateTask(taskId, (t) => {
                t.checks = { command, state: "passed", at, ms: r.ms };
                t.checkFixes = 0;
            });
            this.store.log(taskId, "result", `Tests passed: ${command} (${seconds(r.ms)}).`);
            this.afterBuild(taskId, result);
            this.tick();
            return;
        }
        const out = tail(r.output, 60);
        this.store.mutateTask(taskId, (t) => (t.checks = { command, state: "failed", at, ms: r.ms, output: out }));
        this.store.log(taskId, "output", out);
        this.store.log(taskId, "error", `Tests failed: ${command} ${r.timedOut ? "timed out" : `exited with code ${r.code}`}.`);
        const t = this.store.getTask(taskId);
        if ((t.checkFixes ?? 0) < MAX_CHECK_FIXES && t.sessionId) {
            this.store.mutateTask(taskId, (x) => {
                x.checkFixes = (x.checkFixes ?? 0) + 1;
                x.feedback = `After you finished, the board ran \`${command}\` in your folder and it failed${r.timedOut ? " (it timed out)" : ""}. Find and fix the cause in the code (don't weaken or skip tests), run it yourself until it passes, then commit.\n\nThe end of its output:\n\`\`\`\n${tail(out, 40)}\n\`\`\``;
                x.status = "todo";
                x.needsReview = false;
            });
            this.store.log(taskId, "info", "Sent back to the builder to make the tests pass.");
        }
        else {
            this.store.log(taskId, "info", `The tests still fail after ${MAX_CHECK_FIXES} tries. On to review, with the failure shown.`);
            this.afterBuild(taskId, result);
        }
        this.tick();
    }
    stopChecks(taskId) {
        const ctl = this.checking.get(taskId);
        if (!ctl)
            return;
        this.checking.delete(taskId);
        ctl.abort();
    }
    /** A Done git card no longer needs its worktree folder. The branch stays (and its pull request). */
    retireWorktree(taskId) {
        const t = this.findTask(taskId);
        if (!t?.repo || t.status !== "done" || this.runFor(taskId))
            return;
        const { repo, workspace } = t;
        void this.withGit(async () => {
            if (await removeWorktree(repo, workspace))
                this.store.log(taskId, "info", `Removed its worktree folder. Branch ${t.branch} is kept.`);
        }).catch(() => undefined);
    }
    closeRun(taskId, result) {
        const cancelled = Boolean(result.cancelled);
        this.store.mutateTask(taskId, (t) => {
            const r = t.runs.at(-1);
            if (r) {
                r.endedAt = new Date().toISOString();
                r.outcome = cancelled ? "cancelled" : result.ok ? "success" : "error";
                r.summary = result.summary;
                if (result.costUsd !== undefined)
                    r.costUsd = result.costUsd;
            }
            t.agentId = undefined;
        });
        this.store.log(taskId, cancelled ? "info" : result.ok ? "result" : "error", result.summary);
        return cancelled;
    }
    finishBuild(taskId, result) {
        const cancelled = this.closeRun(taskId, result);
        if (cancelled)
            return; // whoever cancelled already moved the card
        const task = this.store.getTask(taskId);
        const split = this.store.tasks().some((c) => c.parentId === taskId && c.status !== "done");
        const command = result.ok && !split ? this.checkCommandFor(task) : undefined;
        if (!command)
            return this.afterBuild(taskId, result);
        const done = this.runChecks(taskId, command, result).catch((err) => {
            this.store.log(taskId, "error", `Couldn't run the tests: ${err.message}`);
            if (this.findTask(taskId))
                this.afterBuild(taskId, result);
        });
        this.checkRuns.add(done);
        void done.finally(() => this.checkRuns.delete(done));
    }
    /** Where a card goes after its build (and its tests): wait for its subtasks, or on to review. */
    afterBuild(taskId, result) {
        const reviews = this.store.getTask(taskId).runs.filter((r) => r.kind === "review").length;
        const open = this.store.tasks().filter((c) => c.parentId === taskId && c.status !== "done");
        this.store.mutateTask(taskId, (task) => {
            if (result.sessionId)
                task.sessionId = result.sessionId;
            task.feedback = undefined;
            if (open.length && result.ok) {
                // The agent split the card: wait in To do for the subtasks, then come back to integrate.
                task.status = "todo";
                task.dependsOn = [...new Set([...task.dependsOn, ...open.map((c) => c.id)])];
                return;
            }
            task.status = "review";
            task.needsReview = result.ok && this.hasReviewer() && reviews < MAX_AUTO_REVIEWS;
        });
        if (open.length && result.ok)
            this.store.log(taskId, "info", `Split into ${open.length} subtasks. This card waits in To do until they are Done.`);
        else if (result.ok && this.hasReviewer() && reviews >= MAX_AUTO_REVIEWS) {
            this.store.log(taskId, "info", `Reviewed ${MAX_AUTO_REVIEWS} times already. Over to you.`);
        }
    }
    finishReview(agent, taskId, run, result) {
        const cancelled = this.closeRun(taskId, result);
        if (cancelled) {
            this.store.mutateTask(taskId, (task) => (task.needsReview = task.status === "review"));
            return;
        }
        const d = run.decision;
        if (!d) {
            this.store.mutateTask(taskId, (task) => (task.needsReview = false));
            this.store.log(taskId, "info", `${agent.name} finished without approving or requesting changes. Over to you.`);
            return;
        }
        const at = new Date().toISOString();
        if (d.verdict === "approved") {
            // Subtasks go straight to Done so the team keeps moving; you give the final OK on the card they add up to.
            const toDone = this.store.settings.autoApprove || Boolean(this.store.getTask(taskId).parentId);
            this.store.mutateTask(taskId, (task) => {
                task.needsReview = false;
                task.review = { agentId: agent.id, verdict: "approved", notes: d.notes, at };
                if (toDone)
                    task.status = "done";
            });
            this.store.log(taskId, "result", `${agent.name} approved${toDone ? " and moved it to Done" : ". Ready for your final OK"}: ${d.notes}`);
            if (toDone)
                this.retireWorktree(taskId);
            if (toDone && this.store.getTask(taskId).prUrl)
                void this.checkPrs();
        }
        else {
            this.store.mutateTask(taskId, (task) => {
                task.needsReview = false;
                task.review = { agentId: agent.id, verdict: "changes", notes: d.notes, at };
                task.feedback = d.notes;
                task.status = "todo";
            });
            this.store.log(taskId, "user", `${agent.name} requested changes:\n${d.notes}`);
        }
    }
    /** The active run's token for a card. Tests use it to act as the agent. */
    runToken(taskId) {
        return this.runFor(taskId)?.token;
    }
    // ---------------------------------------------------------------- pull requests
    /** Look at every open pull request once: show its checks, send failing ones back, merge or close out the rest. */
    checkPrs() {
        if (!this.opts.prs)
            return Promise.resolve();
        this.checkingPrs ??= this.checkAllPrs().finally(() => (this.checkingPrs = undefined));
        return this.checkingPrs;
    }
    async checkAllPrs() {
        const prs = this.opts.prs;
        const open = this.store.tasks().filter((t) => t.prUrl && t.pr?.state !== "merged" && t.pr?.state !== "closed");
        for (const t of open) {
            let status;
            try {
                status = await prs.view(t.prUrl, t.repo);
            }
            catch {
                continue; // gh missing, offline, or no access: try again next time
            }
            if (!this.findTask(t.id))
                continue;
            this.applyPr(t.id, status);
            if (status.state === "open")
                await this.postShots(t.id, prs);
            const now = this.store.getTask(t.id);
            if (this.shouldMerge(now))
                await this.mergePr(t.id, prs);
        }
    }
    /** Keep the pull request's screenshots comment in step with the card's screenshots. */
    async postShots(taskId, prs) {
        const t = this.store.getTask(taskId);
        const shots = t.shots ?? [];
        const store = this.opts.shots;
        if (!prs.postShots || !store || !shots.length || !t.prUrl || (!t.repo && !this.demo))
            return;
        if (t.prShots?.count === shots.length)
            return; // up to date, or failed for this set already
        const files = shots.slice(-20).flatMap((s) => {
            const p = store.path(t.id, s.file);
            return p ? [{ path: p, name: s.file, caption: s.caption }] : [];
        });
        try {
            const commentId = await prs.postShots(t.prUrl, t.repo ?? t.workspace, t.id, files, t.prShots?.commentId);
            this.store.mutateTask(taskId, (x) => (x.prShots = { commentId, count: shots.length }));
            this.store.log(taskId, "info", `Showed ${shots.length === 1 ? "the screenshot" : `${shots.length} screenshots`} on the pull request.`);
        }
        catch (err) {
            const msg = err.message.split("\n")[0].slice(0, 300);
            this.store.mutateTask(taskId, (x) => (x.prShots = { commentId: x.prShots?.commentId, count: shots.length, error: msg }));
            this.store.log(taskId, "error", `Couldn't put the screenshots on the pull request: ${msg}`);
        }
    }
    applyPr(taskId, s) {
        const before = this.store.getTask(taskId).pr;
        const label = s.number ? ` #${s.number}` : "";
        this.store.mutateTask(taskId, (t) => {
            t.pr = { number: s.number, state: s.state, checks: s.checks, failing: s.failing.length ? s.failing : undefined, checkedAt: new Date().toISOString(), mergeError: before?.mergeError, ...(s.conflict ? { conflict: true } : {}) };
        });
        if (s.state === "merged") {
            this.store.log(taskId, "result", `Pull request${label} was merged.`);
            const t = this.store.getTask(taskId);
            if (t.status !== "done" && !this.runFor(taskId)) {
                this.store.mutateTask(taskId, (x) => {
                    x.status = "done";
                    x.needsReview = false;
                });
                this.store.log(taskId, "info", "Moved to Done.");
                this.retireWorktree(taskId);
                this.tick();
            }
            return;
        }
        if (s.state === "closed") {
            this.store.log(taskId, "info", `Pull request${label} was closed without merging.`);
            return;
        }
        if (this.prFeedback(taskId, s))
            return;
        if (s.checks === before?.checks)
            return;
        if (s.checks === "passing" && before)
            this.store.log(taskId, "result", "Checks passed on the pull request.");
        if (s.checks === "failing")
            this.checksFailed(taskId, s.failing);
    }
    /**
     * People's reviews and comments on the pull request, and merge conflicts, go back to the builder:
     * it continues its session, changes the code and pushes to the same branch. True if the card was sent back.
     */
    prFeedback(taskId, s) {
        if (!s.conflict && this.store.getTask(taskId).prConflictSent)
            this.store.mutateTask(taskId, (x) => (x.prConflictSent = undefined));
        const t = this.store.getTask(taskId);
        if (!t.prSeenAt) {
            // Start listening from now: older comments were there before the board looked.
            this.store.mutateTask(taskId, (x) => (x.prSeenAt = new Date().toISOString()));
            return false;
        }
        // Only finished cards go back; a card being worked on picks it up once it lands in Review again.
        if (this.runFor(taskId) || this.checking.has(taskId) || (t.status !== "review" && t.status !== "done"))
            return false;
        const own = t.prShots?.commentId ? String(t.prShots.commentId) : undefined;
        const fresh = (s.feedback ?? []).filter((f) => f.at > t.prSeenAt && f.id !== own && actionable(f));
        const conflict = Boolean(s.conflict && !t.prConflictSent);
        if (!fresh.length && !conflict)
            return false;
        const parts = [];
        if (fresh.length)
            parts.push(`New feedback on your pull request ${t.prUrl}:\n\n${fresh.map(describeFeedback).join("\n\n")}`);
        if (conflict)
            parts.push(`The pull request has merge conflicts with ${t.base ?? "its base branch"}. Run git fetch origin, then git merge origin/${t.base ?? "<base>"}, resolve each conflict keeping what both sides meant, run the tests, and commit.`);
        if (s.checks === "failing")
            parts.push(`Its checks are failing too: ${s.failing.join(", ") || "some checks"}. Run gh pr checks ${t.prUrl} and fix them.`);
        parts.push("Address every point, then commit and push to the same branch so the pull request updates. If you disagree with a comment, explain why in a reply on the pull request (gh pr comment).");
        this.store.mutateTask(taskId, (x) => {
            x.prSeenAt = fresh.at(-1)?.at ?? x.prSeenAt;
            if (conflict)
                x.prConflictSent = true;
            x.feedback = parts.join("\n\n");
            x.status = "todo";
            x.needsReview = false;
        });
        const who = [...new Set(fresh.map((f) => `@${f.author}`))].join(", ");
        this.store.log(taskId, "user", fresh.length ? `${who} on the pull request:\n${fresh.map((f) => f.body || "Changes requested.").join("\n")}` : "The pull request has merge conflicts.");
        this.store.log(taskId, "info", "Sent back to the builder to update the pull request.");
        this.tick();
        return true;
    }
    /** Failing checks go back to the builder with what failed, a couple of times, then to you. */
    checksFailed(taskId, failing) {
        const t = this.store.getTask(taskId);
        const names = failing.join(", ") || "some checks";
        this.store.log(taskId, "error", `Checks failed on the pull request: ${names}.`);
        if (t.status !== "review" || this.runFor(taskId))
            return;
        if ((t.ciFixes ?? 0) >= MAX_CI_FIXES) {
            this.store.log(taskId, "info", `Sent back for failing checks ${MAX_CI_FIXES} times already. Over to you.`);
            return;
        }
        this.store.mutateTask(taskId, (x) => {
            x.ciFixes = (x.ciFixes ?? 0) + 1;
            x.feedback = `The pull request's checks failed: ${names}. Run \`gh pr checks ${t.prUrl}\` and read the failing logs, fix the cause, then commit and push to the same branch.`;
            x.status = "todo";
            x.needsReview = false;
        });
        this.store.log(taskId, "info", "Sent back to the builder to fix the checks.");
        this.tick();
    }
    shouldMerge(t) {
        return Boolean(this.store.settings.autoMerge && t.status === "done" && t.pr?.state === "open" && !t.pr.mergeError && (t.pr.checks === "passing" || t.pr.checks === "none"));
    }
    async mergePr(taskId, prs) {
        const t = this.store.getTask(taskId);
        try {
            await prs.merge(t.prUrl, t.repo);
            this.store.log(taskId, "info", "Merging the pull request (checks passed, auto-merge is on).");
            this.applyPr(taskId, await prs.view(t.prUrl, t.repo));
        }
        catch (err) {
            const msg = err.message;
            this.store.mutateTask(taskId, (x) => x.pr && (x.pr.mergeError = msg));
            this.store.log(taskId, "error", `Couldn't merge the pull request: ${msg}`);
        }
    }
    // ---------------------------------------------------------------- GitHub issues
    /**
     * Turn the repository's open GitHub issues into cards, skipping ones already on the board.
     * With a label, only issues that carry it. Returns the new cards.
     */
    async importIssues(label = this.store.settings.issueLabel) {
        const client = this.opts.issues;
        const repo = this.store.settings.repoPath;
        if (!client)
            throw new Error("Issues aren't available on this board.");
        if (!repo && !this.demo)
            throw new Error("Set a Git repository in Settings first.");
        const issues = await client.list(repo ?? "", label?.trim() || undefined);
        const known = new Set(this.store.tasks().flatMap((t) => (t.issue ? [t.issue.url] : [])));
        const made = [];
        for (const i of issues) {
            if (known.has(i.url))
                continue;
            const t = this.store.createTask({ title: i.title, description: `${i.body}${i.body ? "\n\n" : ""}From GitHub issue #${i.number}: ${i.url}`, issue: { number: i.number, url: i.url } });
            this.store.log(t.id, "info", `Made from issue #${i.number}. Work folder: ${t.workspace}`);
            made.push(t);
        }
        if (made.length)
            this.tick();
        return made;
    }
    /** Pick up labelled issues by themselves, on the same timer as pull requests. */
    async autoImport() {
        if (!this.store.settings.issueLabel?.trim() || (!this.store.settings.repoPath && !this.demo))
            return;
        try {
            await this.importIssues();
        }
        catch {
            /* gh missing or offline: try again next time */
        }
    }
    // ---------------------------------------------------------------- board tools for agents
    /**
     * What an agent can do to the board while it runs, authorised by its run token.
     * The board MCP server calls this through the local HTTP API.
     */
    agentAction(token, action, args) {
        const run = [...this.active.entries()].find(([, r]) => r.token === token);
        if (!run)
            throw new Error("This run has ended or the token is wrong.");
        const [agentId, r] = run;
        const me = this.store.getAgent(agentId);
        const text = (k, required = true) => {
            const v = args[k];
            if (typeof v === "string" && v.trim())
                return v.trim();
            if (required)
                throw new Error(`${k} is required`);
            return "";
        };
        const cardId = (k = "card_id") => {
            const id = text(k);
            this.store.getTask(id);
            return id;
        };
        switch (action) {
            case "board_view":
                return {
                    you: { agent: me.name, card: r.taskId, doing: r.kind },
                    cards: this.store.tasks().map((t) => ({
                        id: t.id,
                        title: t.title,
                        column: COLUMN_TITLES[t.status],
                        agent: t.agentId ? this.store.getAgent(t.agentId).name : undefined,
                        parent: t.parentId,
                        waits_for: this.blockers(t).map((b) => b.id),
                        pr: t.prUrl,
                    })),
                };
            case "card_get": {
                const t = this.store.getTask(cardId());
                return {
                    id: t.id,
                    title: t.title,
                    description: t.description,
                    column: COLUMN_TITLES[t.status],
                    parent: t.parentId,
                    subtasks: this.store.tasks().filter((c) => c.parentId === t.id).map((c) => ({ id: c.id, title: c.title, column: COLUMN_TITLES[c.status] })),
                    waits_for: this.blockers(t).map((b) => b.id),
                    last_summary: t.runs.at(-1)?.summary,
                    review: t.review,
                    pr: t.prUrl,
                    screenshots: (t.shots ?? []).map((x) => ({ caption: x.caption, file: this.opts.shots?.path(t.id, x.file), url: x.url })),
                    recent_log: t.log.slice(-15).map((l) => `${l.kind}: ${l.text}`),
                };
            }
            case "card_create": {
                const dependsOn = Array.isArray(args.depends_on) ? args.depends_on.filter((x) => typeof x === "string") : [];
                const asSubtask = args.as_subtask !== false;
                const card = this.store.createTask({
                    title: text("title"),
                    description: text("description", false),
                    parentId: asSubtask ? r.taskId : undefined,
                    dependsOn,
                });
                this.store.log(card.id, "info", `Created by ${me.name}${asSubtask ? ` as a subtask of ${r.taskId}` : ""}.`);
                if (asSubtask)
                    this.store.log(r.taskId, "info", `${me.name} split off subtask ${card.id}: ${card.title}`);
                this.tick();
                return { created: card.id, column: "To do", waits_for: dependsOn };
            }
            case "card_comment": {
                const id = cardId();
                this.store.log(id, "comment", `${me.name}: ${text("text")}`);
                return { ok: true };
            }
            case "card_move": {
                const id = cardId();
                const to = text("column").toLowerCase().replace(/\s+/g, "_");
                const status = (["todo", "to_do", "review", "done"].includes(to) ? (to === "to_do" ? "todo" : to) : undefined);
                if (!status)
                    throw new Error('column must be "To do", "Review" or "Done"');
                if (id === r.taskId)
                    throw new Error("The board moves your own card when your run ends.");
                if (this.runFor(id))
                    throw new Error("Another agent is working on that card.");
                this.store.setStatus(id, status);
                this.store.log(id, "info", `${me.name} moved this to ${COLUMN_TITLES[status]}.`);
                this.tick();
                return { ok: true };
            }
            case "card_set_pr": {
                const url = text("url");
                if (!/^https?:\/\//.test(url))
                    throw new Error("url must start with http");
                this.store.mutateTask(r.taskId, (t) => {
                    if (t.prUrl !== url)
                        t.prSeenAt = new Date().toISOString();
                    t.prUrl = url;
                });
                this.store.log(r.taskId, "info", `${me.name} opened a pull request: ${url}`);
                void this.checkPrs();
                return { ok: true };
            }
            case "card_screenshot": {
                const url = checkShotUrl(text("url"));
                const width = clampInt(args.width, 1280, 320, 2560, "width");
                const height = clampInt(args.height, 800, 200, 4000, "height");
                const { shots, shooter } = this.opts;
                if (!shots || !shooter)
                    throw new Error("Screenshots aren't available on this board.");
                const why = shooter.unavailable();
                if (why)
                    throw new Error(why);
                this.roomForShot(r.taskId);
                const caption = text("caption");
                return shooter.shoot({ url, width, height }).then((bytes) => this.attachShot(r.taskId, me, bytes, caption, url));
            }
            case "card_attach": {
                const shots = this.opts.shots;
                if (!shots)
                    throw new Error("Screenshots aren't available on this board.");
                const card = this.store.getTask(r.taskId);
                const file = path.resolve(card.workspace, text("path"));
                let size;
                try {
                    size = statSync(file).size;
                }
                catch {
                    throw new Error(`No file at ${file}`);
                }
                if (size > 10_000_000)
                    throw new Error("Images can be at most 10 MB");
                this.roomForShot(r.taskId);
                return this.attachShot(r.taskId, me, readFileSync(file), text("caption"));
            }
            case "review_approve":
            case "review_request_changes": {
                if (r.kind !== "review")
                    throw new Error("Only a reviewer run can approve or request changes.");
                if (r.decision)
                    throw new Error("You already gave your verdict.");
                r.decision = { verdict: action === "review_approve" ? "approved" : "changes", notes: text(action === "review_approve" ? "summary" : "notes") };
                return { ok: true, note: "Recorded. Finish your run now." };
            }
            default:
                throw new Error(`Unknown board action: ${action}`);
        }
    }
    roomForShot(taskId) {
        if ((this.store.getTask(taskId).shots?.length ?? 0) >= MAX_SHOTS_PER_CARD)
            throw new Error(`A card holds at most ${MAX_SHOTS_PER_CARD} images.`);
    }
    /** Keep an image on the card as proof of the work, and tell the agent where it is so it can look at it. */
    attachShot(taskId, agent, bytes, caption, url) {
        if (!this.findTask(taskId))
            throw new Error("The card was deleted.");
        const saved = this.opts.shots.save(taskId, bytes);
        const size = pngSize(bytes);
        const shot = { id: saved.file.replace(/\.\w+$/, ""), file: saved.file, caption: caption.slice(0, 300), ...(url ? { url } : {}), ...size, agentId: agent.id, at: new Date().toISOString() };
        this.store.mutateTask(taskId, (t) => (t.shots = [...(t.shots ?? []), shot]));
        this.store.log(taskId, "info", `${agent.name} attached a screenshot: ${shot.caption}`, agent.id);
        if (this.store.getTask(taskId).prUrl)
            void this.checkPrs();
        return {
            attached: shot.id,
            file: saved.path,
            ...(size ? { width: size.width, height: size.height } : {}),
            note: "Attached to the card. Read the file to look at it, and check that everything fits: nothing cut off, overlapping or out of place.",
        };
    }
    // ---------------------------------------------------------------- actions the UI can take
    addSkill(agentId, fileName, content) {
        if (!this.skills)
            throw new Error("Skills are not available");
        this.store.getAgent(agentId);
        const info = this.skills.add(agentId, fileName, content);
        this.store.emit("change");
        return info;
    }
    removeSkill(agentId, name) {
        if (!this.skills)
            throw new Error("Skills are not available");
        this.skills.remove(agentId, name);
        this.store.emit("change");
    }
    createTask(input) {
        const task = this.store.createTask(input);
        this.store.log(task.id, "info", `Created. Work folder: ${task.workspace}`);
        this.tick();
        return task;
    }
    updateTask(id, patch) {
        return this.store.updateTask(id, patch);
    }
    cancelRun(taskId) {
        this.stopChecks(taskId);
        const r = this.runFor(taskId);
        if (!r)
            return undefined;
        r.controller.abort();
        return r.done;
    }
    /** Drag a card to a column. Leaving In progress cancels the run. Agents move cards into In progress. */
    async moveTask(id, status) {
        const task = this.store.getTask(id);
        if (status === "in_progress" && task.status !== "in_progress") {
            throw new Error("Cards move to In progress when an agent picks them up. Put it in To do instead.");
        }
        this.stopChecks(id);
        const running = this.runFor(id);
        if (running) {
            this.store.mutateTask(id, (t) => {
                t.status = status;
                t.needsReview = false;
            });
            await this.cancelRun(id);
            this.store.log(id, "info", `Stopped and moved to ${COLUMN_TITLES[status]}.`);
        }
        else {
            this.store.mutateTask(id, (t) => {
                t.status = status;
                if (status !== "review")
                    t.needsReview = false;
            });
        }
        if (status === "done")
            this.retireWorktree(id);
        this.tick();
        return this.store.getTask(id);
    }
    /** Review -> Done, by a person. */
    async approve(id) {
        await this.cancelRun(id);
        const t = this.store.mutateTask(id, (task) => {
            task.status = "done";
            task.needsReview = false;
        });
        this.store.log(id, "info", "Approved.");
        this.retireWorktree(id);
        if (t.prUrl)
            void this.checkPrs();
        this.tick(); // cards waiting on this one may be ready now
        return t;
    }
    /** Review -> To do, with notes the builder gets on its next run. */
    async sendBack(id, notes) {
        if (!notes.trim())
            throw new Error("Say what should change");
        await this.cancelRun(id);
        const t = this.store.mutateTask(id, (task) => {
            task.feedback = notes.trim();
            task.status = "todo";
            task.needsReview = false;
        });
        this.store.log(id, "info", "Sent back with notes.");
        this.tick();
        return t;
    }
    /**
     * The card's terminal: a message from the person. A running agent gets it straight away in its session.
     * Otherwise the card goes back to To do with it, and the agent continues its session with the message.
     */
    async message(id, text) {
        const note = text.trim();
        if (!note)
            throw new Error("Type a message first");
        const run = this.runFor(id);
        if (run?.input.send?.(note)) {
            this.store.log(id, "user", note);
            return "delivered";
        }
        const t = this.store.getTask(id);
        if (t.sessionId) {
            await this.sendBack(id, note);
        }
        else {
            if (run)
                await this.cancelRun(id);
            this.store.mutateTask(id, (task) => {
                task.description = `${task.description}${task.description ? "\n\n" : ""}${note}`;
                task.status = "todo";
                task.needsReview = false;
            });
            this.store.log(id, "user", note);
            this.tick();
        }
        return "queued";
    }
    /** Ask the reviewer agents to look at a card in Review again. */
    requestReview(id) {
        const t = this.store.getTask(id);
        if (t.status !== "review")
            throw new Error("Only cards in Review can be reviewed");
        if (!this.hasReviewer())
            throw new Error("No reviewer agent. Give an agent the Review duty first.");
        this.store.mutateTask(id, (task) => (task.needsReview = true));
        this.tick();
        return this.store.getTask(id);
    }
    /** Stop a running card and put it in Review, so it is not picked up again straight away. */
    async cancel(id) {
        if (this.checking.has(id)) {
            await this.moveTask(id, "review");
            this.store.log(id, "info", "Stopped the tests and moved it to Review.");
            return;
        }
        const r = this.runFor(id);
        if (!r)
            return;
        await this.moveTask(id, "review");
    }
    async deleteTask(id) {
        this.store.getTask(id);
        const running = this.cancelRun(id);
        this.store.deleteTask(id);
        this.opts.shots?.removeCard(id);
        await running;
        this.tick();
    }
    addAgent(input) {
        const a = this.store.addAgent(input);
        this.tick();
        return a;
    }
    updateAgent(id, patch) {
        const a = this.store.updateAgent(id, patch);
        this.tick();
        return a;
    }
    async removeAgent(id) {
        this.store.updateAgent(id, { paused: true }); // so it can't pick the task up again
        const run = this.active.get(id);
        if (run)
            await this.moveTask(run.taskId, run.kind === "review" ? "review" : "todo");
        if (run?.kind === "review")
            this.store.mutateTask(run.taskId, (t) => (t.needsReview = true));
        this.store.removeAgent(id);
        this.skills?.removeAgent(id);
        this.tick();
    }
}
function clampInt(v, fallback, min, max, name) {
    if (v === undefined || v === null || v === "")
        return fallback;
    const n = Number(v);
    if (!Number.isFinite(n))
        throw new Error(`${name} must be a number`);
    return Math.min(max, Math.max(min, Math.round(n)));
}
function seconds(ms) {
    return ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}
function describeFeedback(f) {
    const where = f.kind === "line" && f.path ? ` on ${f.path}${f.line ? ` line ${f.line}` : ""}` : f.kind === "review" ? (f.changesRequested ? " (review, changes requested)" : " (review)") : "";
    return `- @${f.author}${where}: ${f.body || "Requested changes."}`;
}
