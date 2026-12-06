import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { generatePrivateKey } from "viem/accounts";
import type { Hex } from "viem";
import { deskCommand, deskPath } from "./home";

/** Secrets for the desk live here, never in Next.js env files (Next does not load this name). */
export const envFile = () => deskPath(".env.desk");

export const KEY_NAMES = [
  "OWNER_PRIVATE_KEY",
  "BROADCASTER_PRIVATE_KEY",
  "RECOVERY_PRIVATE_KEY",
  "AGENT_PRIVATE_KEY",
  "SENTINEL_GAS_PRIVATE_KEY",
] as const;
export type KeyName = (typeof KEY_NAMES)[number];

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

export function secret(name: KeyName | "SENTINEL_MLDSA_SEED"): Hex {
  const value = parse()[name];
  if (!value || !/^0x[0-9a-fA-F]{64}$/.test(value)) throw new Error(`.env.desk: ${name} is missing or malformed`);
  return value as Hex;
}

export function setting(name: string): string | undefined {
  return process.env[name] ?? (existsSync(envFile()) ? parse()[name] : undefined);
}

/** Creates the env file with fresh keys when it does not exist. Returns false when it already existed. */
export function ensureKeys(): boolean {
  const file = envFile();
  if (existsSync(file)) return false;
  const lines = [
    "# klook desk secrets (testnet). Never print or commit.",
    "# Loaded only by the desk CLI; Next.js does not load this file.",
    "RPC_URL=https://sepolia.base.org",
    ...KEY_NAMES.map((name) => `${name}=${generatePrivateKey()}`),
    `SENTINEL_MLDSA_SEED=0x${randomBytes(32).toString("hex")}`,
    "# Optional: a free fomoapi.io key enables `fomo` social signals.",
    "# FOMO_API_KEY=",
    "",
  ];
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n"), { mode: 0o600 });
  cache = null;
  return true;
}
