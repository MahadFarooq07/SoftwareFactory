/** The columns of the board, left to right. */
export const COLUMNS = ["todo", "in_progress", "review", "done"] as const;
export type TaskStatus = (typeof COLUMNS)[number];

export const COLUMN_TITLES: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  review: "Review",
  done: "Done",
};

export type LogKind = "info" | "text" | "tool" | "result" | "error" | "user";

export interface LogEntry {
  at: string;
  kind: LogKind;
  text: string;
}

export interface RunRecord {
  agentId: string;
  startedAt: string;
  endedAt?: string;
  outcome?: "success" | "error" | "cancelled";
  summary?: string;
  costUsd?: number;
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
  /** Notes from the human for the next run (set by "send back"). */
  feedback?: string;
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
}

export interface Settings {
  /** New task workspaces are created under this folder. */
  workspaceRoot: string;
  /** Passed to `claude --permission-mode`. */
  permissionMode: "acceptEdits" | "bypassPermissions" | "auto" | "dontAsk";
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
  skills: Array<{ name: string; description: string }>;
}

export interface Snapshot {
  tasks: Task[];
  agents: AgentView[];
  settings: Settings;
}
