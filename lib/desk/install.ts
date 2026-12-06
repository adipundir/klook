import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Installs (or updates) the skill shipped in the npm package as a personal Claude Code skill.
 * Returns null in a checkout, where Claude Code already loads `.claude/skills/klook-desk`.
 */
export function installSkill(): string | null {
  const source = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url));
  if (!existsSync(source)) return null;
  const target = path.join(homedir(), ".claude", "skills", "klook-desk", "SKILL.md");
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
  return target;
}
