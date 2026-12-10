# SoftwareFactory

A Trello-style board where AI agents build your tasks for you, using your own Claude Code subscription.

You add a card. An agent picks it up, splits it into smaller cards if needed, builds it, and another agent reviews it. Cards move across the board on their own.

![Agents picking up cards, splitting them, building and reviewing, with a card open to show the agent thinking](docs/demo.gif)

## Watch how it works

| Getting started (1.5 min) | Agents (45s) | Your own repo (45s) |
| --- | --- | --- |
| [![Getting started](docs/videos/getting-started.png)](docs/videos/getting-started.mp4) | [![Agents](docs/videos/agents.png)](docs/videos/agents.mp4) | [![Your own repo](docs/videos/your-repo.png)](docs/videos/your-repo.mp4) |
| Start it, add a card, watch agents split, build, screenshot and review it, talk to an agent, approve. | Set an agent's model, abilities, persona and skills, then run it in its own terminal. | Point it at a git repo, add your GitHub issues as cards: each gets its own branch and pull request, and the card follows its checks and comments until it merges. |

## Try it in 1 minute

You need [Node.js 22+](https://nodejs.org).

```bash
npx github:MahadFarooq07/SoftwareFactory --demo
```

The board opens in your browser. Type a task into the box at the top (or press **N**), something like `Build a signup API and a signup page`, and press Enter. Demo agents only pretend to work, so you can see how the board behaves without Claude Code.

## Use it for real

1. Install [Claude Code](https://docs.claude.com/en/docs/claude-code) and sign in once:
   ```bash
   npm install -g @anthropic-ai/claude-code
   claude
   ```
2. Check everything is ready (it tells you how to fix anything that isn't):
   ```bash
   npx github:MahadFarooq07/SoftwareFactory doctor
   ```
3. Start the board:
   ```bash
   npx github:MahadFarooq07/SoftwareFactory
   ```
4. Add a card. That's it. Press Ctrl+C in the terminal to stop.

Agents run on your Claude login, not an API key. If Claude Code isn't signed in, the board shows a yellow banner telling you so.

### Or install it as a command

```bash
npm install -g github:MahadFarooq07/SoftwareFactory
softwarefactory          # start the board (or open it, if it's already running)
softwarefactory doctor   # check your setup
```

Both ways run the same thing: there's nothing to build, so it starts in a few seconds.

## What happens to a card

| Column | What's going on |
| --- | --- |
| **To do** | Waiting for a free builder agent. |
| **In progress** | A builder is working on it. Big cards get split into subtasks, and the parent waits for them. When the builder finishes, the board runs the project's tests itself; if they fail, the card goes straight back to the builder with the output. |
| **Review** | A reviewer agent checks the work. It approves it or sends it back with notes, and the builder fixes it. |
| **Done** | You approved it (or turn on auto-approve in Settings). |

Click any card to open it at the side. The top says what happens next and has the button for it (Approve, Request changes, Run again, Stop). Below is its **terminal**: the agent's live session, with its thinking, every command it runs and the output. Type into it to talk to the agent:

- while it's working, your message goes straight into its session and it adjusts as it goes;
- when it's finished, your message sends the card back to To do and the agent picks up where it left off.

The card also shows its subtasks, the review notes, and its pull request.

## Work on your own repo

Open **Settings** and set **Git repository** to a folder on your computer. Then every card:

- gets its own branch (`sf/<card-name>`) in its own folder, with its dependencies installed, so several agents can work at once without clashing,
- is reviewed by reading its diff,
- ends with a pull request on GitHub, if the [GitHub CLI](https://cli.github.com) (`gh`) is installed and signed in.

Your GitHub issues can be the to-do list: press the issue button at the top of **To do** to add the repository's open issues as cards, or set a label in Settings (say `softwarefactory`) and every open issue with it becomes a card by itself. Each pull request says `Closes #<issue>`, so merging it closes the issue.

The board then keeps an eye on each pull request:

- the card's screenshots go on the pull request too, in one comment the board keeps up to date (the images live on a separate `softwarefactory-screenshots` branch, away from your code);
- the card shows its checks: running, passing or failing;
- if checks fail, the card goes back to its builder with what failed, to fix and push again (twice at most, then it's over to you);
- comment on the pull request or request changes on GitHub, and the card goes back to its builder with your comments (line comments included), which it fixes and pushes; merge conflicts go back the same way;
- when the pull request is merged, the card moves to Done;
- turn on **Merge a card's pull request when the card is Done and its checks pass** in Settings and the board merges it for you.

The board finds the test and install commands itself (`npm test`, `cargo test`, `go test`, `pytest`, `make test`; `npm ci` and friends). Set your own under **Tests** in Settings, or type `none` to skip.

## Proof of the work

When a card changes something people see, the agent starts it and takes screenshots with a headless copy of your Chrome, Edge or Chromium (at desktop and phone widths, before and after). It looks at each one itself and fixes anything that doesn't fit. Reviewers check them too.

The newest screenshot shows on the card as its cover. Open the card to see them all, and click one to view it full size (use the arrow keys to flip through). Try it with `--demo`: the demo agents build a small page and screenshot it.

## Agents

The sidebar lists your agents. Click one to open its editor, where you can:

- give it a **persona** ("You write tests first"),
- upload **skills** (Markdown files with instructions it should follow),
- choose its **model** (Opus, Sonnet, Haiku, or any model id),
- choose whether it **builds**, **reviews**, or both,
- choose what it **can do**: edit files, run commands, use the web, and its permission level,
- pause it.

Add more agents for more work in parallel.

### Run an agent in its own terminal

Agents normally run inside the board's process. To give one its own terminal window, open the agent, press **Make an invite**, and paste the command into a new terminal:

```bash
npx github:MahadFarooq07/SoftwareFactory agent http://127.0.0.1:4141/agent/<invite>
```

That terminal is now the agent. When it picks up a card you watch its session there (thinking, commands, output) while the card shows the same thing, and anything you type in either place goes to the agent. Every invite is new, and making one turns off the last. Close the terminal and the agent goes back to running inside the board.

## Good to know

- **Needs you** at the top shows only the cards waiting on you; each one has a colored edge. Press the bell to get a notification when a new one arrives.
- Keyboard: **N** new task, **/** filter, **1 2 3** switch views, **?** all shortcuts. Light and dark themes are in Settings.
- If your Claude plan hits its usage limit, the board says so and waits. Unfinished cards go back to To do, and the agents carry on by themselves when the limit resets (or press **Try now**).
- Everything is saved in `~/.softwarefactory`. Cards that were running when you stopped go back to To do.
- The board only listens on your own machine (127.0.0.1) and needs the access token in its link.
- `--help` lists the options (port, data folder, and more).

## Develop

```bash
npm install
npm run check   # typecheck and tests
npm run dev     # run from source
npm run build   # update dist/ after changing src/ (dist/ is committed so npx needs no build)
node scripts/videos/record.cjs   # re-record the walkthrough videos (needs Playwright and ffmpeg)
```

See [docs/SPEC.md](docs/SPEC.md) for the design.
