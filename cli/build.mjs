/**
 * Builds the `klook-desk` npm package from the repo's single source of truth:
 *   dist/klook-desk.mjs   scripts/desk.ts bundled (dependencies stay external)
 *   artifacts/*.json      abi + bytecode of the contracts setup deploys (no Foundry needed)
 *   skill/SKILL.md        .claude/skills/klook-desk/SKILL.md with npx commands
 */
import { build } from "esbuild";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const cli = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(cli);
const COMMAND = "npx -y klook-desk";
const CONTRACTS = ["TradeGuard", "PQGate", "MockERC20", "MLDSAKeyFactory", "MLDSAVerifier"];

for (const dir of ["dist", "artifacts", "skill"]) {
  rmSync(path.join(cli, dir), { recursive: true, force: true });
  mkdirSync(path.join(cli, dir));
}

const bin = path.join(cli, "dist", "klook-desk.mjs");
await build({
  entryPoints: [path.join(root, "scripts", "desk.ts")],
  outfile: bin,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  packages: "external",
  banner: { js: "#!/usr/bin/env node" },
  define: { "process.env.KLOOK_CMD": JSON.stringify(COMMAND) },
  logLevel: "warning",
});
chmodSync(bin, 0o755);

for (const name of CONTRACTS) {
  const source = path.join(root, "contracts", "out", `${name}.sol`, `${name}.json`);
  const { abi, bytecode } = JSON.parse(readFileSync(source, "utf8"));
  writeFileSync(path.join(cli, "artifacts", `${name}.json`), JSON.stringify({ abi, bytecode: { object: bytecode.object } }));
}

/** Replaces `from` exactly `count` times, so a reworded skill fails the build instead of shipping stale text. */
function replaceExactly(text, from, to, count) {
  const found = text.split(from).length - 1;
  if (found !== count) throw new Error(`skill: expected ${count}× ${JSON.stringify(from)}, found ${found}`);
  return text.replaceAll(from, to);
}

let skill = readFileSync(path.join(root, ".claude", "skills", "klook-desk", "SKILL.md"), "utf8");
skill = replaceExactly(
  skill,
  "Run everything from the repo root with `npm run desk -- <command>`. Add `--network base-sepolia-fork` to rehearse on a local fork started with `npm run fork`.",
  `Run every command as \`${COMMAND} <command>\`, from any folder. Keys, setup state and trade intents live in \`~/.klook\`.`,
  1,
);
skill = replaceExactly(skill, "`npm run contracts:build` (Foundry), then `npm run desk -- setup`", `\`${COMMAND} setup\``, 1);
skill = skill.replaceAll("npm run desk -- ", `${COMMAND} `);
if (skill.includes("npm run")) throw new Error("skill: repo-only instructions left after the npx rewrite");
skill = skill.replaceAll("`.env.desk`", "`~/.klook/.env.desk`");
writeFileSync(path.join(cli, "skill", "SKILL.md"), skill);

const { version } = JSON.parse(readFileSync(path.join(cli, "package.json"), "utf8"));
console.log(`klook-desk ${version}: dist, ${CONTRACTS.length} artifacts, skill`);
