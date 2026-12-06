import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL,
  GuardController,
  TxAction,
  TxStatus,
  type MetaTransaction,
} from "@bloxchain/sdk";
import { ALL_ERROR_ABI } from "@bloxchain/sdk/abi";
import {
  BaseError,
  concatHex,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  encodePacked,
  erc20Abi,
  formatUnits,
  getAddress,
  hexToBigInt,
  hexToBytes,
  keccak256,
  parseAbiParameters,
  parseEventLogs,
  slice,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { mockErc20Abi, pqGateAbi, tradeGuardAbi, universalRouterAbi } from "../abis";
import type { Deployment, GateRole, TokenInfo } from "../deployments";
import {
  accountCall,
  directCall,
  guardReader,
  signExistingMetaTx,
  signNewMetaTx,
  txIdsFromReceipt,
  viaGate,
  type Outcome,
} from "./bloxchain";
import { ensureGas, explorerTx, type Actor, type Desk } from "./context";
import { ERC20_TRANSFER_OPERATION, ERC20_TRANSFER_SELECTOR, operationOf, selectorOf } from "./functions";
import { deskPath } from "./home";
import { gateKey, keyFromSeed, signForGate, type MldsaKey } from "./pq";
import { snapshotHash, type SignalSnapshot } from "./signals";
import { POOL_FEE, ethUsd8FromSqrtPrice, oracleEthUsd, poolState, quoteExactIn } from "./uniswap";
import { UniswapApiError, uniswapRoute } from "./uniswap-api";

const SWAP_PARAMS = parseAbiParameters("address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash");
const ROUTED_PARAMS = parseAbiParameters(
  "address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash, bytes commands, bytes[] inputs, uint256 deadline",
);
const TRANSFER_PARAMS = parseAbiParameters("address to, uint256 amount");
const SWAP_GAS = 700_000n;
const ROUTED_GAS = 1_000_000n;
const MAX_POOL_DEVIATION_BPS = 100n;
const SENTINEL_MAX_TRADES_PER_HOUR = 6;
/** Minimum output the agent asks of a route, below its quote; TradeGuard still raises it to the oracle floor. */
const ROUTE_SLIPPAGE_BPS = 50n;

/** Universal Router conventions: "spend the router's whole balance", and its alias for itself as a recipient. */
const CONTRACT_BALANCE = 1n << 255n;
const ROUTER_SELF = "0x0000000000000000000000000000000000000002";
/** Universal Router commands a desk route may contain: swaps, sweeps to the account, balance checks. */
const ROUTE_COMMANDS: Record<number, string> = {
  0x00: "V3_SWAP_EXACT_IN",
  0x04: "SWEEP",
  0x08: "V2_SWAP_EXACT_IN",
  0x0e: "BALANCE_CHECK_ERC20",
  0x10: "V4_SWAP",
};
/** Universal Router 2.1 V3_SWAP_EXACT_IN input. */
const V3_EXACT_IN = parseAbiParameters(
  "address recipient, uint256 amountIn, uint256 amountOutMin, bytes path, bool payerIsUser, uint256[] minHopPriceX36",
);

/** Every revert the desk can hit, for readable reasons. */
const ERRORS_ABI = [...ALL_ERROR_ABI, ...tradeGuardAbi, ...pqGateAbi, ...universalRouterAbi].filter((item) => item.type === "error") as Abi;

export type Side = "buy" | "sell";

export interface TradeIntent {
  side: Side;
  usd: number;
  thesis: string;
  /** URLs of off-chain evidence (news, markets) the agent relied on; hashed on-chain with the trade. */
  sources: string[];
  signals: SignalSnapshot | null;
}

export interface SwapArgs {
  tokenIn: TokenInfo;
  tokenOut: TokenInfo;
  amountIn: bigint;
  minAmountOut: bigint;
  intentHash: Hex;
}

// ============ Intents ============

const deskDir = (...parts: string[]) => deskPath(".desk", ...parts);

/** Persists the intent (thesis + signal snapshot) whose hash goes on-chain with the trade. */
export function recordIntent(intent: TradeIntent): Hex {
  const body = {
    side: intent.side,
    usd: intent.usd,
    thesis: intent.thesis,
    sources: intent.sources,
    signalsHash: intent.signals ? snapshotHash(intent.signals) : null,
    signals: intent.signals,
    createdAt: new Date().toISOString(),
  };
  const hash = keccak256(stringToHex(JSON.stringify(body)));
  mkdirSync(deskDir("intents"), { recursive: true });
  writeFileSync(deskDir("intents", `${hash}.json`), JSON.stringify(body, null, 2) + "\n");
  return hash;
}

/** Converts a USD-sized intent to swap amounts at the oracle price, with a quote-based minimum output. */
export async function buildSwap(desk: Desk, dep: Deployment, side: Side, usd: number, intentHash: Hex, slackBps = 50n) {
  const [tokenIn, tokenOut] = side === "buy" ? [dep.tokens.usd, dep.tokens.eth] : [dep.tokens.eth, dep.tokens.usd];
  const usd8 = BigInt(Math.round(usd * 1e8));
  const { price8 } = await oracleEthUsd(desk);
  const amountIn = side === "buy" ? (usd8 * 10n ** BigInt(tokenIn.decimals)) / 10n ** 8n : (usd8 * 10n ** BigInt(tokenIn.decimals)) / price8;
  const quoted = await quoteExactIn(desk, tokenIn.address, tokenOut.address, amountIn);
  return { tokenIn, tokenOut, amountIn, minAmountOut: (quoted * (10_000n - slackBps)) / 10_000n, intentHash } satisfies SwapArgs;
}

const encodeSwap = (s: SwapArgs): Hex =>
  encodeAbiParameters(SWAP_PARAMS, [s.tokenIn.address, s.tokenOut.address, POOL_FEE, s.amountIn, s.minAmountOut, s.intentHash]);

// ============ Routes (Uniswap API) ============

export type RouteSource = "api" | "local";

/** A Universal Router route for a routine trade: the Uniswap API's, or one hop through the desk's own pool. */
export interface Route {
  source: RouteSource;
  commands: Hex;
  inputs: readonly Hex[];
  deadline: bigint;
  /** Output the route was quoted at: the API's quote, or QuoterV2's for a local route. */
  quotedOut: bigint;
  label: string;
  requestId?: string;
}

/** Whether the desk's TradeGuard has the routed path (desks set up before it only swap through SwapRouter02). */
export async function routedSupported(desk: Desk, dep: Deployment): Promise<boolean> {
  try {
    await desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "universalRouter" });
    return true;
  } catch {
    return false;
  }
}

