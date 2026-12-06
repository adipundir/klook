import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import {
  EngineBlox,
  GUARD_CONTROLLER_FUNCTION_SELECTORS as GC_SEL,
  GuardController,
  TxAction,
  TxStatus,
  type MetaTransaction,
} from "@bloxchain/sdk";
import { ALL_ERROR_ABI } from "@bloxchain/sdk/abi";
import {
  BaseError,
  decodeAbiParameters,
  decodeErrorResult,
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  formatUnits,
  keccak256,
  parseAbiParameters,
  parseEventLogs,
  stringToHex,
  type Abi,
  type Address,
  type Hex,
  type TransactionReceipt,
} from "viem";
import { mockErc20Abi, pqGateAbi, tradeGuardAbi } from "../abis";
import type { Deployment, TokenInfo } from "../deployments";
import {
  accountCall,
  guardReader,
  innerOutcomes,
  operationOf,
  selectorOf,
  signExistingMetaTx,
  signNewMetaTx,
  txIdsFromReceipt,
  type Outcome,
} from "./bloxchain";
import { ensureGas, explorerTx, type Desk } from "./context";
import { GATE_SUBMIT_GAS, sentinelKey, signForGate, submitViaGate } from "./pq";
import { snapshotHash, type SignalSnapshot } from "./signals";
import { deskPath } from "./home";
import { POOL_FEE, ethUsd8FromSqrtPrice, oracleEthUsd, poolState, quoteExactIn } from "./uniswap";

const SWAP_PARAMS = parseAbiParameters("address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint256 minAmountOut, bytes32 intentHash");
const SWAP_GAS = 700_000n;
const MAX_POOL_DEVIATION_BPS = 100n;
const SENTINEL_MAX_TRADES_PER_HOUR = 6;

/** Every revert the desk can hit, for readable reasons. */
const ERRORS_ABI = [...ALL_ERROR_ABI, ...tradeGuardAbi, ...pqGateAbi].filter((item) => item.type === "error") as Abi;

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

// ============ Agent ============

