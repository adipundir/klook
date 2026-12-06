import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi, Address, Hex } from "viem";
import type { Desk } from "./context";

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
}

/** A checkout's Foundry output (`npm run contracts:build`) first, then the copies shipped in the npm package. */
function artifactFile(contractName: string, sourceFile: string): string {
  const built = path.join(process.cwd(), "contracts", "out", sourceFile, `${contractName}.json`);
  if (existsSync(built)) return built;
  const shipped = fileURLToPath(new URL(`../artifacts/${contractName}.json`, import.meta.url));
  if (existsSync(shipped)) return shipped;
  throw new Error(`Missing artifact ${built}. Run \`npm run contracts:build\`.`);
}

export function artifact(contractName: string, sourceFile = `${contractName}.sol`): Artifact {
  const file = artifactFile(contractName, sourceFile);
  const json: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (
    json &&
    typeof json === "object" &&
    "abi" in json &&
    Array.isArray(json.abi) &&
    "bytecode" in json &&
    json.bytecode &&
    typeof json.bytecode === "object" &&
    "object" in json.bytecode &&
    typeof json.bytecode.object === "string" &&
    json.bytecode.object.startsWith("0x") &&
    json.bytecode.object.length > 2
  ) {
    return { abi: json.abi as Abi, bytecode: json.bytecode.object as Hex };
  }
  throw new Error(`${file} is not a deployable Foundry artifact`);
}

/** Deploys a Foundry artifact from the funder key and waits for the receipt. */
export async function deployArtifact(
  desk: Desk,
  name: string,
  args: readonly unknown[],
): Promise<{ address: Address; hash: Hex }> {
  const { abi, bytecode } = artifact(name);
  const hash = await desk.funder.wallet.deployContract({ abi, bytecode, args, account: desk.funder.account, chain: desk.chain });
  const receipt = await desk.client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success" || !receipt.contractAddress) throw new Error(`deploy ${name} ${hash} failed`);
  return { address: receipt.contractAddress, hash };
}