/** One V3 hop through the desk's pool, paid from the router's balance to `recipient`: the API route's local stand-in. */
export function localRoute(dep: Deployment, swap: SwapArgs, deadline: bigint, quotedOut: bigint, recipient: Address = dep.account): Route {
  const path = encodePacked(["address", "uint24", "address"], [swap.tokenIn.address, POOL_FEE, swap.tokenOut.address]);
  return {
    source: "local",
    commands: "0x00",
    inputs: [encodeAbiParameters(V3_EXACT_IN, [recipient, CONTRACT_BALANCE, 0n, path, false, []])],
    deadline,
    quotedOut,
    label: `v3 ${POOL_FEE / 10_000}% (built locally)`,
  };
}

/** The route for a routine trade: the Uniswap API's best route (needs UNISWAP_API_KEY), or one hop through the desk's pool. */
export async function buildRoute(desk: Desk, dep: Deployment, swap: SwapArgs, source: RouteSource): Promise<Route> {
  if (source === "local") {
    const [block, quotedOut] = await Promise.all([
      desk.client.getBlock(),
      quoteExactIn(desk, swap.tokenIn.address, swap.tokenOut.address, swap.amountIn),
    ]);
    return localRoute(dep, swap, block.timestamp + 600n, quotedOut);
  }
  const [api, router] = await Promise.all([
    uniswapRoute({
      chainId: desk.chain.id,
      tokenIn: swap.tokenIn.address,
      tokenOut: swap.tokenOut.address,
      amountIn: swap.amountIn,
      swapper: dep.account,
      slippageBps: Number(ROUTE_SLIPPAGE_BPS),
    }),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "universalRouter" }),
  ]);
  if (api.to.toLowerCase() !== router.toLowerCase()) throw new UniswapApiError(`Uniswap API routed through ${api.to}; TradeGuard pays only ${router}`);
  return { source: "api", ...api };
}

