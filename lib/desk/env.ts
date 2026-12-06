import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { generatePrivateKey } from "viem/accounts";
import type { Hex } from "viem";
import { deskCommand, deskPath } from "./home";

/** Secrets for the desk live here, never in Next.js env files (Next does not load this name). */
export const envFile = () => deskPath(".env.desk");

/** ECDSA keys. Bloxchain verifies meta-transaction signers with ecrecover, so the agent stays ECDSA. */
export const KEY_NAMES = ["FUNDER_PRIVATE_KEY", "AGENT_PRIVATE_KEY", "SENTINEL_GAS_PRIVATE_KEY"] as const;
export type KeyName = (typeof KEY_NAMES)[number];

/** ML-DSA-44 key seeds, one per PQGate. */
export const SEED_NAMES = ["SENTINEL_MLDSA_SEED", "OWNER_MLDSA_SEED", "RECOVERY_MLDSA_SEED"] as const;
export type SeedName = (typeof SEED_NAMES)[number];

/** Keys a v1 desk file named differently: the funded v1 owner key keeps its ETH as the funder. */
const RENAMED: Partial<Record<KeyName, string>> = { FUNDER_PRIVATE_KEY: "OWNER_PRIVATE_KEY" };

let cache: Record<string, string> | null = null;

function parse(): Record<string, string> {
  if (cache) return cache;
  const file = envFile();
  if (!existsSync(file)) {
    throw new Error(`Missing ${file}. Run \`${deskCommand("keys")}\` to create testnet keys.`);
  }
  const values: Record<string, string> = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  cache = values;
  return values;
}

export function secret(name: KeyName | SeedName): Hex {
  const value = parse()[name];
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error(`${envFile()}: ${name} is missing or malformed; run \`${deskCommand("keys")}\` to add missing keys`);
  }
  return value as Hex;
}

export function setting(name: string): string | undefined {
  return process.env[name] ?? (existsSync(envFile()) ? parse()[name] : undefined);
}

/**
 * Creates the env file, or adds the keys a newer desk needs to an existing one without touching present
 * values. Returns the names it added (empty when nothing was missing).
 */
export function ensureKeys(): string[] {
  const file = envFile();
  const exists = existsSync(file);
  const present = exists ? parse() : {};
  const lines: string[] = exists
    ? []
    : [
        "# klook desk secrets (testnet). Never print or commit.",
        "# Loaded only by the desk CLI; Next.js does not load this file.",
        "RPC_URL=https://sepolia.base.org",
        "# Optional: a free fomoapi.io key enables `fomo` social signals.",
        "# FOMO_API_KEY=",
        "# Optional: a free Uniswap API key (developers.uniswap.org/dashboard) routes routine trades through the Uniswap API.",
        "# UNISWAP_API_KEY=",
      ];
  const added: string[] = [];
  for (const name of KEY_NAMES) {
    if (present[name]) continue;
    const renamed = RENAMED[name];
    lines.push(`${name}=${(renamed && present[renamed]) || generatePrivateKey()}`);
    added.push(name);
  }
  for (const name of SEED_NAMES) {
    if (present[name]) continue;
    lines.push(`${name}=0x${randomBytes(32).toString("hex")}`);
    added.push(name);
  }
  if (added.length === 0) return added;
  mkdirSync(path.dirname(file), { recursive: true });
  if (exists) appendFileSync(file, `\n# added by klook-desk v2 (post-quantum gates)\n${lines.join("\n")}\n`);
  else writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  cache = null;
  return added;
}
