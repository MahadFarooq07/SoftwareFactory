import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_LOG_ENTRIES, Store, slugify } from "../src/store.ts";
import { settings } from "./helpers.ts";

describe("Store", () => {
  it("starts with two builders, a reviewer and an empty board", () => {
    const s = Store.open(undefined, { ...settings });
    expect(s.agents().map((a) => [a.name, a.duties])).toEqual([
      ["Ada", ["build"]],
      ["Linus", ["build"]],
      ["Grace", ["review"]],
    ]);
    expect(s.tasks()).toEqual([]);
  });

  it("gives each task its own folder under the workspace root", () => {
    const s = Store.open(undefined, { ...settings });
    const t = s.createTask({ title: "Weather CLI!" });
    expect(t.workspace).toBe(path.join("/tmp/sf-test", `weather-cli-${t.id}`));
    expect(t.status).toBe("todo");
    const own = s.createTask({ title: "Fix bug", workspace: "/tmp/my-repo" });
    expect(own.workspace).toBe(path.resolve("/tmp/my-repo"));
  });

  it("rejects empty titles and unknown columns", () => {
    const s = Store.open(undefined, { ...settings });
    expect(() => s.createTask({ title: "  " })).toThrow();
    const t = s.createTask({ title: "x" });
    expect(() => s.setStatus(t.id, "nope" as never)).toThrow(/Unknown column/);
  });

  it("saves to disk and loads back", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-store-"));
    const file = path.join(dir, "state.json");
    const a = Store.open(file, { ...settings });
    const t = a.createTask({ title: "Persist me", description: "please" });
    a.addAgent({ name: "Grace", model: "opus" });
    a.saveNow();
    expect(JSON.parse(readFileSync(file, "utf8")).tasks[0].title).toBe("Persist me");

    const b = Store.open(file, { ...settings });
    expect(b.getTask(t.id).description).toBe("please");
    expect(b.agents().map((x) => x.name)).toEqual(["Ada", "Linus", "Grace", "Grace"]);
  });

  it("puts tasks that were mid-run back in To do after a restart", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-store-"));
    const file = path.join(dir, "state.json");
    const a = Store.open(file, { ...settings });
    const t = a.createTask({ title: "Interrupted" });
    a.mutateTask(t.id, (x) => {
      x.status = "in_progress";
      x.agentId = "agent-1";
      x.runs.push({ agentId: "agent-1", startedAt: new Date().toISOString() });
    });
    a.saveNow();

    const b = Store.open(file, { ...settings });
    const back = b.getTask(t.id);
    expect(back.status).toBe("todo");
    expect(back.agentId).toBeUndefined();
    expect(back.runs[0]!.outcome).toBe("cancelled");
  });

  it("caps each task's log", () => {
    const s = Store.open(undefined, { ...settings });
    const t = s.createTask({ title: "chatty" });
    for (let i = 0; i < MAX_LOG_ENTRIES + 50; i++) s.log(t.id, "text", `line ${i}`);
    expect(s.getTask(t.id).log).toHaveLength(MAX_LOG_ENTRIES);
    expect(s.getTask(t.id).log.at(-1)!.text).toBe(`line ${MAX_LOG_ENTRIES + 49}`);
  });

  it("emits change and log events", () => {
    const s = Store.open(undefined, { ...settings });
    let changes = 0;
    const logs: string[] = [];
    s.on("change", () => changes++);
    s.on("log", (e: { entry: { text: string } }) => logs.push(e.entry.text));
    const t = s.createTask({ title: "x" });
    s.log(t.id, "info", "hello");
    expect(changes).toBe(1);
    expect(logs).toEqual(["hello"]);
  });
});

describe("slugify", () => {
  it("makes short safe folder names", () => {
    expect(slugify("Build a Todo App!!")).toBe("build-a-todo-app");
    expect(slugify("???")).toBe("task");
    expect(slugify("a".repeat(100))).toHaveLength(40);
  });
});