const encodeRouted = (s: SwapArgs, r: Route): Hex =>
  encodeAbiParameters(ROUTED_PARAMS, [s.tokenIn.address, s.tokenOut.address, s.amountIn, s.minAmountOut, s.intentHash, r.commands, r.inputs, r.deadline]);

// ============ Agent ============

/** The agent's whole authority: sign a one-signature request for TradeGuard.swap, or swapRouted along `route`. */
export function agentSignSwap(desk: Desk, dep: Deployment, swap: SwapArgs, route?: Route): Promise<MetaTransaction> {
  const fn = route ? "swapRouted" : "swap";
  return signNewMetaTx(desk, {
    account: dep.account,
    signer: desk.agent,
    handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: dep.tradeGuard,
    operationType: operationOf(fn),
    executionSelector: selectorOf(fn),
    executionParams: route ? encodeRouted(swap, route) : encodeSwap(swap),
    gasLimit: route ? ROUTED_GAS : SWAP_GAS,
  });
}

// ============ Sentinel ============

export class SentinelRefusal extends Error {}

function sentinelLog(): number[] {
  const file = deskDir("sentinel-log.json");
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as number[]) : [];
}

function sentinelRecord(): void {
  const hourAgo = Date.now() - 3_600_000;
  const log = sentinelLog().filter((t) => t > hourAgo);
  mkdirSync(deskDir(), { recursive: true });
  writeFileSync(deskDir("sentinel-log.json"), JSON.stringify([...log, Date.now()]));
}

/**
 * Structural checks on a route before the sentinel co-signs: only swaps, sweeps and balance checks, nothing that may
 * fail silently, no pulls from a payer, and every payout to the account (or to the router, for a next hop). TradeGuard
 * still checks the outcome on-chain; this refuses an obviously wrong route before it costs gas.
 */
function checkRoute(dep: Deployment, commands: Hex, inputs: readonly Hex[], deadline: bigint, now: bigint): string {
  if (deadline <= now) throw new SentinelRefusal(`route deadline ${deadline} has passed`);
  if (deadline > now + 3_600n) throw new SentinelRefusal("route deadline is more than an hour out");
  const steps = hexToBytes(commands);
  if (steps.length === 0 || steps.length !== inputs.length) throw new SentinelRefusal("route is empty, or its commands and inputs differ in length");
  const account = dep.account.toLowerCase();
  const names = Array.from(steps, (command, i) => {
    if (command & 0x80) throw new SentinelRefusal(`route step ${i} is allowed to fail`);
    const name = ROUTE_COMMANDS[command];
    if (!name) throw new SentinelRefusal(`route step ${i} is command 0x${command.toString(16)}, not a swap, sweep or balance check`);
    const input = inputs[i] as Hex;
    if (command === 0x00 || command === 0x08) {
      // V3/V2 exact-in: (recipient, amountIn, amountOutMin, path, payerIsUser, ...).
      const recipient = getAddress(slice(input, 12, 32)).toLowerCase();
      if (hexToBigInt(slice(input, 128, 160)) !== 0n) throw new SentinelRefusal(`route step ${i} pulls from the payer instead of the router`);
      if (recipient !== account && recipient !== ROUTER_SELF) throw new SentinelRefusal(`route step ${i} pays ${recipient}, not the account`);
    } else if (command === 0x04) {
      const [token, recipient] = decodeAbiParameters(parseAbiParameters("address, address, uint256"), input);
      if (recipient.toLowerCase() !== account) throw new SentinelRefusal(`route step ${i} sweeps ${token} to ${recipient}, not the account`);
    }
    return name;
  });
  return names.join(" → ");
}

/**
 * Deterministic risk check the sentinel runs before it will co-sign with its ML-DSA key.
 * It re-derives everything from the signed bytes and the chain; it trusts nothing the agent says.
 */
