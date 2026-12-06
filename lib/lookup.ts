import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  BasicFactory,
  GuardController,
  SecureOwnable,
  getOfficialBasicMint,
  resolveOfficialNetwork,
  txStatusName,
} from "@bloxchain/sdk";
import official from "@bloxchain/contracts/official-deployed-addresses.json" with { type: "json" };
import {
  decodeAbiParameters,
  erc20Abi,
  getAddress,
  isAddress,
  parseAbiParameters,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { pqGateAbi, tradeGuardAbi } from "./abis";
import { createClients } from "./chain";
import { resolveNetwork, type Deployment, type NetworkConfig } from "./deployments";
import { ERC20_TRANSFER_SELECTOR, selectorOf } from "./desk/functions";

/** How many deterministic mint indexes per wallet are probed (setup mints at the wallet's next free index). */
const DISCOVERY_INDEXES = 16n;
const SWAP_PARAMS = parseAbiParameters("address, address, uint24, uint256, uint256, bytes32");
const ROUTED_PARAMS = parseAbiParameters("address, address, uint256, uint256, bytes32, bytes, bytes[], uint256");
const TRANSFER_PARAMS = parseAbiParameters("address, uint256");

export interface TokenHolding {
  address: Address;
  symbol: string;
  decimals: number;
  balance: bigint;
  /** TradeGuard's oracle price (8 decimals); null when the oracle is stale or unreadable. */
  priceUsd8: bigint | null;
  /** True for the asset TradeGuard prices at a fixed $1. */
  stable: boolean;
}

interface RecordBase {
  txId: bigint;
  /** Bloxchain record status: PENDING, COMPLETED, FAILED, CANCELLED, … */
  status: string;
  requester: Address;
  /** Unix seconds the request was created (release time minus the account's time lock). */
  requestedAt: bigint;
  /** Unix seconds a held request becomes approvable on the delayed path. */
  releaseTime: bigint;
}

export interface TradeRecord extends RecordBase {
  /** `routine`: agent signed alone within the routine cap. `large`: time-locked, owner-reviewed. */
  kind: "routine" | "large";
  /** True when the trade ran along a Universal Router route (the Uniswap API's), not SwapRouter02. */
  routed: boolean;
  side: "buy" | "sell";
  tokenIn: { symbol: string; amount: bigint; decimals: number };
  /** Minimum the agent asked for; TradeGuard raises it to its Chainlink floor at execution. */
  tokenOut: { symbol: string; minAmount: bigint; decimals: number };
  intentHash: Hex;
}

/** A token transfer out of the account: requested by the owner, held for the time lock, vetoable by the recovery. */
export interface WithdrawalRecord extends RecordBase {
  kind: "withdrawal";
  token: { symbol: string; amount: bigint; decimals: number };
  to: Address;
}

export type DeskRecord = TradeRecord | WithdrawalRecord;

/** A protected role holder and whether it is a PQGate (acts only with an ML-DSA-44 signature verified on-chain). */
export interface RoleHolder {
  address: Address;
  pqGate: boolean;
  /** ML-DSA-44 signatures the gate has accepted; null for an EOA or another contract. */
  pqSubmissions: bigint | null;
}

export interface DeskView {
  account: Address;
  owner: RoleHolder;
  recovery: RoleHolder;
  /** Null when the account is a Bloxchain account but not a klook desk (no TradeGuard whitelisted). */
  tradeGuard: Address | null;
  broadcasters: RoleHolder[];
  timeLockSec: bigint;
  limits: {
    routineCapUsd8: bigint;
    largeCapUsd8: bigint;
    dailyCapUsd8: bigint;
    remainingTodayUsd8: bigint;
    maxSlippageBps: number;
  } | null;
  holdings: TokenHolding[];
  /** Newest first. Every swap the agent requested (held, cancelled and failed ones too) and every withdrawal request. */
  activity: DeskRecord[];
  /** Per-section read errors; the rest of the view is still valid. */
  errors: string[];
}

export type LookupResult =
  | { ok: true; network: NetworkConfig; input: Address; inputKind: "account" | "wallet"; desks: DeskView[] }
  | { ok: false; network: NetworkConfig; error: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? (error.message.split("\n")[0] ?? error.message) : String(error);
}

/** Desks this server already knows (deployments/*.json), keyed by every actor address that should find them. */
async function knownDesks(network: NetworkConfig): Promise<Map<string, Address>> {
  const byActor = new Map<string, Address>();
  const dir = path.join(process.cwd(), "deployments");
  let files: string[] = [];
  try {
    files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  } catch {
    return byActor;
  }
  for (const file of files) {
    try {
      // v1 and v2 files name their actors differently; every actor address finds the desk.
      const dep = JSON.parse(await readFile(path.join(dir, file), "utf8")) as Pick<Deployment, "chainId" | "network" | "account"> & {
        actors: Record<string, Address>;
      };
      if (dep.chainId !== network.chainId || dep.network !== network.name) continue;
      for (const actor of [...Object.values(dep.actors), dep.account]) byActor.set(actor.toLowerCase(), dep.account);
    } catch {
      // A malformed file is skipped; it only feeds discovery.
    }
  }
  return byActor;
}

/** Accounts a wallet owns: deterministic mints (index 0..15, salt 0) plus desks this server deployed. */
async function accountsOfWallet(network: NetworkConfig, wallet: Address): Promise<Address[]> {
  const { publicClient } = createClients(network, wallet);
  const mint = getOfficialBasicMint(
    resolveOfficialNetwork(official as Parameters<typeof resolveOfficialNetwork>[0], network.chainId),
  );
  const candidates = Array.from({ length: Number(DISCOVERY_INDEXES) }, (_, i) =>
    BasicFactory.computeCloneAddress(mint.factory, mint.implementation, {
      deployer: wallet,
      initialOwner: wallet,
      index: BigInt(i),
    }),
  );
  const codes = await Promise.all(candidates.map((address) => publicClient.getCode({ address })));
  const found = candidates.filter((_, i) => (codes[i] ?? "0x") !== "0x");
  const known = (await knownDesks(network)).get(wallet.toLowerCase());
  if (known && !found.some((a) => a.toLowerCase() === known.toLowerCase())) found.push(known);
  return found;
}

/** Whether `address` is a PQGate, and how many ML-DSA-44 signatures it has accepted. */
async function roleHolder(publicClient: PublicClient, address: Address): Promise<RoleHolder> {
  try {
    await publicClient.readContract({ address, abi: pqGateAbi, functionName: "publicKeyHash" });
    const nonce = await publicClient.readContract({ address, abi: pqGateAbi, functionName: "nonce" });
    return { address, pqGate: true, pqSubmissions: nonce };
  } catch {
    return { address, pqGate: false, pqSubmissions: null };
  }
}

async function readDesk(network: NetworkConfig, account: Address): Promise<DeskView> {
  const errors: string[] = [];
  const bare = createClients(network, account);
  const ownerAddress = await new SecureOwnable(bare.publicClient, undefined, account, bare.chain).owner();
  // Registry views are permissioned: read as the owner.
  const { publicClient, readerClient, chain } = createClients(network, ownerAddress);
  const gc = new GuardController(publicClient, readerClient, account, chain, ownerAddress);

  const [broadcasterAddresses, recoveryAddress, timeLockSec, history] = await Promise.all([
    gc.getBroadcasters(),
    gc.getRecovery(),
    gc.getTimeLockPeriodSec(),
    gc.getTransactionHistory(1n, 2n ** 64n, ownerAddress).catch((error: unknown) => {
      errors.push(`history: ${errorMessage(error)}`);
      return [];
    }),
  ]);

  let tradeGuard: Address | null = null;
  try {
    tradeGuard = (await gc.getFunctionWhitelistTargets(selectorOf("swap"), ownerAddress))[0] ?? null;
  } catch {
    tradeGuard = null; // swap selector not registered: a Bloxchain account, not a klook desk
  }

  const [owner, recovery, ...broadcasters] = await Promise.all(
    [ownerAddress, recoveryAddress, ...broadcasterAddresses].map((address) => roleHolder(publicClient, address)),
  );

  let limits: DeskView["limits"] = null;
  const holdings: TokenHolding[] = [];
  if (tradeGuard) {
    const guard = tradeGuard;
    try {
      const [l, remaining, assets] = await Promise.all([
        publicClient.readContract({ address: guard, abi: tradeGuardAbi, functionName: "limits" }),
        publicClient.readContract({ address: guard, abi: tradeGuardAbi, functionName: "remainingDailyUsd" }),
        publicClient.readContract({ address: guard, abi: tradeGuardAbi, functionName: "allowedAssets" }),
      ]);
      limits = {
        routineCapUsd8: l[0],
        largeCapUsd8: l[1],
        dailyCapUsd8: l[2],
        remainingTodayUsd8: remaining,
        maxSlippageBps: l[3],
      };
      for (const token of assets) {
        const [symbol, decimals, balance, asset] = await Promise.all([
          publicClient.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
          publicClient.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
          publicClient.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [account] }),
          publicClient.readContract({ address: guard, abi: tradeGuardAbi, functionName: "assets", args: [token] }),
        ]);
        const price = await publicClient
          .readContract({ address: guard, abi: tradeGuardAbi, functionName: "priceUsd", args: [token] })
          .then(([price8]) => price8)
          .catch(() => null);
        holdings.push({ address: token, symbol, decimals, balance, priceUsd8: price, stable: asset[1] === "0x0000000000000000000000000000000000000000" });
      }
    } catch (error) {
      errors.push(`policy: ${errorMessage(error)}`);
    }
  }

  const byToken = new Map(holdings.map((h) => [h.address.toLowerCase(), h]));
  const swap = selectorOf("swap");
  const swapRouted = selectorOf("swapRouted");
  const swapLarge = selectorOf("swapLarge");
  const activity: DeskRecord[] = [];
  for (const record of history) {
    const selector = record.params.executionSelector.toLowerCase();
    const base: RecordBase = {
      txId: record.txId,
      status: txStatusName(Number(record.status)),
      requester: record.params.requester,
      requestedAt: record.releaseTime - timeLockSec,
      releaseTime: record.releaseTime,
    };
    if (selector === swap || selector === swapRouted || selector === swapLarge) {
      // swap/swapLarge: (tokenIn, tokenOut, fee, amountIn, minOut, intent); swapRouted: (tokenIn, tokenOut, amountIn, minOut, intent, route…).
      const params = record.params.executionParams;
      let fields: readonly [Address, Address, bigint, bigint, Hex];
      if (selector === swapRouted) {
        const d = decodeAbiParameters(ROUTED_PARAMS, params);
        fields = [d[0], d[1], d[2], d[3], d[4]];
      } else {
        const d = decodeAbiParameters(SWAP_PARAMS, params);
        fields = [d[0], d[1], d[3], d[4], d[5]];
      }
      const [tokenIn, tokenOut, amountIn, minOut, intentHash] = fields;
      const tin = byToken.get(tokenIn.toLowerCase());
      const tout = byToken.get(tokenOut.toLowerCase());
      activity.push({
        ...base,
        kind: selector === swapLarge ? "large" : "routine",
        routed: selector === swapRouted,
        side: tin?.stable ? "buy" : "sell",
        tokenIn: { symbol: tin?.symbol ?? tokenIn, amount: amountIn, decimals: tin?.decimals ?? 18 },
        tokenOut: { symbol: tout?.symbol ?? tokenOut, minAmount: minOut, decimals: tout?.decimals ?? 18 },
        intentHash,
      });
    } else if (selector === ERC20_TRANSFER_SELECTOR) {
      const [to, amount] = decodeAbiParameters(TRANSFER_PARAMS, record.params.executionParams);
      const token = byToken.get(record.params.target.toLowerCase());
      activity.push({
        ...base,
        kind: "withdrawal",
        token: { symbol: token?.symbol ?? record.params.target, amount, decimals: token?.decimals ?? 18 },
        to,
      });
    }
  }
  activity.sort((a, b) => (a.txId > b.txId ? -1 : 1));

  return { account, owner, recovery, tradeGuard, broadcasters, timeLockSec, limits, holdings, activity, errors };
}

