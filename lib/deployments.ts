import type { Address, Hex } from "viem";

export type NetworkName = "base-sepolia" | "base-sepolia-fork";

export interface NetworkConfig {
  name: NetworkName;
  chainId: number;
  rpcUrl: string;
  explorer: string;
  uniswap: {
    factory: Address;
    swapRouter02: Address;
    quoterV2: Address;
    positionManager: Address;
    /** Universal Router the Uniswap API targets on this chain; TradeGuard's routed path pays into it. */
    universalRouter: Address;
  };
  chainlinkEthUsd: Address;
}

const baseSepoliaUniswap = {
  factory: "0x4752ba5DBc23f44D87826276BF6Fd6b1C372aD24",
  swapRouter02: "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4",
  quoterV2: "0xC5290058841028F1614F3A6F0F5816cAd0df5E27",
  positionManager: "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2",
  universalRouter: "0x8702463e73f74d0b6765aBceb314Ef07aCb92650",
} as const satisfies NetworkConfig["uniswap"];

export const NETWORKS: Record<NetworkName, NetworkConfig> = {
  "base-sepolia": {
    name: "base-sepolia",
    chainId: 84532,
    rpcUrl: "https://sepolia.base.org",
    explorer: "https://sepolia.basescan.org",
    uniswap: baseSepoliaUniswap,
    chainlinkEthUsd: "0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1",
  },
  // Local anvil fork of Base Sepolia (`anvil --fork-url https://sepolia.base.org`), same chain id.
  "base-sepolia-fork": {
    name: "base-sepolia-fork",
    chainId: 84532,
    rpcUrl: "http://127.0.0.1:8545",
    explorer: "https://sepolia.basescan.org",
    uniswap: baseSepoliaUniswap,
    chainlinkEthUsd: "0x4aDC67696bA383F43DD60A9e78F2C97Fbbfc7cb1",
  },
};

export interface TokenInfo {
  symbol: string;
  address: Address;
  decimals: number;
  /** Chainlink USD feed; null means TradeGuard prices it at exactly $1. */
  feed: Address | null;
}

/**
 * Every protected Bloxchain role on a v2 desk is held by a PQGate: a contract that acts on the account only
 * with an ML-DSA-44 (FIPS 204) signature verified on-chain, each with its own key.
 */
export interface PqGates {
  /** Broadcaster: submits the agent's trades with the sentinel's co-signature. */
  sentinel: Address;
  /** Owner, and a second broadcaster: cancels or approves held trades and requests withdrawals with the owner key. */
  owner: Address;
  /** Recovery: vetoes held actions and can take over ownership after the time lock, with a cold key. */
  recovery: Address;
}

export type GateRole = keyof PqGates;

/** Written by the desk's `setup`; read by every desk command and by the site's wallet lookup. */
export interface Deployment {
  /** 2: post-quantum native (owner, recovery and broadcasters are PQGates). */
  version: 2;
  network: NetworkName;
  chainId: number;
  deployedAt: string;
  /** Bloxchain BasicAccount minted by the official BasicFactory. */
  account: Address;
  tradeGuard: Address;
  gates: PqGates;
  /** ML-DSA-44 verifier, its key factory, and keccak256 of each gate's public key. */
  mldsa: { verifier: Address; keyFactory: Address; keys: Record<GateRole, Hex> };
  tokens: { usd: TokenInfo; eth: TokenInfo };
  pool: { address: Address; fee: number };
  actors: {
    /** ECDSA: pays gas and owned the account during setup only; holds no role afterwards. */
    funder: Address;
    /** ECDSA: the agent's meta-transaction signer (Bloxchain verifies signers with ecrecover). */
    agent: Address;
    /** ECDSA: pays gas for gate submissions; holds no role. */
    sentinelRelayer: Address;
  };
  /** Custom role created for the agent (keccak256 of the role name). */
  traderRole: { name: string; hash: Hex };
  /** Labelled transaction hashes from setup, for the README and the site. */
  txs: Record<string, Hex>;
}

export function resolveNetwork(name = process.env.DESK_NETWORK): NetworkConfig {
  const key = (name ?? "base-sepolia") as NetworkName;
  const network = NETWORKS[key];
  if (!network) throw new Error(`Unknown network "${name}". Use one of: ${Object.keys(NETWORKS).join(", ")}`);
  // DESK_RPC_URL points both the dashboard and the CLI at a faster RPC (public Base Sepolia caps logs at 200 blocks).
  return process.env.DESK_RPC_URL ? { ...network, rpcUrl: process.env.DESK_RPC_URL } : network;
}