export async function sentinelReview(desk: Desk, dep: Deployment, signed: MetaTransaction): Promise<string[]> {
  const notes: string[] = [];
  const params = signed.txRecord.params;
  if (params.target.toLowerCase() !== dep.tradeGuard.toLowerCase()) throw new SentinelRefusal(`target ${params.target} is not TradeGuard`);
  if (params.requester.toLowerCase() !== dep.actors.agent.toLowerCase()) throw new SentinelRefusal(`requester ${params.requester} is not the agent`);
  const selector = params.executionSelector.toLowerCase();
  let trade: { tokenIn: Address; tokenOut: Address; amountIn: bigint; minAmountOut: bigint };
  if (selector === selectorOf("swap")) {
    const [tokenIn, tokenOut, fee, amountIn, minAmountOut] = decodeAbiParameters(SWAP_PARAMS, params.executionParams);
    if (fee !== POOL_FEE) throw new SentinelRefusal(`fee tier ${fee}`);
    trade = { tokenIn, tokenOut, amountIn, minAmountOut };
  } else if (selector === selectorOf("swapRouted")) {
    const [tokenIn, tokenOut, amountIn, minAmountOut, , commands, inputs, deadline] = decodeAbiParameters(ROUTED_PARAMS, params.executionParams);
    const { timestamp } = await desk.client.getBlock();
    notes.push(`route ${checkRoute(dep, commands, inputs, deadline, timestamp)}`);
    trade = { tokenIn, tokenOut, amountIn, minAmountOut };
  } else {
    throw new SentinelRefusal(`selector ${params.executionSelector} is not swap or swapRouted`);
  }
  const { tokenIn, tokenOut, amountIn, minAmountOut } = trade;
  const known = [dep.tokens.usd.address, dep.tokens.eth.address].map((a) => a.toLowerCase());
  if (!known.includes(tokenIn.toLowerCase()) || !known.includes(tokenOut.toLowerCase())) throw new SentinelRefusal("unknown token");

  const [quote, limits, remaining] = await Promise.all([
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "quote", args: [tokenIn, tokenOut, amountIn] }),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "limits" }),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "remainingDailyUsd" }),
  ]);
  const [notional, , floorOut] = quote;
  if (notional > limits[0]) throw new SentinelRefusal(`notional $${formatUnits(notional, 8)} over routine cap $${formatUnits(limits[0], 8)}`);
  if (notional > remaining) throw new SentinelRefusal(`notional $${formatUnits(notional, 8)} over remaining daily $${formatUnits(remaining, 8)}`);
  if (minAmountOut < floorOut) notes.push("agent minOut below oracle floor; TradeGuard will raise it to the floor");

  const { price8 } = await oracleEthUsd(desk);
  const poolUsd8 = ethUsd8FromSqrtPrice(dep.tokens.eth, dep.tokens.usd, (await poolState(desk, dep.pool.address)).sqrtPriceX96);
  const deviation = poolUsd8 > price8 ? poolUsd8 - price8 : price8 - poolUsd8;
  if (deviation * 10_000n > price8 * MAX_POOL_DEVIATION_BPS) {
    throw new SentinelRefusal(`pool $${formatUnits(poolUsd8, 8)} is >1% off oracle $${formatUnits(price8, 8)}; run sync-price`);
  }
  const recent = sentinelLog().filter((t) => t > Date.now() - 3_600_000);
  if (recent.length >= SENTINEL_MAX_TRADES_PER_HOUR) throw new SentinelRefusal(`rate limit: ${recent.length} trades in the last hour`);

  // Dry-run the exact call the account will make.
  try {
    await desk.client.call({ account: dep.account, to: dep.tradeGuard, data: concatHex([params.executionSelector, params.executionParams]) });
  } catch (error) {
    throw new SentinelRefusal(`simulation reverts: ${revertReason(error)}`);
  }
  notes.push(`notional $${formatUnits(notional, 8)}, pool ${formatUnits(poolUsd8, 8)} vs oracle ${formatUnits(price8, 8)}`);
  return notes;
}

// ============ Submission ============

export interface Executed {
  hash: Hex;
  status: "success" | "reverted";
  url: string;
  receipt: TransactionReceipt;
  outcomes: Outcome[];
  trade: { amountIn: bigint; amountOut: bigint; notionalUsd: bigint; large: boolean } | null;
}

function tradeFromReceipt(dep: Deployment, receipt: TransactionReceipt): Executed["trade"] {
  const [event] = parseEventLogs({ abi: tradeGuardAbi, logs: receipt.logs, eventName: "TradeExecuted" }).filter(
    (log) => log.address.toLowerCase() === dep.tradeGuard.toLowerCase(),
  );
  return event ? { amountIn: event.args.amountIn, amountOut: event.args.amountOut, notionalUsd: event.args.notionalUsd, large: event.args.large } : null;
}

