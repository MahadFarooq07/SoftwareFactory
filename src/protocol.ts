import type { Agent, Capability, Duty, LogEntry, PermissionMode, Settings, Snapshot, Task, TaskStatus } from "./types.ts";
import { CAPABILITIES, COLUMNS } from "./types.ts";

/** A task as the board sees it: without its log, which is fetched on demand. */
export type TaskCard = Omit<Task, "log"> & { logCount: number; lastLog?: LogEntry };

export type ClientMessage =
  | { type: "createTask"; title: string; description?: string; workspace?: string }
  | { type: "updateTask"; taskId: string; title?: string; description?: string }
  | { type: "moveTask"; taskId: string; status: TaskStatus }
  | { type: "approve"; taskId: string }
  | { type: "requestReview"; taskId: string }
  | { type: "sendBack"; taskId: string; notes: string }
  | { type: "message"; taskId: string; text: string }
  | { type: "agentInvite"; agentId: string }
  | { type: "resumeNow" }
  | { type: "importIssues" }
  | { type: "cancel"; taskId: string }
  | { type: "deleteTask"; taskId: string }
  | { type: "getLog"; taskId: string }
  | { type: "addAgent"; name: string; model?: string; role?: string; duties?: Duty[]; blocked?: Capability[]; permissionMode?: PermissionMode | "" }
  | {
      type: "updateAgent";
      agentId: string;
      name?: string;
      model?: string;
      role?: string;
      paused?: boolean;
      duties?: Duty[];
      blocked?: Capability[];
      permissionMode?: PermissionMode | "";
    }
  | { type: "removeAgent"; agentId: string }
  | { type: "addSkill"; agentId: string; fileName: string; content: string }
  | { type: "removeSkill"; agentId: string; name: string }
  | { type: "getSkill"; agentId: string; name: string }
  | { type: "updateSettings"; workspaceRoot?: string; permissionMode?: Settings["permissionMode"]; autoApprove?: boolean; autoMerge?: boolean; repoPath?: string; baseBranch?: string; setupCommand?: string; checkCommand?: string; issueLabel?: string };

/** Every client message carries an id, echoed back in its ack. */
export type ClientEnvelope = ClientMessage & { id: string };

export type ServerMessage =
  | { type: "hello"; version: string; claude: ClaudeStatus }
  | { type: "snapshot"; tasks: TaskCard[]; agents: Snapshot["agents"]; settings: Settings; notice?: string; limitUntil?: string }
  | { type: "log"; taskId: string; entry: LogEntry }
  | { type: "taskLog"; taskId: string; log: LogEntry[] }
  | { type: "ack"; id: string; ok: true; result?: unknown }
  | { type: "ack"; id: string; ok: false; error: string };

export interface ClaudeStatus {
  found: boolean;
  version?: string;
  demo: boolean;
}

export function toCard(t: Task): TaskCard {
  const { log, ...rest } = t;
  return { ...rest, logCount: log.length, lastLog: log.at(-1) };
}

const MODEL = /^[\w.:\-\[\]/@]*$/;

function model(o: Record<string, unknown>): string | undefined {
  const m = str(o, "model", false, 100);
  if (m && !MODEL.test(m)) throw new Error("Model must be a name like opus, sonnet or claude-opus-5-5");
  return m;
}

function blocked(o: Record<string, unknown>): Capability[] | undefined {
  if (o.blocked === undefined) return undefined;
  if (!Array.isArray(o.blocked) || !o.blocked.every((c) => CAPABILITIES.includes(c as Capability))) {
    throw new Error(`blocked must be a list of ${CAPABILITIES.join(", ")}`);
  }
  return o.blocked as Capability[];
}

function agentMode(o: Record<string, unknown>): PermissionMode | "" | undefined {
  const m = str(o, "permissionMode", false, 40);
  if (m === undefined || m === "") return m;
  if (!PERMISSION_MODES.includes(m as PermissionMode)) throw new Error(`Unknown permission mode: ${m}`);
  return m as PermissionMode;
}

function duties(o: Record<string, unknown>): Duty[] | undefined {
  if (o.duties === undefined) return undefined;
  if (!Array.isArray(o.duties) || !o.duties.length || !o.duties.every((d) => d === "build" || d === "review")) {
    throw new Error('duties must be a list of "build" and/or "review"');
  }
  return o.duties as Duty[];
}

const PERMISSION_MODES: Settings["permissionMode"][] = ["acceptEdits", "bypassPermissions", "auto", "dontAsk"];

