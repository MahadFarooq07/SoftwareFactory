#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests. Reads the prompt from stdin and
// prints stream-json lines the way `claude -p --output-format stream-json --verbose` does.
import { writeFileSync } from "node:fs";

let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => (prompt += c));
process.stdin.on("end", () => {
  const args = process.argv.slice(2);
  writeFileSync("fake-claude-call.json", JSON.stringify({ args, prompt, hasApiKey: "ANTHROPIC_API_KEY" in process.env }));
  const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
  const mode = prompt.includes("FAIL_HARD") ? "crash" : prompt.includes("SLOW") ? "slow" : "ok";
  if (mode === "crash") {
    process.stderr.write("something broke\n");
    process.exit(3);
  }
  out({ type: "system", subtype: "init", session_id: "fake-session" });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Working on it" }] } });
  out({ type: "assistant", message: { content: [{ type: "tool_use", name: "Write", input: { file_path: "hello.txt" } }] } });
  writeFileSync("hello.txt", "hi\n");
  if (mode === "slow") {
    setTimeout(() => {}, 60_000);
    return;
  }
  out({ type: "result", subtype: "success", is_error: false, result: "Wrote hello.txt", session_id: "fake-session", total_cost_usd: 0.01 });
});