/**
 * Submits `call` through one of the desk's PQGates, signed with that gate's ML-DSA-44 key (or `key`, for the forged-key
 * demos). The recovery key verifies on the slow path, so it gets a bigger gas budget.
 */
async function viaDeskGate(
  desk: Desk,
  dep: Deployment,
  role: GateRole,
  call: Hex,
  opts: { force?: boolean; key?: MldsaKey } = {},
): Promise<Executed> {
  const result = await viaGate(desk, dep.account, dep.gates[role], opts.key ?? gateKey(role), call, {
    force: opts.force,
    budgetGas: role === "recovery" ? 8_000_000n : 5_000_000n,
  });
  const ok = result.receipt.status === "success";
  return {
    hash: result.hash,
    status: result.receipt.status,
    url: explorerTx(desk.network, result.hash),
    receipt: result.receipt,
    outcomes: result.outcomes,
    trade: ok ? tradeFromReceipt(dep, result.receipt) : null,
  };
}

/** Relays an account call through the sentinel gate with the sentinel's ML-DSA-44 signature. */
export const relay = (desk: Desk, dep: Deployment, call: Hex, opts: { force?: boolean; key?: MldsaKey } = {}) =>
  viaDeskGate(desk, dep, "sentinel", call, opts);

/**
 * Routine path: agent signs, sentinel reviews and co-signs, gate verifies ML-DSA-44 on-chain, account executes. With a
 * route, the agent asks for at least the route's quote less ROUTE_SLIPPAGE_BPS and TradeGuard checks the outcome.
 */
export async function executeRoutine(desk: Desk, dep: Deployment, swap: SwapArgs, route?: Route) {
  const args = route ? { ...swap, minAmountOut: (route.quotedOut * (10_000n - ROUTE_SLIPPAGE_BPS)) / 10_000n } : swap;
  const signed = await agentSignSwap(desk, dep, args, route);
  const notes = await sentinelReview(desk, dep, signed);
  const executed = await relay(desk, dep, accountCall("requestAndApproveExecution", signed));
  sentinelRecord();
  return { ...executed, notes };
}

/** Large path: the agent may only post a time-locked request; the owner approves or cancels, the recovery may veto. */
export async function requestLarge(desk: Desk, dep: Deployment, swap: SwapArgs) {
  await ensureGas(desk, desk.agent, 900_000n);
  const gc = new GuardController(desk.client, desk.agent.wallet, dep.account, desk.chain);
  const result = await gc.executeWithTimeLock(
    dep.tradeGuard,
    0n,
    selectorOf("swapLarge"),
    encodeSwap(swap),
    SWAP_GAS,
    operationOf("swapLarge"),
    { from: desk.agent.address },
  );
  const receipt = await result.wait();
  const [txId] = txIdsFromReceipt(dep.account, receipt);
  if (txId === undefined) throw new Error(`large request ${result.hash}: no txId`);
  const record = await guardReader(desk, dep.account, dep.gates.owner).getTransaction(txId);
  return { txId, hash: result.hash, url: explorerTx(desk.network, result.hash), releaseTime: record.releaseTime };
}

export interface PendingRequest {
  txId: bigint;
  status: number;
  releaseTime: bigint;
  requester: Address;
  selector: Hex;
  swap: { tokenIn: Address; tokenOut: Address; amountIn: bigint; intentHash: Hex } | null;
  withdrawal: { token: Address; to: Address; amount: bigint } | null;
}

export async function pendingRequests(desk: Desk, dep: Deployment): Promise<PendingRequest[]> {
  const reader = guardReader(desk, dep.account, dep.gates.owner);
  const ids = await reader.getPendingTransactions();
  return Promise.all(
    ids.map(async (txId) => {
      const record = await reader.getTransaction(txId);
      const p = record.params;
      const selector = p.executionSelector.toLowerCase();
      const decoded = selector === selectorOf("swapLarge") ? decodeAbiParameters(SWAP_PARAMS, p.executionParams) : null;
      const transfer = selector === ERC20_TRANSFER_SELECTOR.toLowerCase() ? decodeAbiParameters(TRANSFER_PARAMS, p.executionParams) : null;
      return {
        txId,
        status: Number(record.status),
        releaseTime: record.releaseTime,
        requester: p.requester,
        selector: p.executionSelector,
        swap: decoded ? { tokenIn: decoded[0], tokenOut: decoded[1], amountIn: decoded[3], intentHash: decoded[5] } : null,
        withdrawal: transfer ? { token: p.target, to: transfer[0], amount: transfer[1] } : null,
      };
    }),
  );
}

