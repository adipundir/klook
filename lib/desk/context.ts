import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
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
import { resolveNetwork, type Deployment, type NetworkConfig, type NetworkName } from "../deployments";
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
  owner: Actor;
  broadcaster: Actor;
  recovery: Actor;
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
    owner: actor("owner", "OWNER_PRIVATE_KEY"),
    broadcaster: actor("setup broadcaster", "BROADCASTER_PRIVATE_KEY"),
    recovery: actor("recovery", "RECOVERY_PRIVATE_KEY"),
    agent: actor("agent", "AGENT_PRIVATE_KEY"),
    relayer: actor("sentinel relayer", "SENTINEL_GAS_PRIVATE_KEY"),
  };
}

/** Partial progress of `setup`, so a re-run resumes instead of redeploying. */
export type SetupState = Partial<Omit<Deployment, "txs">> & {
  txs: Record<string, Hex>;
  steps: Record<string, boolean>;
};

/**
 * Tops `actor` up from the owner so it can pay for `gasUnits` at the current max fee.
 * Throws with the owner address when the owner cannot cover it (fund it from a faucet).
 */
export async function ensureGas(desk: Desk, actor: Actor, gasUnits: bigint): Promise<void> {
  const { maxFeePerGas } = await desk.client.estimateFeesPerGas();
  const need = (gasUnits * maxFeePerGas * 12n) / 10n; // +20% for Base's L1 data fee
  const have = await desk.client.getBalance({ address: actor.address });
  if (have >= need || actor.address === desk.owner.address) return;
  const topUp = need - have;
  const ownerBalance = await desk.client.getBalance({ address: desk.owner.address });
  if (ownerBalance < topUp + 21_000n * maxFeePerGas) {
    throw new Error(
      `the ${actor.label} needs ${formatEther(topUp)} ETH for gas but the owner holds ${formatEther(ownerBalance)}; ` +
        `send Base Sepolia ETH to the owner ${desk.owner.address}`,
    );
  }
  const hash = await desk.owner.wallet.sendTransaction({ to: actor.address, value: topUp, account: desk.owner.account, chain: desk.chain });
  await desk.client.waitForTransactionReceipt({ hash });
}

function statePath(network: NetworkConfig): string {
  return deskPath(".desk", `state-${network.name}.json`);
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

const deploymentFile = (network: NetworkName) => deskPath("deployments", `${network}.json`);

/** The deployment `setup` wrote for this network, or null before setup. */
export function findDeployment(network: NetworkConfig): Deployment | null {
  const file = deploymentFile(network.name);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Deployment) : null;
}

export function readDeployment(network: NetworkConfig): Deployment {
  const deployment = findDeployment(network);
  if (!deployment) throw new Error(`No deployment for ${network.name}. Run \`${deskCommand("setup")}\` first.`);
  return deployment;
}

export function writeDeployment(deployment: Deployment): void {
  const file = deploymentFile(deployment.network);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(deployment, null, 2) + "\n");
}

export function explorerTx(network: NetworkConfig, hash: Hex): string {
  return `${network.explorer}/tx/${hash}`;
}

export function explorerAddress(network: NetworkConfig, address: Address): string {
  return `${network.explorer}/address/${address}`;
}
