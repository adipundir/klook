import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

let cached: string | null = null;

/**
 * Where the desk keeps keys, setup state, intents and deployments. `KLOOK_HOME` wins. A klook checkout
 * (`contracts/foundry.toml` or `.env.desk` in the working directory) uses itself, so `npm run desk` keeps
 * working in the repo. The skill's bundled script uses `~/.klook`, wherever Claude runs it from.
 */
export function deskHome(): string {
  if (cached) return cached;
  const cwd = process.cwd();
  if (process.env.KLOOK_HOME) cached = path.resolve(process.env.KLOOK_HOME);
  else if (existsSync(path.join(cwd, ".env.desk")) || existsSync(path.join(cwd, "contracts", "foundry.toml"))) cached = cwd;
  else cached = path.join(homedir(), ".klook");
  return cached;
}

export const deskPath = (...parts: string[]) => path.join(deskHome(), ...parts);

/** How a user runs a desk command: the skill's bundled script runs itself with node; a checkout uses the npm script. */
export const deskCommand = (args: string) =>
  process.env.KLOOK_BUNDLE ? `node "${process.argv[1]}" ${args}` : `npm run desk -- ${args}`;
