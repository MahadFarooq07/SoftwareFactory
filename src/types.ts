/** The columns of the board, left to right. */
export const COLUMNS = ["todo", "in_progress", "review", "done"] as const;
export type TaskStatus = (typeof COLUMNS)[number];

export const COLUMN_TITLES: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  review: "Review",
  done: "Done",
};

export type LogKind = "info" | "text" | "thinking" | "tool" | "output" | "result" | "error" | "user" | "comment";

export interface LogEntry {
  at: string;
  kind: LogKind;
  text: string;
  /** The agent whose run wrote this line, if any. */
  agentId?: string;
}

/** What a run is for: building the card, or reviewing someone else's work on it. */
export type RunKind = "build" | "review";

export interface RunRecord {
  agentId: string;
  kind?: RunKind;
  startedAt: string;
  endedAt?: string;
  outcome?: "success" | "error" | "cancelled";
  summary?: string;
  costUsd?: number;
}

/** An image on a card: a screenshot an agent took, or an image file it attached. */
export interface Shot {
  id: string;
  /** File name in the card's screenshot folder. */
  file: string;
  caption: string;
  /** The page it shows, for screenshots. */
  url?: string;
  width?: number;
  height?: number;
  agentId?: string;
  at: string;
}

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  /** The agent working on it now, if any. */
  agentId?: string;
  /** Folder the agent works in. */
  workspace: string;
  /** Claude Code session, so a send-back continues the same conversation. */
  sessionId?: string;
  /** Notes for the next build run, from a person or a reviewer agent. */
  feedback?: string;
  /** The card this one was split from. */
  parentId?: string;
  /** Cards that must be Done before an agent starts this one. */
  dependsOn: string[];
  /** Set when a build finishes and a reviewer agent should look at it. */
  needsReview?: boolean;
  /** The latest review by an agent. */
  review?: { agentId: string; verdict: "approved" | "changes"; notes: string; at: string };
  /** The GitHub issue this card came from. Its pull request closes it. */
  issue?: { number: number; url: string };
  /** Pull request for this card's work, if the agent opened one. */
  prUrl?: string;
  /** What the board last saw on that pull request. */
  pr?: { number?: number; state: "open" | "merged" | "closed"; checks: "none" | "pending" | "passing" | "failing"; failing?: string[]; checkedAt: string; mergeError?: string; conflict?: boolean };
  /** Reviews and comments on the pull request up to this time have been handled. */
  prSeenAt?: string;
  /** The builder was sent back for the pull request's merge conflicts; cleared once they are gone. */
  prConflictSent?: boolean;
  /** The last time the board ran the project's tests on this card's folder, after a build. */
  checks?: { command: string; state: "running" | "passed" | "failed"; at: string; ms?: number; output?: string };
  /** How many times the builder was sent back because those tests failed. */
  checkFixes?: number;
  /** The screenshots comment the board keeps on the pull request: how many images it shows. */
  prShots?: { commentId?: number; count: number; error?: string };
  /** How many times the builder was sent back because the pull request's checks failed. */
  ciFixes?: number;
  /** Git repository this card works in, through its own worktree. */
  repo?: string;
  /** The card's branch, checked out in its worktree. */
  branch?: string;
  /** What the branch starts from and merges back into: the repo's base branch, or the parent card's branch. */
  base?: string;
  /** Screenshots and images attached as proof of the work, oldest first. */
  shots?: Shot[];
  runs: RunRecord[];
  log: LogEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  name: string;
  /** A Claude Code model alias or id, e.g. "opus" or "sonnet". Empty uses your CLI default. */
  model: string;
  /** The agent's persona: who it is and how it works. Added to every task it runs. */
  role: string;
  /** Paused agents pick up no new work. */
  paused: boolean;
  /** What this agent picks up: To do cards to build, Review cards to review, or both. */
  duties: Duty[];
  /** Capabilities turned off for this agent. Empty means it can do everything. */
  blocked?: Capability[];
  /** Overrides the board's permission mode for this agent's runs. */
  permissionMode?: PermissionMode;
}

export type Duty = "build" | "review";

/** Things an agent can be allowed or not: edit files, run commands, use the web. */
export type Capability = "edit" | "run" | "web";
export const CAPABILITIES: Capability[] = ["edit", "run", "web"];

/** The Claude Code tools each capability covers. */
export const CAPABILITY_TOOLS: Record<Capability, string[]> = {
  edit: ["Edit", "Write", "MultiEdit", "NotebookEdit"],
  run: ["Bash"],
  web: ["WebFetch", "WebSearch"],
};

export type PermissionMode = "acceptEdits" | "bypassPermissions" | "auto" | "dontAsk";

export interface Settings {
  /** New task workspaces are created under this folder. */
  workspaceRoot: string;
  /** Passed to `claude --permission-mode`. */
  permissionMode: PermissionMode;
  /** When a reviewer agent approves, move the card to Done without waiting for a person. */
  autoApprove: boolean;
  /** Merge a card's pull request once the card is Done and its checks pass. */
  autoMerge?: boolean;
  /** A local git repository. When set, each new card gets its own branch and worktree of it. */
  repoPath?: string;
  /** Branch new cards start from. Empty means whatever the repository has checked out. */
  baseBranch?: string;
  /** Open GitHub issues with this label become cards by themselves. Empty: only when you press Import. */
  issueLabel?: string;
  /** Installs dependencies in each new worktree. Empty: detect it (npm ci and friends). "none": skip. */
  setupCommand?: string;
  /** Runs the tests after each build, before review. Empty: detect it (npm test, cargo test, ...). "none": skip. */
  checkCommand?: string;
}

export interface BoardState {
  version: 1;
  tasks: Task[];
  agents: Agent[];
  settings: Settings;
}

/** What the agents sidebar shows for each agent. */
export interface AgentView extends Agent {
  busy: boolean;
  taskId?: string;
  /** "build" or "review" while busy. */
  doing?: RunKind;
  skills: Array<{ name: string; description: string }>;
  /** Runs in its own terminal, connected by an invite. */
  terminal: boolean;
}

export interface Snapshot {
  tasks: Task[];
  agents: AgentView[];
  settings: Settings;
  /** A problem the person must fix before agents can work, such as Claude Code not being signed in. */
  notice?: string;
  /** Agents wait until then: the Claude usage limit was hit. */
  limitUntil?: string;
}
