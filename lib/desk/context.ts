import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
  formatEther,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { baseSepolia } from "viem/chains";
import { rpcFetch } from "../chain";
import { resolveNetwork, type Deployment, type NetworkConfig, type NetworkName, type PqGates } from "../deployments";
import { secret, setting, type KeyName } from "./env";
import { deskCommand, deskPath } from "./home";

export interface Actor {
  label: string;
  account: PrivateKeyAccount;
  address: Address;
  wallet: WalletClient;
}

export interface Desk {
  network: NetworkConfig;
  chain: Chain;
  rpcUrl: string;
  client: PublicClient;
  /** ECDSA: pays gas and deploys; owns the account only until setup hands ownership to the owner PQGate. */
  funder: Actor;
  agent: Actor;
  relayer: Actor;
}

function rpcFor(network: NetworkConfig): string {
  if (process.env.DESK_RPC_URL) return process.env.DESK_RPC_URL;
  if (network.name === "base-sepolia") return setting("RPC_URL") ?? network.rpcUrl;
  return network.rpcUrl;
}

export function createDesk(networkName?: string): Desk {
  const network = resolveNetwork(networkName);
  const rpcUrl = rpcFor(network);
  // Base Sepolia blocks are not full: a 0.0001 gwei tip lands next block and keeps faucet-sized budgets workable.
  const chain = defineChain({
    ...baseSepolia,
    id: network.chainId,
    rpcUrls: { default: { http: [rpcUrl] } },
    fees: { baseFeeMultiplier: 1.2, maxPriorityFeePerGas: 100_000n },
  });
  // sepolia.base.org caps at 25 requests/s per IP; share the dashboard's throttle and retry the rest.
  const transport = http(rpcUrl, { fetchFn: rpcFetch(rpcUrl), retryCount: 5, retryDelay: 500, timeout: 30_000 });
  const client = createPublicClient({ chain, transport }) as PublicClient;
  const actor = (label: string, key: KeyName): Actor => {
    const account = privateKeyToAccount(secret(key));
    return { label, account, address: account.address, wallet: createWalletClient({ account, chain, transport }) };
  };
  return {
    network,
    chain,
    rpcUrl,
    client,
    funder: actor("funder", "FUNDER_PRIVATE_KEY"),
    agent: actor("agent", "AGENT_PRIVATE_KEY"),
    relayer: actor("sentinel relayer", "SENTINEL_GAS_PRIVATE_KEY"),
  };
}

/** Partial progress of `setup`, so a re-run resumes instead of redeploying. */
export type SetupState = Partial<Omit<Deployment, "txs">> & {
  txs: Record<string, Hex>;
  steps: Record<string, boolean>;
  /** Deterministic BasicFactory slot of the funder, fixed before the gates are deployed against its address. */
  mintIndex?: string;
  /** Gates deployed so far (each is its own resumable step). */
  gateAddresses?: Partial<PqGates>;
};

/**
 * Tops `actor` up from the funder so it can pay for `gasUnits` at the current max fee.
 * Throws with the funder address when the funder cannot cover it (fund it from a faucet).
 */
export async function ensureGas(desk: Desk, actor: Actor, gasUnits: bigint): Promise<void> {
  const { maxFeePerGas } = await desk.client.estimateFeesPerGas();
  const need = (gasUnits * maxFeePerGas * 12n) / 10n; // +20% for Base's L1 data fee
  const have = await desk.client.getBalance({ address: actor.address });
  if (have >= need || actor.address === desk.funder.address) return;
  const topUp = need - have;
  const funderBalance = await desk.client.getBalance({ address: desk.funder.address });
  if (funderBalance < topUp + 21_000n * maxFeePerGas) {
    throw new Error(
      `the ${actor.label} needs ${formatEther(topUp)} ETH for gas but the funder holds ${formatEther(funderBalance)}; ` +
        `send Base Sepolia ETH to the funder ${desk.funder.address}`,
    );
  }
  const hash = await desk.funder.wallet.sendTransaction({ to: actor.address, value: topUp, account: desk.funder.account, chain: desk.chain });
  await desk.client.waitForTransactionReceipt({ hash });
}

/** v2 keeps its own progress file: a v1 desk's finished steps must not be skipped by the v2 pipeline. */
function statePath(network: NetworkConfig): string {
  return deskPath(".desk", `state-${network.name}-v2.json`);
}

export function loadState(network: NetworkConfig): SetupState {
  const file = statePath(network);
  if (!existsSync(file)) return { txs: {}, steps: {} };
  return JSON.parse(readFileSync(file, "utf8")) as SetupState;
}

export function saveState(network: NetworkConfig, state: SetupState): void {
  const file = statePath(network);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2) + "\n");
}

const deploymentFile = (network: NetworkName, suffix = "") => deskPath("deployments", `${network}${suffix}.json`);

/** The v2 deployment `setup` wrote for this network, or null before setup (a v1 file does not count). */
export function findDeployment(network: NetworkConfig): Deployment | null {
  const file = deploymentFile(network.name);
  if (!existsSync(file)) return null;
  const deployment = JSON.parse(readFileSync(file, "utf8")) as Deployment | { version?: undefined };
  return deployment.version === 2 ? deployment : null;
}

export function readDeployment(network: NetworkConfig): Deployment {
  const deployment = findDeployment(network);
  if (!deployment) throw new Error(`No post-quantum (v2) desk on ${network.name}. Run \`${deskCommand("setup")}\` first.`);
  return deployment;
}

/** Writes the v2 deployment; a v1 file in its place is kept as `<network>-v1.json` (the site still finds that desk). */
export function writeDeployment(deployment: Deployment): void {
  const file = deploymentFile(deployment.network);
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) {
    const previous: unknown = JSON.parse(readFileSync(file, "utf8"));
    const isV1 = typeof previous === "object" && previous !== null && !("version" in previous);
    if (isV1) writeFileSync(deploymentFile(deployment.network, "-v1"), JSON.stringify(previous, null, 2) + "\n");
  }
  writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
}

/**
 * Moves the current desk's deployment and setup state aside, suffixed with its account, so `setup` builds a new desk.
 * Returns the archived state for the caller to carry over what the new desk can share. Null when there is no desk.
 */
export function archiveDesk(network: NetworkConfig): { account: Address; state: SetupState } | null {
  const deployment = findDeployment(network);
  if (!deployment) return null;
  const suffix = `-${deployment.account.slice(0, 10).toLowerCase()}`;
  writeFileSync(deploymentFile(network.name, suffix), JSON.stringify(deployment, null, 2) + "\n");
  const state = loadState(network);
  const stateFile = statePath(network);
  if (existsSync(stateFile)) renameSync(stateFile, deskPath(".desk", `state-${network.name}-v2${suffix}.json`));
  return { account: deployment.account, state };
}

export function explorerTx(network: NetworkConfig, hash: Hex): string {
  return `${network.explorer}/tx/${hash}`;
}

export function explorerAddress(network: NetworkConfig, address: Address): string {
  return `${network.explorer}/address/${address}`;
}
