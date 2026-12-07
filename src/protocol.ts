import type { Agent, LogEntry, Settings, Snapshot, Task, TaskStatus } from "./types.ts";
import { COLUMNS } from "./types.ts";

/** A task as the board sees it: without its log, which is fetched on demand. */
export type TaskCard = Omit<Task, "log"> & { logCount: number; lastLog?: LogEntry };

export type ClientMessage =
  | { type: "createTask"; title: string; description?: string; workspace?: string }
  | { type: "updateTask"; taskId: string; title?: string; description?: string }
  | { type: "moveTask"; taskId: string; status: TaskStatus }
  | { type: "approve"; taskId: string }
  | { type: "sendBack"; taskId: string; notes: string }
  | { type: "cancel"; taskId: string }
  | { type: "deleteTask"; taskId: string }
  | { type: "getLog"; taskId: string }
  | { type: "addAgent"; name: string; model?: string; role?: string }
  | { type: "updateAgent"; agentId: string; name?: string; model?: string; role?: string; paused?: boolean }
  | { type: "removeAgent"; agentId: string }
  | { type: "addSkill"; agentId: string; fileName: string; content: string }
  | { type: "removeSkill"; agentId: string; name: string }
  | { type: "getSkill"; agentId: string; name: string }
  | { type: "updateSettings"; workspaceRoot?: string; permissionMode?: Settings["permissionMode"] };

/** Every client message carries an id, echoed back in its ack. */
export type ClientEnvelope = ClientMessage & { id: string };

export type ServerMessage =
  | { type: "hello"; version: string; claude: ClaudeStatus }
  | { type: "snapshot"; tasks: TaskCard[]; agents: Snapshot["agents"]; settings: Settings }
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
    case "cancel":
    case "deleteTask":
    case "getLog":
      return { id, type: o.type, taskId: taskId() };
    case "sendBack":
      return { id, type: "sendBack", taskId: taskId(), notes: str(o, "notes", true)! };
    case "addAgent":
      return { id, type: "addAgent", name: str(o, "name", true, 60)!, model: model(o), role: str(o, "role", false, 20_000) };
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
      return { id, type: "updateSettings", workspaceRoot: str(o, "workspaceRoot", false, 1000), permissionMode };
    }
    default:
      throw new Error(`Unknown message type: ${String(o.type)}`);
  }
}

export type { Agent };
