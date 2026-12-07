import type { Agent, Task } from "./types.ts";

const HOUSE_RULES = `You are an agent in SoftwareFactory, a kanban board where AI agents build what people ask for.
Work only inside the current folder, which belongs to this task.
- Build the smallest thing that fully does what the task asks, and make it actually run.
- Add automated tests where they make sense, and run them until they pass.
- If the folder is a git repository, commit your work on the current branch with a clear message.
- Do not ask questions: nobody can answer until you finish. Make sensible assumptions and list them at the end.
- Finish with a short summary for the person reviewing: what you built, how to run it, how you tested it, and any assumptions.`;

export function taskPrompt(task: Task, agent: Agent): string {
  const role = agent.role ? `\n\n# Your persona\n${agent.role}` : "";
  const desc = task.description ? `\n\n${task.description}` : "";
  return `${HOUSE_RULES}${role}\n\n# Task: ${task.title}${desc}`;
}

/** The prompt for a run that continues an earlier session after the reviewer sent the task back. */
export function feedbackPrompt(task: Task): string {
  return `The reviewer sent this task back with these notes. Address every point, re-run the tests, and finish with an updated summary.\n\n${task.feedback ?? ""}`;
}
