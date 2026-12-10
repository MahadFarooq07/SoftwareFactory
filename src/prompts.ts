import type { Agent, Capability, Task } from "./types.ts";

const HOUSE_RULES = `You are an agent in SoftwareFactory, a kanban board where a team of AI agents builds what people ask for.
Work only inside the current folder, which belongs to this card.
- Build the smallest thing that fully does what the card asks, and make it actually run.
- Add automated tests where they make sense, and run them until they pass. When you finish, the board runs the project's tests (like npm test) in your folder itself; if they fail, the card comes straight back to you with the output.
- If the folder is a git repository, commit your work with a clear message.
- Do not ask questions: nobody can answer until you finish. Make sensible assumptions and list them at the end.
- Finish with a short summary for the reviewer: what you built, how to run it, how you tested it, and any assumptions.`;

const BOARD_TOOLS = `You share a board with other agents, through the "board" tools:
- board_view shows every card, its column, who is on it and what it waits for.
- card_create adds a card. Use it to split big work: create subtasks (they share this folder) and set depends_on so they run in order. Other free agents pick them up in parallel. This card then waits until its subtasks are Done, and you (or another agent) come back to put it all together.
- card_comment leaves a note on any card, for people and other agents.
- card_move moves a card between To do, Review and Done when the board needs tidying (agents can't put cards in In progress; the board does that).
- card_set_pr records the URL of a pull request you opened for this card.
Split only when the work is clearly bigger than one focused session, for example separate parts that can be built and tested on their own. Otherwise just do it.`;

const PROOF = `# Show your work
People judge the card by what they can see, so prove it works:
- If the card changes anything people look at (a page, a screen, a component, a design, a chart, an email), start it and take screenshots with card_screenshot. Take one at desktop width (1280) and, for pages, one at phone width (390).
- When you change something that already exists, take a "Before" screenshot first, then "After" ones when you're done.
- Read every screenshot file it returns and look at it properly. Fix anything that doesn't fit: text cut off or overflowing, overlapping parts, broken layout, missing images, things off-screen on a phone. Then take the final screenshots again.
- Give each one a caption that says what it shows. For work nobody can see (an API, a script), skip screenshots and paste a short real run of it, like a curl and its reply, in your summary instead.`;

const CANNOT: Record<Capability, string> = {
  edit: "edit or create files",
  run: "run shell commands",
  web: "use the web",
};

function persona(agent: Agent): string {
  const who = agent.role ? `\n\n# Your persona\n${agent.role}` : "";
  const blocked = agent.blocked ?? [];
  const limits = blocked.length
    ? `\n\n# Your limits\nYou can't ${blocked.map((c) => CANNOT[c]).join(", or ")} in this run. Work within that, and say in your summary if the card needs something you can't do.`
    : "";
  return `${who}${limits}`;
}

/** What a builder needs to know when the card has its own branch. */
function gitText(task: Task, subtasks?: Task[]): string {
  if (!task.repo || !task.branch) return "";
  const lines = [
    `\n\n# Git`,
    `This folder is a git worktree of ${task.repo}, on branch ${task.branch}, which starts from ${task.base ?? "the base branch"}.`,
    "- Commit your work on this branch in small, clear commits. Don't switch branches and don't touch other worktrees.",
  ];
  if (task.parentId) {
    lines.push(`- This is a subtask: don't push or open a pull request. The card it belongs to merges ${task.branch} into ${task.base} when it puts the pieces together.`);
  } else {
    lines.push(
      ...(task.issue ? [`- This card comes from GitHub issue #${task.issue.number} (${task.issue.url}). Put "Closes #${task.issue.number}" in the pull request description so merging it closes the issue.`] : []),
      `- When the work is done and committed, if the repository has a remote and the GitHub CLI (gh) works, push the branch (git push -u origin ${task.branch}) and open a pull request into ${task.base ?? "the base branch"} (gh pr create --base ${task.base ?? "<base>"} --head ${task.branch}), with a clear title and a description of what changed and how it was tested. Then record its URL with the card_set_pr board tool. If you can't push or open a PR, say why in your summary.`,
    );
  }
  if (subtasks?.length) {
    lines.push(`- First merge each subtask's branch into ${task.branch}, resolving any conflicts:\n${subtasks.map((s) => `  git merge ${s.branch}`).join("\n")}`);
  }
  return lines.join("\n");
}

function cardText(task: Task): string {
  return `# Card ${task.id}: ${task.title}${task.description ? `\n\n${task.description}` : ""}`;
}

export function taskPrompt(task: Task, agent: Agent, opts: { boardTools: boolean; subtasksDone?: Task[] }): string {
  const tools = opts.boardTools ? `\n\n${BOARD_TOOLS}` : "";
  const integrate = opts.subtasksDone?.length
    ? `\n\nThis card was split into subtasks, and they are all done:\n${opts.subtasksDone
        .map((s) => `- ${s.id} ${s.title}: ${s.runs.at(-1)?.summary?.split("\n")[0] ?? "done"}`)
        .join("\n")}\nPut the pieces together, make sure the whole thing works end to end, and summarise.`
    : "";
  const proof = opts.boardTools ? `\n\n${PROOF}` : "";
  return `${HOUSE_RULES}${tools}${proof}${gitText(task, opts.subtasksDone)}${persona(agent)}\n\n${cardText(task)}${integrate}`;
}

/** The prompt for a run that continues an earlier build session after review. */
export function feedbackPrompt(task: Task): string {
  return `# Card ${task.id}: ${task.title}\n\nYour work on this card was sent back with these notes. Address every point, re-run the tests, take fresh screenshots with card_screenshot if anything people see changed, and finish with an updated summary.\n\n${task.feedback ?? ""}`;
}

export function reviewPrompt(task: Task, agent: Agent, builder: Agent | undefined): string {
  const summary = task.runs.filter((r) => r.kind !== "review").at(-1)?.summary ?? "(no summary)";
  const pr = task.prUrl ? `\nPull request: ${task.prUrl} (you can read it with gh if it is installed).` : "";
  const diff =
    task.repo && task.branch
      ? `\nThis folder is a worktree on branch ${task.branch}. Review the change with: git log ${task.base}..HEAD and git diff ${task.base}...HEAD`
      : "";
  const checks = task.checks && task.checks.state !== "running"
    ? `\nThe board ran \`${task.checks.command}\` after the build: it ${task.checks.state === "passed" ? "passed" : `FAILED. The end of its output:\n\`\`\`\n${task.checks.output ?? ""}\n\`\`\``}`
    : "";
  return `You are a reviewer in SoftwareFactory, a kanban board where a team of AI agents builds what people ask for.
${builder ? builder.name : "Another agent"} finished the card below in the current folder. Review their work:
- Read the card, then the code. If it is a git repository, look at the diff and history.
- Run it and run the tests. Check that it does what the card asks.
- Look at the screenshots on the card (card_get lists their files: Read them). Check that everything fits and looks right. If the card changes something people see and has no screenshots, take your own with card_screenshot, and ask the builder for them.
- Do not rewrite the work yourself. Small fixes are not your job; describe them instead.

Then decide, by calling exactly one board tool:
- review_approve, with a short summary of what you checked, when it does what the card asks and works.
- review_request_changes, with specific numbered notes, when something is missing, broken or untested. The builder gets your notes and continues.
${persona(agent)}

${cardText(task)}

## Builder's summary
${summary}${pr}${diff}${checks}`;
}