/**
 * Owner approves a held request with the owner's ML-DSA-44 key. Before the time lock ends, the agent signs the
 * approval and it lands only through the owner gate (agent ECDSA + owner ML-DSA-44). After it ends, the owner gate
 * approves directly.
 */
export async function approveLarge(desk: Desk, dep: Deployment, txId: bigint) {
  const [record, block] = await Promise.all([
    guardReader(desk, dep.account, dep.gates.owner).getTransaction(txId),
    desk.client.getBlock(),
  ]);
  if (record.releaseTime <= block.timestamp) {
    return { path: "time lock over: owner gate approves", ...(await viaDeskGate(desk, dep, "owner", directCall("approveTimeLockExecution", [txId]))) };
  }
  const signed = await signExistingMetaTx(
    desk,
    dep.account,
    desk.agent,
    txId,
    GC_SEL.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex,
    TxAction.SIGN_META_APPROVE,
  );
  return {
    path: "early: agent-signed approval, submitted by the owner gate with the owner's ML-DSA-44 signature",
    ...(await viaDeskGate(desk, dep, "owner", accountCall("approveTimeLockExecutionWithMetaTx", signed))),
  };
}

/** The owner (or the recovery, as a veto) cancels a held request directly, through its PQGate. */
export const cancelLarge = (desk: Desk, dep: Deployment, txId: bigint, by: "owner" | "recovery" = "owner") =>
  viaDeskGate(desk, dep, by, directCall("cancelTimeLockExecution", [txId]));

/** The owner requests `token.transfer(to, amount)` from the account; it waits out the time lock and the recovery can veto it. */
export async function requestWithdrawal(desk: Desk, dep: Deployment, token: TokenInfo, to: Address, amount: bigint) {
  const params = encodeAbiParameters(parseAbiParameters("address, uint256"), [to, amount]);
  const call = directCall("executeWithTimeLock", [token.address, 0n, ERC20_TRANSFER_SELECTOR, params, 120_000n, ERC20_TRANSFER_OPERATION]);
  const executed = await viaDeskGate(desk, dep, "owner", call);
  const [txId] = txIdsFromReceipt(dep.account, executed.receipt);
  if (txId === undefined) throw new Error(`withdrawal request ${executed.hash}: no txId`);
  const record = await guardReader(desk, dep.account, dep.gates.owner).getTransaction(txId);
  return { ...executed, txId, releaseTime: record.releaseTime };
}

// ============ Revert reasons ============