function str(o: Record<string, unknown>, key: string, required: boolean, max = 20_000): string | undefined {
  const v = o[key];
  if (v === undefined || v === null) {
    if (required) throw new Error(`Missing ${key}`);
    return undefined;
  }
  if (typeof v !== "string") throw new Error(`${key} must be text`);
  if (v.length > max) throw new Error(`${key} is too long`);
  return v;
}

/** Check a message from the browser and return it typed, or throw a readable error. */
export function parseClientMessage(raw: string): ClientEnvelope {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error("Message is not JSON");
  }
  if (!o || typeof o !== "object") throw new Error("Message must be an object");
  const id = str(o, "id", true, 100)!;
  const taskId = () => str(o, "taskId", true, 100)!;
  const agentId = () => str(o, "agentId", true, 100)!;
  switch (o.type) {
    case "createTask":
      return {
        id,
        type: "createTask",
        title: str(o, "title", true, 300)!,
        description: str(o, "description", false),
        workspace: str(o, "workspace", false, 1000),
      };
    case "updateTask":
      return { id, type: "updateTask", taskId: taskId(), title: str(o, "title", false, 300), description: str(o, "description", false) };
    case "moveTask": {
      const status = str(o, "status", true, 40) as TaskStatus;
      if (!COLUMNS.includes(status)) throw new Error(`Unknown column: ${status}`);
      return { id, type: "moveTask", taskId: taskId(), status };
    }
    case "approve":
    case "requestReview":
    case "cancel":
    case "deleteTask":
    case "getLog":
      return { id, type: o.type, taskId: taskId() };
    case "agentInvite":
      return { id, type: "agentInvite", agentId: agentId() };
    case "resumeNow":
      return { id, type: "resumeNow" };
    case "importIssues":
      return { id, type: "importIssues" };
    case "message":
      return { id, type: "message", taskId: taskId(), text: str(o, "text", true, 20_000)! };
    case "sendBack":
      return { id, type: "sendBack", taskId: taskId(), notes: str(o, "notes", true)! };
    case "addAgent":
      return {
        id,
        type: "addAgent",
        name: str(o, "name", true, 60)!,
        model: model(o),
        role: str(o, "role", false, 20_000),
        duties: duties(o),
        blocked: blocked(o),
        permissionMode: agentMode(o),
      };
    case "updateAgent": {
      if (o.paused !== undefined && typeof o.paused !== "boolean") throw new Error("paused must be true or false");
      return {
        id,
        type: "updateAgent",
        agentId: agentId(),
        name: str(o, "name", false, 60),
        model: model(o),
        role: str(o, "role", false, 20_000),
        paused: o.paused as boolean | undefined,
        duties: duties(o),
        blocked: blocked(o),
        permissionMode: agentMode(o),
      };
    }
    case "removeAgent":
      return { id, type: "removeAgent", agentId: agentId() };
    case "addSkill":
      return { id, type: "addSkill", agentId: agentId(), fileName: str(o, "fileName", true, 200)!, content: str(o, "content", true, 200_000)! };
    case "removeSkill":
    case "getSkill":
      return { id, type: o.type, agentId: agentId(), name: str(o, "name", true, 64)! };
    case "updateSettings": {
      const permissionMode = str(o, "permissionMode", false, 40) as Settings["permissionMode"] | undefined;
      if (permissionMode && !PERMISSION_MODES.includes(permissionMode)) throw new Error(`Unknown permission mode: ${permissionMode}`);
      if (o.autoApprove !== undefined && typeof o.autoApprove !== "boolean") throw new Error("autoApprove must be true or false");
      if (o.autoMerge !== undefined && typeof o.autoMerge !== "boolean") throw new Error("autoMerge must be true or false");
      return {
        id,
        type: "updateSettings",
        workspaceRoot: str(o, "workspaceRoot", false, 1000),
        permissionMode,
        autoApprove: o.autoApprove as boolean | undefined,
        autoMerge: o.autoMerge as boolean | undefined,
        repoPath: str(o, "repoPath", false, 1000),
        setupCommand: str(o, "setupCommand", false, 500),
        checkCommand: str(o, "checkCommand", false, 500),
        issueLabel: str(o, "issueLabel", false, 100),
        baseBranch: str(o, "baseBranch", false, 200),
      };
    }
    default:
      throw new Error(`Unknown message type: ${String(o.type)}`);
  }
}

export type { Agent };
