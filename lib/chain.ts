import {
  createPublicClient,
  createWalletClient,
  http,
  type Address,
  type Chain,
  type PublicClient,
  type WalletClient,
} from "viem";
import { baseSepolia } from "viem/chains";
import type { NetworkConfig } from "./deployments";

export interface ChainClients {
  chain: Chain;
  publicClient: PublicClient;
  /**
   * Read-only wallet client whose account is a bare JSON-RPC address (no key). It only supplies the `from`
   * of permissioned Bloxchain registry views and never signs.
   */
  readerClient: WalletClient;
}

function isLocal(url: string): boolean {
  const { hostname } = new URL(url);
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

/**
 * Spaces outgoing HTTP requests to stay under a public RPC's per-second request cap
 * (sepolia.base.org answers `-32007 25/second request limit reached`). Module-level on purpose:
 * the cap is per client IP, so concurrent renders share one budget.
 */
function throttledFetch(perSecond: number): typeof fetch {
  const interval = 1000 / perSecond;
  let nextSlot = 0;
  return async (input, init) => {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + interval;
    if (slot > now) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, slot - now);
      await promise;
    }
    return fetch(input, init);
  };
}

const fetchers = new Map<string, typeof fetch>();

/** One fetch per RPC URL, shared by the desk lookup and the desk CLI: direct for local nodes, throttled otherwise. */
export function rpcFetch(url: string): typeof fetch {
  let fetchFn = fetchers.get(url);
  if (!fetchFn) {
    fetchFn = isLocal(url) ? fetch : throttledFetch(20);
    fetchers.set(url, fetchFn);
  }
  return fetchFn;
}

export function chainFor(network: NetworkConfig): Chain {
  return { ...baseSepolia, id: network.chainId, rpcUrls: { default: { http: [network.rpcUrl] } } };
}

export function createClients(network: NetworkConfig, readAs: Address): ChainClients {
  const chain = chainFor(network);
  // No JSON-RPC batching: rate limits count every call inside a batch, so batching only causes bursts.
  const transport = http(network.rpcUrl, { fetchFn: rpcFetch(network.rpcUrl), retryCount: 3, timeout: 20_000 });
  return {
    chain,
    publicClient: createPublicClient({ chain, transport }) as PublicClient,
    readerClient: createWalletClient({ chain, transport, account: readAs }),
  };
}