/**
 * Resolves a desk account address or the wallet that owns (or trades for) one, and reads each desk's
 * guardrails, holdings and full trade history from Bloxchain's on-chain records. No log scans.
 */
export async function lookupDesks(rawAddress: string): Promise<LookupResult> {
  const network = resolveNetwork();
  if (!isAddress(rawAddress, { strict: false })) {
    return { ok: false, network, error: "That is not an Ethereum address." };
  }
  const input = getAddress(rawAddress);
  try {
    const { publicClient } = createClients(network, input);
    const code = await publicClient.getCode({ address: input });
    const isContract = (code ?? "0x") !== "0x";
    let accounts: Address[] = [];
    let inputKind: "account" | "wallet" = "wallet";
    if (isContract) {
      inputKind = "account";
      accounts = [input];
    } else {
      accounts = await accountsOfWallet(network, input);
    }
    const desks: DeskView[] = [];
    for (const account of accounts) {
      try {
        desks.push(await readDesk(network, account));
      } catch (error) {
        if (inputKind === "account") {
          return { ok: false, network, error: `${input} is a contract but not a Bloxchain account (${errorMessage(error)}).` };
        }
      }
    }
    return { ok: true, network, input, inputKind, desks };
  } catch (error) {
    return { ok: false, network, error: errorMessage(error) };
  }
}