/** The agent's whole authority: sign a one-signature request for TradeGuard.swap. */
export function agentSignSwap(desk: Desk, dep: Deployment, swap: SwapArgs): Promise<MetaTransaction> {
  return signNewMetaTx(desk, {
    account: dep.account,
    signer: desk.agent,
    handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
    action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
    target: dep.tradeGuard,
    operationType: operationOf("swap"),
    executionSelector: selectorOf("swap"),
    executionParams: encodeSwap(swap),
    gasLimit: SWAP_GAS,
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
 * Deterministic risk check the sentinel runs before it will co-sign with its ML-DSA key.
 * It re-derives everything from the signed bytes and the chain; it trusts nothing the agent says.
 */
export async function sentinelReview(desk: Desk, dep: Deployment, signed: MetaTransaction): Promise<string[]> {
  const notes: string[] = [];
  const params = signed.txRecord.params;
  if (params.target.toLowerCase() !== dep.tradeGuard.toLowerCase()) throw new SentinelRefusal(`target ${params.target} is not TradeGuard`);
  if (params.executionSelector.toLowerCase() !== selectorOf("swap")) throw new SentinelRefusal(`selector ${params.executionSelector} is not swap`);
  if (params.requester.toLowerCase() !== dep.actors.agent.toLowerCase()) throw new SentinelRefusal(`requester ${params.requester} is not the agent`);
  const [tokenIn, tokenOut, fee, amountIn, minAmountOut] = decodeAbiParameters(SWAP_PARAMS, params.executionParams);
  const known = [dep.tokens.usd.address, dep.tokens.eth.address].map((a) => a.toLowerCase());
  if (!known.includes(tokenIn.toLowerCase()) || !known.includes(tokenOut.toLowerCase())) throw new SentinelRefusal("unknown token");
  if (fee !== POOL_FEE) throw new SentinelRefusal(`fee tier ${fee}`);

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
    await desk.client.simulateContract({
      address: dep.tradeGuard,
      abi: tradeGuardAbi,
      functionName: "swap",
      args: decodeAbiParameters(SWAP_PARAMS, params.executionParams),
      account: dep.account,
    });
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
  outcomes: Outcome[];
  trade: { amountIn: bigint; amountOut: bigint; notionalUsd: bigint; large: boolean } | null;
}

function tradeFromReceipt(dep: Deployment, receipt: TransactionReceipt): Executed["trade"] {
  const [event] = parseEventLogs({ abi: tradeGuardAbi, logs: receipt.logs, eventName: "TradeExecuted" }).filter(
    (log) => log.address.toLowerCase() === dep.tradeGuard.toLowerCase(),
  );
  return event ? { amountIn: event.args.amountIn, amountOut: event.args.amountOut, notionalUsd: event.args.notionalUsd, large: event.args.large } : null;
}

/** Relays an account call through the PQ gate with the sentinel's ML-DSA-44 signature. */
export async function relay(desk: Desk, dep: Deployment, call: Hex, opts: { force?: boolean; forgedSeed?: Hex } = {}): Promise<Executed> {
  if (!dep.pqGate) throw new Error("No PQ gate on this deployment; run setup to completion");
  const key = opts.forgedSeed ? sentinelKey(opts.forgedSeed) : sentinelKey();
  const signature = await signForGate(desk, dep.pqGate, call, key);
  await ensureGas(desk, desk.relayer, GATE_SUBMIT_GAS);
  const { hash, receipt } = await submitViaGate(desk, dep.pqGate, call, signature, desk.relayer, opts.force ?? false);
  return {
    hash,
    status: receipt.status,
    url: explorerTx(desk.network, hash),
    outcomes: receipt.status === "success" ? innerOutcomes(desk, dep.account, receipt) : [],
    trade: receipt.status === "success" ? tradeFromReceipt(dep, receipt) : null,
  };
}

/** Routine path: agent signs, sentinel reviews and co-signs, gate verifies ML-DSA-44 on-chain, account executes. */
export async function executeRoutine(desk: Desk, dep: Deployment, swap: SwapArgs) {
  const signed = await agentSignSwap(desk, dep, swap);
  const notes = await sentinelReview(desk, dep, signed);
  const executed = await relay(desk, dep, accountCall("requestAndApproveExecution", signed));
  sentinelRecord();
  return { ...executed, notes };
}

/** Large path: the agent may only post a time-locked request; the owner approves or cancels. */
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
  const record = await guardReader(desk, dep.account).getTransaction(txId);
  return { txId, hash: result.hash, url: explorerTx(desk.network, result.hash), releaseTime: record.releaseTime };
}

export interface PendingRequest {
  txId: bigint;
  status: number;
  releaseTime: bigint;
  requester: Address;
  selector: Hex;
  swap: { tokenIn: Address; tokenOut: Address; amountIn: bigint; intentHash: Hex } | null;
}

export async function pendingRequests(desk: Desk, dep: Deployment): Promise<PendingRequest[]> {
  const reader = guardReader(desk, dep.account);
  const ids = await reader.getPendingTransactions();
  return Promise.all(
    ids.map(async (txId) => {
      const record = await reader.getTransaction(txId);
      const p = record.params;
      const isSwap = p.executionSelector.toLowerCase() === selectorOf("swapLarge");
      const decoded = isSwap ? decodeAbiParameters(SWAP_PARAMS, p.executionParams) : null;
      return {
        txId,
        status: Number(record.status),
        releaseTime: record.releaseTime,
        requester: p.requester,
        selector: p.executionSelector,
        swap: decoded ? { tokenIn: decoded[0], tokenOut: decoded[1], amountIn: decoded[3], intentHash: decoded[5] } : null,
      };
    }),
  );
}

/** Owner approves a held request now with a signature (the signed-approval path skips the wait). */
export async function approveLarge(desk: Desk, dep: Deployment, txId: bigint) {
  const signed = await signExistingMetaTx(
    desk,
    dep.account,
    desk.owner,
    txId,
    GC_SEL.APPROVE_TIMELOCK_EXECUTION_META_SELECTOR as Hex,
    TxAction.SIGN_META_APPROVE,
  );
  return relay(desk, dep, accountCall("approveTimeLockExecutionWithMetaTx", signed));
}

/** Owner vetoes a held request directly on-chain. */
export async function cancelLarge(desk: Desk, dep: Deployment, txId: bigint) {
  const gc = new GuardController(desk.client, desk.owner.wallet, dep.account, desk.chain);
  const result = await gc.cancelTimeLockExecution(txId, { from: desk.owner.address });
  const receipt = await result.wait();
  return { hash: result.hash, url: explorerTx(desk.network, result.hash), outcomes: innerOutcomes(desk, dep.account, receipt) };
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

export type Attack = "agent-direct" | "drain" | "oversize" | "forged-pq";

export interface AttackResult {
  attack: Attack;
  story: string;
  hash: Hex;
  url: string;
  minedStatus: "success" | "reverted";
  rejectedBy: string;
  outcomes: Outcome[];
}

export async function runAttack(desk: Desk, dep: Deployment, attack: Attack, attacker: Address): Promise<AttackResult> {
  const routineUsd = 5;
  switch (attack) {
    case "agent-direct": {
      // The agent skips the sentinel and the PQ gate and submits its own valid signature.
      const swap = await buildSwap(desk, dep, "buy", routineUsd, keccak256(stringToHex("attack:agent-direct")));
      const signed = await agentSignSwap(desk, dep, swap);
      const data = accountCall("requestAndApproveExecution", signed);
      // Reverts at the broadcaster check, so a small fixed limit is plenty and keeps the agent's gas need tiny.
      await ensureGas(desk, desk.agent, 600_000n);
      const hash = await desk.agent.wallet.sendTransaction({ to: dep.account, data, gas: 600_000n, account: desk.agent.account, chain: desk.chain });
      const receipt = await desk.client.waitForTransactionReceipt({ hash });
      return {
        attack,
        story: "agent submits its own signed swap, bypassing the sentinel and the PQ gate",
        hash,
        url: explorerTx(desk.network, hash),
        minedStatus: receipt.status,
        rejectedBy: `account: ${await replayReason(desk, { from: desk.agent.address, to: dep.account, data })}`,
        outcomes: [],
      };
    }
    case "drain": {
      // A prompt-injected agent signs an ERC-20 transfer of the whole USD balance; the sentinel is assumed compromised too.
      const balance = await desk.client.readContract({ address: dep.tokens.usd.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] });
      const transfer = encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [attacker, balance] });
      const signed = await signNewMetaTx(desk, {
        account: dep.account,
        signer: desk.agent,
        handlerSelector: GC_SEL.REQUEST_AND_APPROVE_EXECUTION_SELECTOR as Hex,
        action: TxAction.SIGN_META_REQUEST_AND_APPROVE,
        target: dep.tokens.usd.address,
        operationType: keccak256(stringToHex("ERC20_TRANSFER")),
        executionSelector: EngineBlox.ERC20_TRANSFER_SELECTOR as Hex,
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
        rejectedBy: `account: ${await replayReason(desk, { from: dep.pqGate!, to: dep.account, data: call })}`,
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
    case "forged-pq": {
      // Someone holding the agent key (stolen, or recovered by a quantum attacker) signs with their own ML-DSA key.
      const swap = await buildSwap(desk, dep, "buy", routineUsd, keccak256(stringToHex("attack:forged-pq")));
      const signed = await agentSignSwap(desk, dep, swap);
      const call = accountCall("requestAndApproveExecution", signed);
      const forgedSeed = keccak256(stringToHex(`forged-${Date.now()}`));
      const executed = await relay(desk, dep, call, { force: true, forgedSeed });
      const forgedSig = await signForGate(desk, dep.pqGate!, call, sentinelKey(forgedSeed));
      const data = encodeFunctionData({ abi: pqGateAbi, functionName: "submit", args: [call, forgedSig] });
      return {
        attack,
        story: "attacker with the agent's ECDSA key signs the gate digest with a different ML-DSA-44 key",
        hash: executed.hash,
        url: executed.url,
        minedStatus: executed.status,
        rejectedBy: `PQGate: ${await replayReason(desk, { from: desk.relayer.address, to: dep.pqGate!, data })}`,
        outcomes: executed.outcomes,
      };
    }
  }
}

export const statusName = (status: number) =>
  Object.entries(TxStatus).find(([, v]) => v === status)?.[0] ?? String(status);
