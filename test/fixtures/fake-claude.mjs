#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests. Reads stream-json user messages from stdin and
// prints stream-json lines the way `claude -p --input-format stream-json --output-format stream-json --verbose` does:
// one turn, ending in a result, for each message, until stdin closes.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const messages = [];
let first = true;
let slow = false;

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const text = JSON.parse(line).message.content;
  messages.push(text);
  writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt: messages[0], messages, hasApiKey: "ANTHROPIC_API_KEY" in process.env }));
  if (first) {
    first = false;
    if (text.includes("FAIL_HARD")) {
      process.stderr.write("something broke\n");
      process.exit(3);
    }
    out({ type: "system", subtype: "init", session_id: "fake-session" });
    out({ type: "assistant", message: { content: [{ type: "text", text: "Working on it" }] } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "hello.txt" } }] } });
    writeFileSync("hello.txt", "hi\n");
    if (text.includes("SLOW")) return void (slow = true);
    if (text.includes("WAIT_FOR_MESSAGE")) return; // the turn ends when the test sends a message
    out({ type: "result", subtype: "success", is_error: false, result: "Wrote hello.txt", session_id: "fake-session", total_cost_usd: 0.01 });
    return;
  }
  if (slow) return;
  out({ type: "assistant", message: { content: [{ type: "text", text: `Heard: ${text}` }] } });
  // A message sent mid-turn joins the current turn: one result covers both.
  out({ type: "result", subtype: "success", is_error: false, result: `Done, and noted: ${text}`, session_id: "fake-session", total_cost_usd: 0.02 });
});
process.stdin.on("end", () => {
  if (!slow) process.exit(0);
});
