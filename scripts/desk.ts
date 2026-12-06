/**
 * klook desk CLI — the hands of the Claude skill (klook-desk).
 *
 *   npx klook-desk <command> [options]           (the npm package; state in ~/.klook)
 *   npm run desk -- <command> [options]          (a checkout; state in the repo)
 *   network: --network base-sepolia | base-sepolia-fork
 *
 * Commands: init, keys, setup, status, signals, markets, fomo, trade, pending, approve, cancel, attack, sync-price.
 * Secrets come from .env.desk and are never printed.
 */
import { formatEther, formatUnits, isAddress, zeroAddress, type Address } from "viem";
import { chainlinkFeedAbi, mockErc20Abi, pqGateAbi, tradeGuardAbi } from "../lib/abis";
import { createClients } from "../lib/chain";
import { resolveNetwork, type Deployment } from "../lib/deployments";
import { TRADER_ROLE, guardReader } from "../lib/desk/bloxchain";
import { createDesk, explorerAddress, findDeployment, readDeployment, type Desk } from "../lib/desk/context";
import { ensureKeys, envFile } from "../lib/desk/env";
import { deskCommand, deskHome, deskPath } from "../lib/desk/home";
import { installSkill } from "../lib/desk/install";
import { setup } from "../lib/desk/setup";
import { readSignals } from "../lib/desk/signals";
import {
  SentinelRefusal,
  approveLarge,
  buildSwap,
  cancelLarge,
  executeRoutine,
  pendingRequests,
  recordIntent,
  requestLarge,
  revertReason,
  runAttack,
  statusName,
  type Attack,
  type Side,
} from "../lib/desk/trade";
import { syncPoolToOracle } from "../lib/desk/uniswap";
import { FOMO_BOARDS, fomoBoard, isFomoBoard, polymarketEth } from "../lib/desk/web";

const ATTACKS: Attack[] = ["agent-direct", "drain", "oversize", "forged-pq"];

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eq = body.indexOf("=");
      const key = eq === -1 ? body : body.slice(0, eq);
      const inline = eq === -1 ? undefined : body.slice(eq + 1);
      const next = argv[i + 1];
      if (inline !== undefined) flags[key] = inline;
      else if (next !== undefined && !next.startsWith("--")) flags[key] = argv[++i];
      else flags[key] = "true";
    } else positional.push(arg);
  }
  return { command: positional[0] ?? "help", positional: positional.slice(1), flags };
}

const usd8 = (value: bigint) => `$${Number(formatUnits(value, 8)).toFixed(2)}`;
const short = (hex: string) => `${hex.slice(0, 10)}…${hex.slice(-6)}`;

