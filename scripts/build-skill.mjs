/**
 * Builds the installable klook-desk skill from the repo's single source of truth. It ships as a Claude Code plugin
 * from this repository (`.claude-plugin/marketplace.json` → `plugin/`):
 *   plugin/skills/klook-desk/SKILL.md                .claude/skills/klook-desk/SKILL.md, commands pointed at the bundled script
 *   plugin/skills/klook-desk/scripts/klook-desk.mjs  scripts/desk.ts with every dependency bundled: Node 22+, nothing to install
 *   plugin/skills/klook-desk/artifacts/*.json        abi + bytecode of the contracts setup deploys (no Foundry needed)
 */
import { build } from "esbuild";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const skillDir = path.join(root, "plugin", "skills", "klook-desk");
// Claude Code substitutes the skill's install directory for this variable in SKILL.md and allowed-tools.
const SCRIPT = '"${CLAUDE_SKILL_DIR}/scripts/klook-desk.mjs"';
const COMMAND = `node ${SCRIPT}`;
const CONTRACTS = ["TradeGuard", "PQGate", "MockERC20", "MLDSAKeyFactory", "MLDSAVerifier"];
/** Commands Claude may run without a permission prompt: reads and the agent's own trades. Owner actions, setup and attacks still ask. */
const PREAPPROVED = ["status", "signals", "markets", "fomo", "pending", "trade", "sync-price"];

for (const dir of ["scripts", "artifacts"]) {
  rmSync(path.join(skillDir, dir), { recursive: true, force: true });
  mkdirSync(path.join(skillDir, dir), { recursive: true });
}

await build({
  entryPoints: [path.join(root, "scripts", "desk.ts")],
  outfile: path.join(skillDir, "scripts", "klook-desk.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minifyWhitespace: true,
  minifySyntax: true,
  legalComments: "eof",
  // Bundled CommonJS dependencies may `require` Node builtins.
  banner: { js: 'import { createRequire as __klookRequire } from "node:module"; const require = __klookRequire(import.meta.url);' },
  define: { "process.env.KLOOK_BUNDLE": '"1"' },
  logLevel: "warning",
});

for (const name of CONTRACTS) {
  const source = path.join(root, "contracts", "out", `${name}.sol`, `${name}.json`);
  const { abi, bytecode } = JSON.parse(readFileSync(source, "utf8"));
  writeFileSync(path.join(skillDir, "artifacts", `${name}.json`), JSON.stringify({ abi, bytecode: { object: bytecode.object } }));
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
  `Run every command as \`${COMMAND} <command>\`, from any folder: the script ships with this skill and needs only Node 22+. Outside Claude Code, \`\${CLAUDE_SKILL_DIR}\` is the folder holding this SKILL.md. Keys, setup state and trade intents live in \`~/.klook\`.`,
  1,
);
skill = replaceExactly(skill, "`npm run contracts:build` (Foundry), then `npm run desk -- setup`", `\`${COMMAND} setup\``, 1);
skill = skill.replaceAll("npm run desk -- ", `${COMMAND} `);
if (skill.includes("npm run")) throw new Error("skill: repo-only instructions left after the rewrite");
skill = skill.replaceAll("`.env.desk`", "`~/.klook/.env.desk`");
const allowed = PREAPPROVED.map((command) => `  - Bash(${COMMAND} ${command}*)`).join("\n");
skill = replaceExactly(skill, "\n---\n", `\nallowed-tools:\n${allowed}\n---\n`, 1);
writeFileSync(path.join(skillDir, "SKILL.md"), skill);

console.log(`klook-desk skill: SKILL.md, scripts/klook-desk.mjs, ${CONTRACTS.length} artifacts in ${path.relative(root, skillDir)}`);
