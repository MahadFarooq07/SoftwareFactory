# SoftwareFactory spec

Draft, 2026-12-07.

## Purpose

SoftwareFactory is a kanban board where AI agents do the work. You add a task card, an agent picks it up, writes the code in your repo, and moves the card to Review with a pull request attached. It runs on your existing Claude subscription: one `npx` command in your terminal starts a local runner, and the board talks to it over a WebSocket.

## How you use it

1. Run `npx softwarefactory` inside a git repo. It uses your local Claude Code login, starts the runner and opens the board in your browser.
2. The left sidebar lists your agents (for example Builder, Tester, Reviewer) with their status: idle, working, or waiting on you.
3. Click **New task**, give it a title and a plain-text description, and optionally pick an agent.
4. The card moves to In progress and streams the agent's log live. When the agent is done it opens a PR and moves the card to Review.
5. You read the PR, then merge it (card goes to Done) or leave notes (card goes back to In progress).

## Input and output

The input is one task card: a title and a plain-text description. The output depends on what the task asks for.

| Task kind | Output on the card |
| --- | --- |
| Change to the current repo | A branch and a GitHub PR with passing checks |
| New project from an idea | A new repo with code, tests and a README, plus its first PR |
| Question or research | A written answer posted on the card, no code |

Every finished card also keeps the agent's full log, the files changed, and how long the run took.

## Architecture

Everything runs on your machine except GitHub. No API key is needed, because agents run through the Claude Code CLI you are already signed in to.

```
 Browser board                 Local runner (npx)              Your machine / GitHub
 +-----------------+           +--------------------+          +------------------------+
 | Kanban columns  |           | WebSocket server   |  ----->  | Claude Code CLI        |
 | Agents sidebar  | <-- WS -->| Task queue + JSON  |          |   (your Claude login)  |
 | Live task log   |           | Agent supervisor   |  ----->  | Git worktree per task  |
 +-----------------+           +--------------------+  ----->  | GitHub: push + PR      |
                                                               +------------------------+
```

The runner is a Node package started with `npx`. It serves the board, keeps tasks in a JSON file under `~/.softwarefactory`, and pushes every task event (status, log lines, PR link) to the browser over one WebSocket. For each task it creates a git worktree on a new branch and runs `claude -p` there in headless mode with streamed JSON output, so several agents can work in parallel without touching each other's files.

## Design rules, borrowed from freeflow

The runner follows the shape of [freeflow](https://github.com/Ethos6/freeflow), a small local Node gateway with its own dashboard.

- **Zero runtime dependencies.** Plain JavaScript on Node 22 or later, type-checked with TypeScript in strict mode. The WebSocket server is written against Node's `http` upgrade event, not a library.
- **Local only.** Binds to `127.0.0.1` on one port that serves both the board and the socket.
- **Locked down.** The board's API and socket need a random admin token and same-origin requests.
- **One home folder.** Config, tasks and the runner log live in `~/.softwarefactory`, overridable with `SOFTWAREFACTORY_HOME`, written with owner-only permissions.
- **CLI verbs.** `softwarefactory open` starts the runner in the background if needed and opens the board; `npx softwarefactory` does the same without a global install.

## Task lifecycle

Cards move through five columns: **Backlog**, **To do**, **In progress**, **Review**, **Done**. A card enters In progress when an idle agent claims it, enters Review when its PR is open and checks pass, and enters Done when the PR merges. A failed run moves the card back to To do with the error on the card.

## Human checkpoints

| Checkpoint | Where on the board | You decide |
| --- | --- | --- |
| Start | Creating a card or dragging it to To do | What gets built, and by which agent |
| Stuck | Card shows "waiting on you" | Answer the agent's question, grant a permission, or cancel |
| Ship | Review column | Merge the PR, or send notes back to In progress |

Agents never merge, push to `main`, or touch files outside their worktree. Tool permissions come from Claude Code's own settings, so your existing allow-list applies.

## How success is judged

v1 is done when this works end to end: run `npx softwarefactory` in a repo, create a card, and get back a green PR without opening an editor.

After that, track across tasks:

- Share of cards merged with at most one round of notes; first target 70%.
- Time from card created to PR open; target under 30 minutes for small tasks.
- Your minutes per task, counting only review time.
- Runner crashes or lost tasks; target zero.

## Build order

Each step is a small PR to `main`.

1. Runner skeleton: `npx` entry point, local HTTP server, WebSocket ping.
2. Board UI: five columns, create-task dialog, agents sidebar, live updates over the socket.
3. Task store as a JSON file, so the board survives a restart.
4. Agent run: worktree per task, spawn `claude -p`, stream its log to the card.
5. Finish: commit, push the branch, open the PR, move the card to Review.
6. Several agents in parallel, with a concurrency limit.

## Open questions

- [ ] Should the board also run agents other than Claude Code, the way freeflow fronts OpenCode and Aider?
- [ ] Is the board local-only (served by the runner), or hosted with the runner connecting out to it?
- [ ] What agents should the sidebar ship with, and do they differ beyond their prompt?
- [ ] Is the package name `softwarefactory` free on npm?
