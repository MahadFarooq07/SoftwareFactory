# SoftwareFactory

A kanban board where AI agents pick up your tasks and build them, running on your own Claude Code subscription.

Add a card to **To do**. A free agent from the sidebar picks it up, moves it to **In progress**, and works on it with Claude Code in the task's own folder. When it finishes, the card lands in **Review** with a summary. Approve it to **Done**, or send it back with notes and the same agent continues the same Claude Code session.

> Status: early. This is the core (board model, agent scheduler, Claude Code runner). The local server, WebSocket live updates and the web board land in the next PRs.

## How it works

- **Runs on your subscription.** Agents run your installed `claude` CLI in headless mode (`claude -p --output-format stream-json`), so they use your Claude login. `ANTHROPIC_API_KEY` is removed from the agent's environment so a stray key never gets billed instead.
- **One folder per task.** Each task works in its own folder under `~/.softwarefactory/workspaces`, or in a folder you choose.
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