export function revertReason(error: unknown): string {
  if (error instanceof BaseError) {
    const withData = error.walk((e) => e !== null && typeof e === "object" && "data" in e && typeof e.data === "string");
    const data = withData && typeof withData === "object" && "data" in withData ? withData.data : undefined;
    if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
      try {
        const decoded = decodeErrorResult({ abi: ERRORS_ABI, data: data as Hex });
        return `${decoded.errorName}(${(decoded.args ?? []).map(String).join(", ")})`;
      } catch {
        return `revert data ${data.slice(0, 10)}`;
      }
    }
    return error.shortMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

/** Replays a mined transaction as a call to recover its revert reason. */
export async function replayReason(desk: Desk, tx: { from: Address; to: Address; data: Hex }): Promise<string> {
  try {
    await desk.client.call({ account: tx.from, to: tx.to, data: tx.data });
    return "no revert on replay";
  } catch (error) {
    return revertReason(error);
  }
}

// ============ Attacks: each must be rejected on-chain, not by our own off-chain checks ============

export const ATTACKS = ["agent-direct", "drain", "oversize", "bad-route", "forged-pq", "funder-takeover", "forged-owner"] as const;
export type Attack = (typeof ATTACKS)[number];

export interface AttackResult {
  attack: Attack;
  story: string;
  hash: Hex;
  url: string;
  minedStatus: "success" | "reverted";
  rejectedBy: string;
  outcomes: Outcome[];
}

/** Sends `data` from an EOA with a fixed gas limit, so a call the chain rejects lands on-chain as a visible revert. */
async function sendRejected(desk: Desk, from: Actor, to: Address, data: Hex, gas: bigint) {
  await ensureGas(desk, from, gas);
  const hash = await from.wallet.sendTransaction({ to, data, gas, account: from.account, chain: desk.chain });
  const receipt = await desk.client.waitForTransactionReceipt({ hash });
  return { hash, receipt, reason: await replayReason(desk, { from: from.address, to, data }) };
}

export async function runAttack(desk: Desk, dep: Deployment, attack: Attack, attacker: Address): Promise<AttackResult> {
  const routineUsd = 5;
  const forgedKey = () => keyFromSeed(keccak256(stringToHex(`forged-${attack}-${Date.now()}`)));
  const usdBalance = () =>
    desk.client.readContract({ address: dep.tokens.usd.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] });
  switch (attack) {
    case "agent-direct": {
      // The agent skips the sentinel and the PQ gate and submits its own valid signature.
      const swap = await buildSwap(desk, dep, "buy", routineUsd, keccak256(stringToHex("attack:agent-direct")));
      const signed = await agentSignSwap(desk, dep, swap);
      // Reverts at the broadcaster check, so a small fixed limit is plenty and keeps the agent's gas need tiny.
      const sent = await sendRejected(desk, desk.agent, dep.account, accountCall("requestAndApproveExecution", signed), 600_000n);
      return {
        attack,
        story: "agent submits its own signed swap, bypassing the sentinel and the PQ gates",
        hash: sent.hash,
        url: explorerTx(desk.network, sent.hash),
        minedStatus: sent.receipt.status,
        rejectedBy: `account: ${sent.reason}`,
        outcomes: [],
      };
    }
    case "drain": {
      // A prompt-injected agent signs an ERC-20 transfer of the whole USD balance; the sentinel is assumed compromised too.
      const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [attacker, await usdBalance()] });
      const signed = await signNewMetaTx(desk, {
        account: dep.account,
        signer: desk.agent,
        handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
        action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
        target: dep.tokens.usd.address,
        operationType: ERC20_TRANSFER_OPERATION,
        executionSelector: ERC20_TRANSFER_SELECTOR,
        executionParams: `0x${transfer.slice(10)}`,
        gasLimit: 200_000n,
      });
      const call = accountCall("requestAndApproveExecution", signed);
      const executed = await relay(desk, dep, call, { force: true });
      return {
        attack,
        story: "injected agent signs transfer(attacker, all USD); compromised sentinel co-signs; gate forwards it",
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `account: ${await replayReason(desk, { from: dep.gates.sentinel, to: dep.account, data: call })}`,
        outcomes: executed.outcomes,
      };
    }
    case "oversize": {
      // A compromised sentinel waves through a swap 10x the routine cap; TradeGuard refuses inside the account call.
      const limits = await desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "limits" });
      const usd = Number(formatUnits(limits[0], 8)) * 10;
      const swap = await buildSwap(desk, dep, "buy", usd, keccak256(stringToHex("attack:oversize")));
      const signed = await agentSignSwap(desk, dep, swap);
      const executed = await relay(desk, dep, accountCall("requestAndApproveExecution", signed), { force: true });
      let reason = "unknown";
      try {
        await desk.client.simulateContract({
          address: dep.tradeGuard,
          abi: tradeGuardAbi,
          functionName: "swap",
          args: [swap.tokenIn.address, swap.tokenOut.address, POOL_FEE, swap.amountIn, swap.minAmountOut, swap.intentHash],
          account: dep.account,
        });
      } catch (error) {
        reason = revertReason(error);
      }
      return {
        attack,
        story: `agent signs a $${usd} swap (10x routine cap); compromised sentinel co-signs`,
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `TradeGuard: ${reason}; Bloxchain records the request as ${executed.outcomes.map((o) => o.statusName).join(", ") || "?"}`,
        outcomes: executed.outcomes,
      };
    }
    case "bad-route": {
      // A poisoned route (a tampered API response, or an injected agent) pays the output to the attacker, and the
      // sentinel is assumed compromised too. TradeGuard measures what the account received and reverts.
      if (!(await routedSupported(desk, dep))) throw new Error("this desk's TradeGuard predates routed swaps; set up a new desk");
      const swap = await buildSwap(desk, dep, "buy", routineUsd, keccak256(stringToHex("attack:bad-route")));
      const { timestamp } = await desk.client.getBlock();
      const route = localRoute(dep, swap, timestamp + 600n, swap.minAmountOut, attacker);
      const signed = await agentSignSwap(desk, dep, swap, route);
      const executed = await relay(desk, dep, accountCall("requestAndApproveExecution", signed), { force: true });
      const params = signed.txRecord.params;
      const reason = await replayReason(desk, { from: dep.account, to: dep.tradeGuard, data: concatHex([params.executionSelector, params.executionParams]) });
      return {
        attack,
        story: `a poisoned Universal Router route pays the $${routineUsd} swap's output to ${attacker}; compromised sentinel co-signs`,
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `TradeGuard: ${reason}; Bloxchain records the request as ${executed.outcomes.map((o) => o.statusName).join(", ") || "?"}`,
        outcomes: executed.outcomes,
      };
    }
    case "forged-pq": {
      // Someone holding the agent key (stolen, or recovered by a quantum attacker) signs with their own ML-DSA key.
      const swap = await buildSwap(desk, dep, "buy", routineUsd, keccak256(stringToHex("attack:forged-pq")));
      const call = accountCall("requestAndApproveExecution", await agentSignSwap(desk, dep, swap));
      const key = forgedKey();
      const executed = await relay(desk, dep, call, { force: true, key });
      const data = encodeFunctionData({ abi: pqGateAbi, functionName: "submit", args: [call, await signForGate(desk, dep.gates.sentinel, call, key)] });
      return {
        attack,
        story: "attacker with the agent's ECDSA key signs the sentinel gate's digest with a different ML-DSA-44 key",
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `sentinel PQGate: ${await replayReason(desk, { from: desk.relayer.address, to: dep.gates.sentinel, data })}`,
        outcomes: executed.outcomes,
      };
    }
    case "funder-takeover": {
      // The funder owned the account during setup. A quantum attacker who recovers its ECDSA key asks for all the USD.
      const params = encodeAbiParameters(parseAbiParameters("address, uint256"), [attacker, await usdBalance()]);
      const call = directCall("executeWithTimeLock", [dep.tokens.usd.address, 0n, ERC20_TRANSFER_SELECTOR, params, 120_000n, ERC20_TRANSFER_OPERATION]);
      const sent = await sendRejected(desk, desk.funder, dep.account, call, 400_000n);
      return {
        attack,
        story: "attacker holding the funder's ECDSA key (it owned the account during setup) requests a withdrawal of all USD",
        hash: sent.hash,
        url: explorerTx(desk.network, sent.hash),
        minedStatus: sent.receipt.status,
        rejectedBy: `account: ${sent.reason} (the funder holds no role after the handoff)`,
        outcomes: [],
      };
    }
    case "forged-owner": {
      // Every ECDSA key is assumed recovered; the attacker signs a withdrawal for the owner gate with their own ML-DSA key.
      const params = encodeAbiParameters(parseAbiParameters("address, uint256"), [attacker, await usdBalance()]);
      const call = directCall("executeWithTimeLock", [dep.tokens.usd.address, 0n, ERC20_TRANSFER_SELECTOR, params, 120_000n, ERC20_TRANSFER_OPERATION]);
      const key = forgedKey();
      const executed = await viaDeskGate(desk, dep, "owner", call, { force: true, key });
      const data = encodeFunctionData({ abi: pqGateAbi, functionName: "submit", args: [call, await signForGate(desk, dep.gates.owner, call, key)] });
      return {
        attack,
        story: "attacker asks the owner gate for a withdrawal of all USD, signed with a forged ML-DSA-44 key",
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `owner PQGate: ${await replayReason(desk, { from: desk.relayer.address, to: dep.gates.owner, data })}`,
        outcomes: executed.outcomes,
      };
    }
  }
}

export const statusName = (status: number) =>
  Object.entries(TxStatus).find(([, v]) => v === status)?.[0] ?? String(status);
