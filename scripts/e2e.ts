/**
 * End-to-end check of the post-quantum desk on a local Base Sepolia fork: run `npm run fork`, then `npm run e2e`.
 * Uses throwaway keys in a temp KLOOK_HOME, deploys a fresh desk, and asserts every on-chain outcome: a routine trade
 * through SwapRouter02 and one along a Universal Router route (the Uniswap API's when UNISWAP_API_KEY is exported,
 * else one built locally), early owner approval, owner cancel, recovery veto, a withdrawal released after the time
 * lock, and seven attacks that must all be rejected. Exits non-zero on the first surprise.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TxStatus } from "@bloxchain/sdk";
import { parseUnits, toHex, type Address } from "viem";
import { mockErc20Abi } from "../lib/abis";
import { createDesk } from "../lib/desk/context";
import { ensureKeys } from "../lib/desk/env";
import { setup } from "../lib/desk/setup";
import {
  ATTACKS,
  approveLarge,
  buildRoute,
  buildSwap,
  cancelLarge,
  executeRoutine,
  requestLarge,
  requestWithdrawal,
  runAttack,
  type Executed,
  type Side,
} from "../lib/desk/trade";

process.env.DESK_NETWORK = "base-sepolia-fork";
process.env.KLOOK_HOME ??= mkdtempSync(path.join(tmpdir(), "klook-e2e-"));
const SINK: Address = "0x000000000000000000000000000000000000dEaD";

let checks = 0;
function expect(condition: boolean, what: string): void {
  if (!condition) throw new Error(`FAILED: ${what}`);
  checks++;
  console.log(`  ✓ ${what}`);
}

const statusOf = (executed: Pick<Executed, "outcomes">) => executed.outcomes.map((o) => o.status);

async function main() {
  ensureKeys();
  const desk = createDesk();
  const intent = (label: string) => toHex(`e2e:${label}`, { size: 32 });
  console.log(`keys in ${process.env.KLOOK_HOME}`);

  const dep = await setup(desk, (line) => console.log(line));
  expect(dep.version === 2, "setup wrote a v2 deployment with owner, recovery and broadcasters on PQGates");

  console.log("routine trade");
  const routine = await executeRoutine(desk, dep, await buildSwap(desk, dep, "buy", 5, intent("routine")));
  expect(statusOf(routine).join() === String(TxStatus.COMPLETED) && routine.trade !== null, "$5 buy COMPLETED through the sentinel gate");

  const source = process.env.UNISWAP_API_KEY ? "api" : "local";
  console.log(`routine trade along a Universal Router route (${source === "api" ? "Uniswap API" : "built locally"})`);
  const sell = await buildSwap(desk, dep, "sell", 5, intent("routed"));
  const route = await buildRoute(desk, dep, sell, source);
  const routed = await executeRoutine(desk, dep, sell, route);
  expect(
    statusOf(routed).join() === String(TxStatus.COMPLETED) && routed.trade !== null && routed.trade.amountOut > 0n,
    `$5 sell COMPLETED via swapRouted (${route.label}); TradeGuard checked the output reached the account`,
  );

  const held = async (side: Side, usd: number, label: string) =>
    (await requestLarge(desk, dep, await buildSwap(desk, dep, side, usd, intent(label), 300n))).txId;

  console.log("held trade, approved early by the owner");
  const approved = await approveLarge(desk, dep, await held("buy", 120, "approve"));
  expect(statusOf(approved).includes(TxStatus.COMPLETED) && approved.trade?.large === true, "$120 buy COMPLETED: agent ECDSA + owner ML-DSA-44 via the owner gate");

  console.log("held trade, cancelled by the owner");
  const cancelled = await cancelLarge(desk, dep, await held("sell", 60, "cancel"));
  expect(statusOf(cancelled).includes(TxStatus.CANCELLED), "$60 sell CANCELLED by the owner gate");

  console.log("held trade, vetoed by the recovery");
  const vetoed = await cancelLarge(desk, dep, await held("buy", 50, "veto"), "recovery");
  expect(statusOf(vetoed).includes(TxStatus.CANCELLED), "$50 buy CANCELLED by the recovery gate (slow-path ML-DSA-44)");

  console.log("withdrawal request");
  const amount = parseUnits("10", dep.tokens.usd.decimals);
  const withdrawal = await requestWithdrawal(desk, dep, dep.tokens.usd, SINK, amount);
  expect(withdrawal.status === "success", `withdrawal held as #${withdrawal.txId} until the time lock ends`);

  console.log("attacks");
  for (const attack of ATTACKS) {
    const result = await runAttack(desk, dep, attack, SINK);
    const rejected = result.minedStatus === "reverted" || result.outcomes.some((o) => o.status === TxStatus.FAILED);
    expect(rejected, `${attack} rejected on-chain: ${result.rejectedBy}`);
  }

  console.log("time lock over: the owner gate releases the withdrawal");
  await desk.client.request({ method: "evm_increaseTime" as never, params: [86_401] as never });
  await desk.client.request({ method: "evm_mine" as never, params: [] as never });
  const released = await approveLarge(desk, dep, withdrawal.txId);
  const sinkBalance = await desk.client.readContract({
    address: dep.tokens.usd.address,
    abi: mockErc20Abi,
    functionName: "balanceOf",
    args: [SINK],
  });
  expect(statusOf(released).includes(TxStatus.COMPLETED) && sinkBalance === amount, "withdrawal COMPLETED: 10 kUSDC reached the recipient");

  console.log(`\nall ${checks} checks passed on ${desk.network.name}; account ${dep.account}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
