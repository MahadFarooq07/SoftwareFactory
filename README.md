# SoftwareFactory

A kanban board where AI agents build your tasks, using your own Claude Code subscription.

Add a card, and a free agent from the sidebar picks it up, does the work with Claude Code, and moves the card to **Review**. Approve it to **Done**, or send it back with notes.

> Early stage. The core and local server are in progress; the web board comes next.

## Quick start

You need Node.js 22+ and [Claude Code](https://docs.claude.com/en/docs/claude-code) installed and signed in.

```bash
npx github:MahadFarooq07/SoftwareFactory          # real agents on your Claude login
npx github:MahadFarooq07/SoftwareFactory --demo   # fake agents, no Claude Code needed
```

The board opens at http://127.0.0.1:4141. Press Ctrl+C to stop.

## Agents work as a team

- **Builders** take To do cards. A big card gets split into subtasks with an order (the API before the UI); free agents build them in parallel, and the parent card waits, then gets put together at the end.
- **Reviewers** take finished cards in Review. They run the work and either approve it or send it back with notes, and the builder continues its own session. Approved subtasks go to Done on their own; you give the final OK on the main card (or turn on auto-approve in Settings).
- Agents do this through **board tools** (a small MCP server the board starts for each run): view the board, create and order cards, move and comment on cards, record a pull request, approve or request changes.

## How it works

- `npx` starts a local server that serves the board and talks to it over a WebSocket.
- Each agent runs the `claude` CLI in headless mode, so it uses your subscription, not an API key.
- Each task gets its own folder under `~/.softwarefactory`, and the board is saved there as a JSON file.
- The server only listens on your machine and needs an access token.

See [docs/SPEC.md](docs/SPEC.md) for the full design.

## Develop

```bash
npm install
npm run check   # typecheck and tests
npm run build
```
