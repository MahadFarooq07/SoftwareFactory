import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
export const MAX_SKILL_BYTES = 200_000;
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** "My Cool Skill.md" -> "my-cool-skill" */
export function skillSlug(text) {
    return (text
        .replace(/\.(md|markdown|txt)$/i, "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 64) || "skill");
}
/** Read `name:` and `description:` from YAML front matter, if there is any. */
export function readFrontMatter(content) {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
    if (!m)
        return { body: content };
    const fields = {};
    for (const line of m[1].split(/\r?\n/)) {
        const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
        if (kv)
            fields[kv[1].toLowerCase()] = kv[2].replace(/^["']|["']$/g, "").trim();
    }
    return { name: fields.name, description: fields.description, body: content.slice(m[0].length) };
}
/**
 * Turn an uploaded Markdown file into a Claude Code SKILL.md: keeps its front matter when it has
 * a name and description, otherwise writes one from the file name and first line.
 */
export function toSkill(fileName, content) {
    if (Buffer.byteLength(content) > MAX_SKILL_BYTES)
        throw new Error("Skill file is too large (200 KB max)");
    const fm = readFrontMatter(content);
    const name = skillSlug(fm.name ?? fileName);
    if (!NAME.test(name))
        throw new Error(`Can't make a skill name from "${fileName}"`);
    const firstLine = fm.body
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, "").trim())
        .find((l) => l.length > 0);
    const description = (fm.description || firstLine || `Skill ${name}`).replace(/\s+/g, " ").slice(0, 1000);
    const skillMd = `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\n---\n\n${fm.body.trim()}\n`;
    return { info: { name, description }, skillMd };
}
/**
 * Each agent's skills live in its own Claude Code plugin folder:
 *   <root>/<agentId>/plugin/.claude-plugin/plugin.json
 *   <root>/<agentId>/plugin/skills/<name>/SKILL.md
 * and every run of that agent loads it with `claude --plugin-dir`, so skills never touch the task's folder.
 */
export class SkillLibrary {
    root;
    constructor(root) {
        this.root = root;
    }
    safeId(agentId) {
        if (!/^[\w-]{1,80}$/.test(agentId))
            throw new Error("Bad agent id");
        return agentId;
    }
    pluginDir(agentId) {
        return path.join(this.root, this.safeId(agentId), "plugin");
    }
    /** The plugin folder to load for this agent, or undefined when it has no skills. */
    pluginDirIfAny(agentId) {
        return this.list(agentId).length ? this.pluginDir(agentId) : undefined;
    }
    add(agentId, fileName, content) {
        const { info, skillMd } = toSkill(fileName, content);
        const dir = this.pluginDir(agentId);
        mkdirSync(path.join(dir, ".claude-plugin"), { recursive: true });
        writeFileSync(path.join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: `sf-${skillSlug(agentId)}`, version: "1.0.0", description: "Skills for one SoftwareFactory agent" }, null, 2));
        const skillDir = path.join(dir, "skills", info.name);
        mkdirSync(skillDir, { recursive: true });
        writeFileSync(path.join(skillDir, "SKILL.md"), skillMd);
        return info;
    }
    remove(agentId, name) {
        if (!NAME.test(name))
            throw new Error("Bad skill name");
        rmSync(path.join(this.pluginDir(agentId), "skills", name), { recursive: true, force: true });
    }
    read(agentId, name) {
        if (!NAME.test(name))
            throw new Error("Bad skill name");
        return readFileSync(path.join(this.pluginDir(agentId), "skills", name, "SKILL.md"), "utf8");
    }
    list(agentId) {
        const dir = path.join(this.pluginDir(agentId), "skills");
        if (!existsSync(dir))
            return [];
        const out = [];
        for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (!e.isDirectory())
                continue;
            try {
                const fm = readFrontMatter(readFileSync(path.join(dir, e.name, "SKILL.md"), "utf8"));
                out.push({ name: e.name, description: fm.description ?? "" });
            }
            catch {
                /* a folder without SKILL.md is not a skill */
            }
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
    }
    removeAgent(agentId) {
        rmSync(path.join(this.root, this.safeId(agentId)), { recursive: true, force: true });
    }
}
