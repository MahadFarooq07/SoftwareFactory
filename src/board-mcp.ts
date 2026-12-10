#!/usr/bin/env node
/**
 * The board tools, as a tiny MCP server over stdio. Claude Code starts one per agent run
 * (see Factory.mcpConfigFor) and each tool call becomes a request to the board's local API,
 * authorised by that run's token. No dependencies: newline-delimited JSON-RPC 2.0.
 */
import { createInterface } from "node:readline";

interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });

export const TOOLS: Tool[] = [
  { name: "board_view", description: "See every card on the board: its column, who is working on it, its parent card and which cards it waits for.", inputSchema: obj({}) },
  { name: "card_get", description: "Read one card in full: description, subtasks, last summary, review and recent log.", inputSchema: obj({ card_id: str("The card's id") }, ["card_id"]) },
  {
    name: "card_create",
    description:
      "Add a card to To do. By default it is a subtask of your current card: it works in the same folder, and your card waits until it is Done. Free agents pick cards up in parallel; use depends_on to make one wait for others.",
    inputSchema: obj(
      {
        title: str("Short, specific title"),
        description: str("What to build and how to know it is done"),
        depends_on: { type: "array", items: { type: "string" }, description: "Ids of cards that must be Done first" },
        as_subtask: { type: "boolean", description: "false for an independent card that your card does not wait for" },
      },
      ["title", "description"],
    ),
  },
  { name: "card_comment", description: "Leave a note on a card for people and other agents.", inputSchema: obj({ card_id: str("The card's id"), text: str("The note") }, ["card_id", "text"]) },
  {
    name: "card_move",
    description: 'Move another card to "To do", "Review" or "Done". You cannot move your own card or one an agent is working on.',
    inputSchema: obj({ card_id: str("The card's id"), column: { type: "string", enum: ["To do", "Review", "Done"] } }, ["card_id", "column"]),
  },
  { name: "card_set_pr", description: "Record the URL of the pull request you opened for your current card.", inputSchema: obj({ url: str("Pull request URL") }, ["url"]) },
  {
    name: "card_screenshot",
    description:
      "Take a screenshot of a web page or local HTML file and attach it to your card as proof of the work. Use it whenever the card changes something people see. Returns the saved file: Read it to look at the page yourself and check that everything fits.",
    inputSchema: obj(
      {
        url: str("Address of the page, like http://localhost:3000/signup or file:///full/path/page.html. Start the app first."),
        caption: str("What it shows, like \"Signup page after: error under the email field\" or \"Before: old header\""),
        width: { type: "number", description: "Window width in pixels. 1280 for desktop (default), 390 for a phone." },
        height: { type: "number", description: "Window height in pixels (default 800). Use more to capture a long page." },
      },
      ["url", "caption"],
    ),
  },
  {
    name: "card_attach",
    description: "Attach an image file (PNG, JPEG, GIF or WebP) to your card as proof of the work, such as a screenshot you took with your own tools or a design you made.",
    inputSchema: obj({ path: str("Path of the image, relative to your folder or absolute"), caption: str("What it shows") }, ["path", "caption"]),
  },
  { name: "review_approve", description: "Reviewers only: approve the work on the card you are reviewing.", inputSchema: obj({ summary: str("What you checked and why it is good") }, ["summary"]) },
  {
    name: "review_request_changes",
    description: "Reviewers only: send the card back to its builder with specific notes. The builder continues its session with them.",
    inputSchema: obj({ notes: str("Numbered, specific changes") }, ["notes"]),
  },
];

type Json = Record<string, unknown>;

export async function callBoard(url: string, token: string, action: string, args: Json): Promise<{ text: string; isError: boolean }> {
  try {
    const res = await fetch(`${url}/api/agent`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, args }),
    });
    const body = (await res.json()) as { ok?: boolean; result?: unknown; error?: string };
    if (!res.ok || !body.ok) return { text: body.error ?? `Board error ${res.status}`, isError: true };
    return { text: JSON.stringify(body.result, null, 2), isError: false };
  } catch (err) {
    return { text: `Can't reach the board: ${(err as Error).message}`, isError: true };
  }
}

/** Answer one JSON-RPC message. Returns undefined for notifications. */
export async function handle(msg: Json, env: { url: string; token: string }): Promise<Json | undefined> {
  const id = msg.id;
  const method = msg.method;
  if (id === undefined || id === null) return undefined; // a notification
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
  switch (method) {
    case "initialize": {
      const params = (msg.params ?? {}) as Json;
      return ok({
        protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "softwarefactory-board", version: "1" },
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS });
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: string; arguments?: Json };
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) return ok({ content: [{ type: "text", text: `Unknown tool ${params.name}` }], isError: true });
      const r = await callBoard(env.url, env.token, tool.name, params.arguments ?? {});
      return ok({ content: [{ type: "text", text: r.text }], isError: r.isError });
    }
    default:
      return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(method)}` } };
  }
}

function main(): void {
  const url = process.env.SOFTWAREFACTORY_URL;
  const token = process.env.SOFTWAREFACTORY_RUN_TOKEN;
  if (!url || !token) {
    process.stderr.write("board-mcp: SOFTWAREFACTORY_URL and SOFTWAREFACTORY_RUN_TOKEN must be set\n");
    process.exit(1);
  }
  createInterface({ input: process.stdin }).on("line", async (line) => {
    if (!line.trim()) return;
    let msg: Json;
    try {
      msg = JSON.parse(line) as Json;
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }) + "\n");
      return;
    }
    const reply = await handle(msg, { url, token });
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  });
}

// Run when started directly, not when imported by tests.
if (process.argv[1] && /board-mcp\.(js|ts)$/.test(process.argv[1])) main();
