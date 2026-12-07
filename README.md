# SoftwareFactory

A kanban board where AI agents pick up your tasks and build them, running on your own Claude Code subscription.

Add a card to **To do**. A free agent from the sidebar picks it up, moves it to **In progress**, and works on it with Claude Code in the task's own folder. When it finishes, the card lands in **Review** with a summary. Approve it to **Done**, or send it back with notes and the same agent continues the same Claude Code session.

![The board with agents working](docs/board.png)

## Run it

```bash
npx github:MahadFarooq07/SoftwareFactory          # agents use your Claude Code login
npx github:MahadFarooq07/SoftwareFactory --demo   # pretend agents, to try the board without Claude Code
```

Then press **N** (or **New task**), describe what you want, and watch an agent pick it up. Click a card to see its live log, approve it, or send it back with notes. Drag cards between columns; use the sidebar to add, pause or edit agents: name, model, a persona, and uploaded skills (Markdown files, loaded into that agent's Claude Code runs as a plugin).

It starts a local server on http://127.0.0.1:4141, prints a link with an access token, and opens the board in your browser. Press Ctrl+C to stop; running tasks go back to To do and pick up again next time. `--help` lists the options (port, data folder, `--use-api-key`, and more).

The board talks to the server over a WebSocket at `/ws`. Because agents can run commands on your machine, the server only listens on 127.0.0.1, and every socket must come from the board's own origin (or one you allow with `--allow-origin`) and carry the token.

## Agents work as a team

- **Builders** take To do cards. A big card gets split into subtasks with an order (the API before the UI); free agents build them in parallel, and the parent card waits, then gets put together at the end.
- **Reviewers** take finished cards in Review. They run the work and either approve it or send it back with notes, and the builder continues its own session. Approved subtasks go to Done on their own; you give the final OK on the main card (or turn on auto-approve in Settings).
- **Git and pull requests.** Point Settings at a git repository and every card gets its own branch (`sf/<card>`) in its own worktree, so agents never step on each other. Subtasks branch from their parent; the parent merges them, pushes, and opens a pull request with `gh`. Reviewers read the branch's diff.
- Agents do this through **board tools** (a small MCP server the board starts for each run): view the board, create and order cards, move and comment on cards, record a pull request, approve or request changes.

## How it works

- **Runs on your subscription.** Agents run your installed `claude` CLI in headless mode (`claude -p --output-format stream-json`), so they use your Claude login. `ANTHROPIC_API_KEY` is removed from the agent's environment so a stray key never gets billed instead.
- **One folder per task.** Each task works in its own folder under `~/.softwarefactory/workspaces` (a git worktree when a repository is set), or in a folder you choose.
- **Agents are slots.** Each agent runs one task at a time. Add agents for more parallel work, pause one to stop it taking new work, give one a model (`opus`, `sonnet`) or a role ("You write tests first").
- **State is a JSON file.** The board is saved to `~/.softwarefactory/state.json`. Tasks that were running when the process stopped go back to To do.

## Requirements

- Node.js 22 or newer
- [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and signed in: `npm install -g @anthropic-ai/claude-code`, then run `claude` once

## Develop

```bash
npm install
npm run check   # typecheck + tests
npm run build   # compile to dist/
```

Tests never call Claude: they use a scripted fake runner and a fake `claude` CLI (`test/fixtures/fake-claude.mjs`).