async function printStatus(desk: Desk, dep: Deployment) {
  const reader = guardReader(desk, dep.account);
  const [owner, broadcasters, recovery, timeLock, traders, limits, remaining, usdBal, ethBal, pending] = await Promise.all([
    reader.owner(),
    reader.getBroadcasters(),
    reader.getRecovery(),
    reader.getTimeLockPeriodSec(),
    reader.getAuthorizedWallets(TRADER_ROLE),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "limits" }),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "remainingDailyUsd" }),
    desk.client.readContract({ address: dep.tokens.usd.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] }),
    desk.client.readContract({ address: dep.tokens.eth.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] }),
    pendingRequests(desk, dep),
  ]);
  const gateNonce = dep.pqGate
    ? await desk.client.readContract({ address: dep.pqGate, abi: pqGateAbi, functionName: "nonce" })
    : null;
  const label = (a: Address) =>
    a.toLowerCase() === dep.pqGate?.toLowerCase() ? `${a} (PQGate, ML-DSA-44)` : a.toLowerCase() === dep.actors.setupBroadcaster.toLowerCase() ? `${a} (setup EOA)` : a;
  console.log(`network      ${desk.network.name} (${desk.network.chainId})`);
  console.log(`account      ${dep.account}  ${explorerAddress(desk.network, dep.account)}`);
  console.log(`bloxchain    https://bloxchain.app/workspace/${dep.chainId}/${dep.account}`);
  console.log(`owner        ${owner}`);
  console.log(`recovery     ${recovery}`);
  console.log(`broadcaster  ${broadcasters.map(label).join(", ")}`);
  console.log(`trader role  ${traders.join(", ")} (${dep.traderRole.name})`);
  console.log(`time lock    ${Number(timeLock) / 3600}h`);
  console.log(`policy       routine ≤ ${usd8(limits[0])}, large ≤ ${usd8(limits[1])} (owner review), daily ${usd8(limits[2])}, slippage ${limits[3]} bps, oracle age ≤ ${limits[4]}s`);
  console.log(`budget left  ${usd8(remaining)} today`);
  console.log(`holdings     ${formatUnits(usdBal, dep.tokens.usd.decimals)} ${dep.tokens.usd.symbol}, ${formatUnits(ethBal, dep.tokens.eth.decimals)} ${dep.tokens.eth.symbol}`);
  if (gateNonce !== null) console.log(`pq gate      ${dep.pqGate} — ${gateNonce} ML-DSA-44 submissions`);
  console.log(`pending      ${pending.length === 0 ? "none" : ""}`);
  for (const p of pending) {
    console.log(`  #${p.txId} ${statusName(p.status)} release ${new Date(Number(p.releaseTime) * 1000).toISOString()} requester ${p.requester}${p.swap ? ` amountIn ${p.swap.amountIn}` : ""}`);
  }
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.network) process.env.DESK_NETWORK = flags.network;

  if (command === "help") {
    console.log(`commands:
  init                          create keys and install the Claude skill (run once)
  keys                          create .env.desk (testnet keys) if missing; print actor addresses and balances
  setup                         deploy + provision everything (idempotent, resumable)
  status                        account, roles, policy, holdings, pending reviews, PQ gate
  signals                       live signal snapshot (JSON) for the agent's decision, incl. Polymarket odds
  markets                       Polymarket ETH odds: current-hour up/down and the strike ladder vs Chainlink spot
  fomo [${Object.keys(FOMO_BOARDS).join("|")}] [--limit N]
                                fomo.family social flow via fomoapi.io (needs FOMO_API_KEY in .env.desk)
  trade --side buy|sell --usd N --thesis "..." [--sources "url1,url2"]
                                routine size: agent signs -> sentinel ML-DSA co-sign -> PQGate -> account
                                above routine cap: time-locked request the owner must approve or cancel
  pending                       held requests
  approve <txId>                owner approves a held request now (signed approval via PQGate)
  cancel <txId>                 owner cancels a held request
  attack <${ATTACKS.join("|")}|all> [--to 0x...]
                                on-chain rejection demos (each lands as a rejected tx or a FAILED record)
  sync-price                    move the mock pool back to the Chainlink price (testnet stand-in for arbitrage)
options: --network base-sepolia | base-sepolia-fork`);
    return;
  }

  if (command === "init" || command === "keys") {
    const created = ensureKeys();
    const desk = createDesk();
    console.log(`${created ? "created" : "using"} ${envFile()}`);
    if (command === "init") {
      const skill = installSkill();
      console.log(skill ? `installed the klook-desk skill at ${skill}` : `the klook-desk skill loads from .claude/skills in ${deskHome()}`);
    }
    for (const actor of [desk.owner, desk.broadcaster, desk.recovery, desk.agent, desk.relayer]) {
      const balance = await desk.client.getBalance({ address: actor.address });
      console.log(`${actor.label.padEnd(18)} ${actor.address}  ${formatEther(balance)} ETH`);
    }
    console.log(`fund the owner with ≥0.0005 ETH on ${desk.network.name} (setup uses ~0.0003) before \`setup\``);
    if (command === "init") console.log(`then open Claude Code and say "set up my klook desk"`);
    return;
  }

  // Off-chain reads: no keys needed.
  if (command === "markets") {
    const network = resolveNetwork();
    const { publicClient } = createClients(network, zeroAddress);
    const [, answer] = await publicClient.readContract({
      address: network.chainlinkEthUsd,
      abi: chainlinkFeedAbi,
      functionName: "latestRoundData",
    });
    const chainlinkEthUsd = Number(answer) / 1e8;
    console.log(JSON.stringify({ chainlinkEthUsd, ...(await polymarketEth(chainlinkEthUsd)) }, null, 2));
    return;
  }

  if (command === "fomo") {
    const board = positional[0] ?? "trending";
    if (!isFomoBoard(board)) throw new Error(`unknown fomo board "${board}" (${Object.keys(FOMO_BOARDS).join(", ")})`);
    const limit = Math.min(Math.max(Math.trunc(Number(flags.limit ?? 10)) || 10, 1), 50);
    console.log(JSON.stringify(await fomoBoard(board, limit), null, 2));
    return;
  }

  const desk = createDesk();

  if (command === "setup") {
    const dep = await setup(desk, (line) => console.log(line));
    console.log("");
    await printStatus(desk, dep);
    return;
  }

  if (command === "signals") {
    console.log(JSON.stringify(await readSignals(desk, findDeployment(desk.network)), null, 2));
    return;
  }

  const dep = readDeployment(desk.network);

  switch (command) {
    case "status":
      await printStatus(desk, dep);
      return;

    case "trade": {
      const side = flags.side as Side;
      const usd = Number(flags.usd);
      if (side !== "buy" && side !== "sell") throw new Error("--side must be buy or sell");
      if (!Number.isFinite(usd) || usd <= 0) throw new Error("--usd must be a positive number");
      if (!flags.thesis) throw new Error("--thesis is required: the reasoning is hashed on-chain with the trade");
      const limits = await desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "limits" });
      const routineCap = Number(formatUnits(limits[0], 8));
      const largeCap = Number(formatUnits(limits[1], 8));
      if (usd > largeCap) throw new Error(`$${usd} exceeds the large-trade cap $${largeCap}; TradeGuard would reject it`);
      const sources = (flags.sources ?? "").split(/[\s,]+/).filter(Boolean);
      for (const source of sources) {
        if (!URL.canParse(source) || !/^https?:$/.test(new URL(source).protocol)) {
          throw new Error(`--sources: "${source}" is not an http(s) URL`);
        }
      }
      const signals = await readSignals(desk, dep);
      const intentHash = recordIntent({ side, usd, thesis: flags.thesis, sources, signals });
      console.log(`intent ${intentHash} recorded in ${deskPath(".desk", "intents")}`);
      if (usd <= routineCap) {
        const swap = await buildSwap(desk, dep, side, usd, intentHash);
        try {
          const result = await executeRoutine(desk, dep, swap);
          for (const note of result.notes) console.log(`sentinel: ${note}`);
          console.log(`routine ${side} $${usd}: ${result.outcomes.map((o) => `record #${o.txId} ${o.statusName}`).join(", ")}`);
          if (result.trade) {
            console.log(`  in  ${formatUnits(result.trade.amountIn, swap.tokenIn.decimals)} ${swap.tokenIn.symbol}`);
            console.log(`  out ${formatUnits(result.trade.amountOut, swap.tokenOut.decimals)} ${swap.tokenOut.symbol} (notional ${usd8(result.trade.notionalUsd)})`);
          }
          console.log(`  tx ${result.url}`);
        } catch (error) {
          if (error instanceof SentinelRefusal) {
            console.log(`sentinel refused to co-sign: ${error.message}`);
            process.exitCode = 2;
            return;
          }
          throw error;
        }
      } else {
        // Large trades execute later, so leave room for price movement; TradeGuard re-applies the oracle floor at execution.
        const swap = await buildSwap(desk, dep, side, usd, intentHash, 300n);
        const held = await requestLarge(desk, dep, swap);
        console.log(`$${usd} is above the routine cap $${routineCap}: posted time-locked request #${held.txId}`);
        console.log(`  owner review: approve with \`${deskCommand(`approve ${held.txId}`)}\` or cancel with \`${deskCommand(`cancel ${held.txId}`)}\``);
        console.log(`  or in bloxchain.app: https://bloxchain.app/workspace/${dep.chainId}/${dep.account}`);
        console.log(`  release time (delayed path) ${new Date(Number(held.releaseTime) * 1000).toISOString()}`);
        console.log(`  tx ${held.url}`);
      }
      return;
    }

    case "pending": {
      const pending = await pendingRequests(desk, dep);
      if (pending.length === 0) console.log("no pending requests");
      for (const p of pending) {
        console.log(
          `#${p.txId} ${statusName(p.status)} requester ${p.requester} selector ${p.selector} release ${new Date(Number(p.releaseTime) * 1000).toISOString()}` +
            (p.swap ? ` amountIn ${p.swap.amountIn} intent ${short(p.swap.intentHash)}` : ""),
        );
      }
      return;
    }

    case "approve":
    case "cancel": {
      const txId = BigInt(positional[0] ?? NaN);
      const result = command === "approve" ? await approveLarge(desk, dep, txId) : await cancelLarge(desk, dep, txId);
      console.log(`${command} #${txId}: ${result.outcomes.map((o) => `record #${o.txId} ${o.statusName}`).join(", ") || "no terminal record"}`);
      console.log(`  tx ${result.url}`);
      return;
    }

    case "attack": {
      const which = positional[0] ?? "all";
      const attacks = which === "all" ? ATTACKS : [which as Attack];
      if (!attacks.every((a) => ATTACKS.includes(a))) throw new Error(`unknown attack "${which}"`);
      const attacker = (flags.to && isAddress(flags.to) ? flags.to : "0x000000000000000000000000000000000000dEaD") as Address;
      for (const attack of attacks) {
        const result = await runAttack(desk, dep, attack, attacker);
        console.log(`\n[${attack}] ${result.story}`);
        console.log(`  mined: ${result.minedStatus}${result.outcomes.length ? `; inner ${result.outcomes.map((o) => `#${o.txId} ${o.statusName}`).join(", ")}` : ""}`);
        console.log(`  rejected by ${result.rejectedBy}`);
        console.log(`  tx ${result.url}`);
      }
      return;
    }

    case "sync-price": {
      const moved = await syncPoolToOracle(desk, dep.pool.address, dep.tokens.eth, dep.tokens.usd);
      console.log(moved ? `pool ${usd8(moved.fromUsd8)} -> ${usd8(moved.toUsd8)} (tx ${moved.hash})` : "pool already within 0.2% of Chainlink");
      return;
    }

    default:
      throw new Error(`unknown command "${command}" (try help)`);
  }
}

main().catch((error) => {
  console.error(`error: ${error instanceof SentinelRefusal ? error.message : revertReason(error)}`);
  if (process.env.DESK_DEBUG) console.error(error);
  process.exitCode = 1;
});
