import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Factory } from "../src/factory.ts";
import { ClaudeCliRunner } from "../src/runner.ts";
import { SkillLibrary, readFrontMatter, skillSlug, toSkill } from "../src/skills.ts";
import { Store } from "../src/store.ts";
import { FakeRunner, settings } from "./helpers.ts";

const lib = () => new SkillLibrary(mkdtempSync(path.join(tmpdir(), "sf-skills-")));

describe("toSkill", () => {
  it("keeps front matter that has a name and description", () => {
    const { info, skillMd } = toSkill("x.md", "---\nname: Code Review\ndescription: Reviews diffs\n---\n# Steps\nRead the diff.");
    expect(info).toEqual({ name: "code-review", description: "Reviews diffs" });
    expect(readFrontMatter(skillMd)).toMatchObject({ name: "code-review", description: "Reviews diffs" });
    expect(skillMd).toContain("Read the diff.");
  });

  it("writes front matter for a plain Markdown file", () => {
    const { info, skillMd } = toSkill("Write Tests First.md", "# Always write the failing test first\n\nThen code.");
    expect(info).toEqual({ name: "write-tests-first", description: "Always write the failing test first" });
    expect(skillMd.startsWith("---\nname: write-tests-first\n")).toBe(true);
  });

  it("rejects huge files", () => {
    expect(() => toSkill("big.md", "x".repeat(200_001))).toThrow(/too large/);
  });

  it("slugs names", () => {
    expect(skillSlug("My Skill!.MD")).toBe("my-skill");
  });
});

describe("SkillLibrary", () => {
  it("stores skills as a Claude Code plugin per agent", () => {
    const l = lib();
    expect(l.pluginDirIfAny("agent-1")).toBeUndefined();
    l.add("agent-1", "testing.md", "# Test everything");
    const dir = l.pluginDirIfAny("agent-1")!;
    expect(JSON.parse(readFileSync(path.join(dir, ".claude-plugin", "plugin.json"), "utf8")).name).toBe("sf-agent-1");
    expect(existsSync(path.join(dir, "skills", "testing", "SKILL.md"))).toBe(true);
    expect(l.list("agent-1")).toEqual([{ name: "testing", description: "Test everything" }]);
    expect(l.list("agent-2")).toEqual([]);
    l.remove("agent-1", "testing");
    expect(l.list("agent-1")).toEqual([]);
  });

  it("refuses path tricks", () => {
    const l = lib();
    expect(() => l.pluginDir("../x")).toThrow();
    expect(() => l.remove("agent-1", "../../etc")).toThrow();
  });
});

describe("skills in runs", () => {
  it("loads the agent's skills with --plugin-dir and puts its persona in the prompt", async () => {
    const skills = lib();
    const store = Store.open(undefined, { ...settings });
    store.updateAgent("agent-1", { role: "You are a meticulous reviewer." });
    store.updateAgent("agent-2", { paused: true });
    const runner = new FakeRunner();
    const factory = new Factory(store, runner, skills);
    factory.addSkill("agent-1", "lint.md", "# Run the linter");
    expect(factory.snapshot().agents[0]!.skills).toEqual([{ name: "lint", description: "Run the linter" }]);
    factory.start();
    factory.createTask({ title: "x" });
    await factory.idle();
    expect(runner.calls[0]!.pluginDir).toBe(skills.pluginDir("agent-1"));
    expect(runner.calls[0]!.prompt).toContain("# Your persona\nYou are a meticulous reviewer.");
  });

  it("passes --plugin-dir to the CLI, quoting nothing on POSIX", () => {
    const args = new ClaudeCliRunner({ bin: "claude" }).buildArgs({ permissionMode: "acceptEdits", pluginDir: "C:\\Users\\Mahad Farooq\\.softwarefactory\\agents\\a\\plugin" });
    expect(args.slice(-2)).toEqual(["--plugin-dir", "C:\\Users\\Mahad Farooq\\.softwarefactory\\agents\\a\\plugin"]);
  });
});
