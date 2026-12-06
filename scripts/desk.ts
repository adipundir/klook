/**
 * klook desk CLI — the hands of the Claude skill (klook-desk).
 *
 *   node <skill>/scripts/klook-desk.mjs <command> [options]   (the installed skill; state in ~/.klook)
 *   npm run desk -- <command> [options]                       (a checkout; state in the repo)
 *   network: --network base-sepolia | base-sepolia-fork
 *
 * Commands: keys, setup, status, signals, markets, fomo, trade, pending, approve, cancel, withdraw, attack, sync-price.
 * Secrets come from .env.desk and are never printed.
 */
import { formatEther, formatUnits, isAddress, parseUnits, zeroAddress, type Address } from "viem";
import { chainlinkFeedAbi, mockErc20Abi, pqGateAbi, tradeGuardAbi } from "../lib/abis";
import { createClients } from "../lib/chain";
import { resolveNetwork, type Deployment, type GateRole } from "../lib/deployments";
import { TRADER_ROLE, guardReader } from "../lib/desk/bloxchain";
import { createDesk, explorerAddress, findDeployment, readDeployment, type Desk } from "../lib/desk/context";
import { ensureKeys, envFile } from "../lib/desk/env";
import { deskCommand, deskPath } from "../lib/desk/home";
import { setup, startNewDesk } from "../lib/desk/setup";
import { readSignals } from "../lib/desk/signals";
import {
  ATTACKS,
  SentinelRefusal,
  approveLarge,
  buildRoute,
  buildSwap,
  cancelLarge,
  executeRoutine,
  pendingRequests,
  recordIntent,
  requestLarge,
  requestWithdrawal,
  revertReason,
  routedSupported,
  runAttack,
  statusName,
  type Attack,
  type PendingRequest,
  type Route,
  type Side,
  type SwapArgs,
} from "../lib/desk/trade";
import { syncPoolToOracle } from "../lib/desk/uniswap";
import { UniswapApiError, uniswapApiKey } from "../lib/desk/uniswap-api";
import { FOMO_BOARDS, fomoBoard, isFomoBoard, polymarketEth } from "../lib/desk/web";

const isAttack = (value: string): value is Attack => (ATTACKS as readonly string[]).includes(value);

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

/** What a held request runs when released: the trade's side and size, or the withdrawal's amount and recipient. */
function describePending(dep: Deployment, p: PendingRequest): string {
  const amount = (token: Address, value: bigint) => {
    const info = [dep.tokens.usd, dep.tokens.eth].find((t) => t.address.toLowerCase() === token.toLowerCase());
    return info ? `${formatUnits(value, info.decimals)} ${info.symbol}` : `${value} of ${token}`;
  };
  if (p.swap) {
    const side = p.swap.tokenIn.toLowerCase() === dep.tokens.usd.address.toLowerCase() ? "buy" : "sell";
    return `${side} ${amount(p.swap.tokenIn, p.swap.amountIn)} (intent ${short(p.swap.intentHash)})`;
  }
  if (p.withdrawal) return `withdraw ${amount(p.withdrawal.token, p.withdrawal.amount)} to ${p.withdrawal.to}`;
  return `selector ${p.selector}`;
}

/**
 * Route for a routine trade: `--route` when given (api, local or direct); otherwise the Uniswap API when the desk has
 * the routed path and a key is set, falling back to SwapRouter02 if the API cannot route it. Null means SwapRouter02.
 */
async function chooseRoute(desk: Desk, dep: Deployment, swap: SwapArgs, flag: string | undefined): Promise<Route | null> {
  if (flag === "direct") return null;
  if (flag !== undefined && flag !== "api" && flag !== "local") throw new Error("--route must be api, local or direct");
  const routed = await routedSupported(desk, dep);
  if (flag) {
    if (!routed) throw new Error("this desk's TradeGuard predates routed swaps; use --route direct or set up a new desk");
    return buildRoute(desk, dep, swap, flag);
  }
  if (!routed || !uniswapApiKey()) return null;
  try {
    return await buildRoute(desk, dep, swap, "api");
  } catch (error) {
    if (!(error instanceof UniswapApiError)) throw error;
    console.log(`${error.message}; trading through SwapRouter02 instead`);
    return null;
  }
}

async function printStatus(desk: Desk, dep: Deployment) {
  const reader = guardReader(desk, dep.account, dep.gates.owner);
  const [owner, broadcasters, recovery, timeLock, traders, funderRoles, limits, remaining, usdBal, ethBal, pending] = await Promise.all([
    reader.owner(),
    reader.getBroadcasters(),
    reader.getRecovery(),
    reader.getTimeLockPeriodSec(),
    reader.getAuthorizedWallets(TRADER_ROLE),
    reader.getWalletRoles(dep.actors.funder),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "limits" }),
    desk.client.readContract({ address: dep.tradeGuard, abi: tradeGuardAbi, functionName: "remainingDailyUsd" }),
    desk.client.readContract({ address: dep.tokens.usd.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] }),
    desk.client.readContract({ address: dep.tokens.eth.address, abi: mockErc20Abi, functionName: "balanceOf", args: [dep.account] }),
    pendingRequests(desk, dep),
  ]);
  const roles = Object.keys(dep.gates) as GateRole[];
  const nonces = await Promise.all(
    roles.map((role) => desk.client.readContract({ address: dep.gates[role], abi: pqGateAbi, functionName: "nonce" })),
  );
  const label = (a: Address) => {
    const role = roles.find((r) => dep.gates[r].toLowerCase() === a.toLowerCase());
    return role ? `${a} (${role} PQGate, ML-DSA-44)` : `${a} (not a desk gate!)`;
  };
  console.log(`network      ${desk.network.name} (${desk.network.chainId})`);
  console.log(`account      ${dep.account}  ${explorerAddress(desk.network, dep.account)}`);
  console.log(`bloxchain    https://bloxchain.app/workspace/${dep.chainId}/${dep.account}`);
  console.log(`owner        ${label(owner)}`);
  console.log(`recovery     ${label(recovery)}`);
  console.log(`broadcaster  ${broadcasters.map(label).join(", ")}`);
  console.log(`trader role  ${traders.join(", ")} (${dep.traderRole.name}, ECDSA; lands only through a PQGate)`);
  console.log(`funder       ${dep.actors.funder} holds ${funderRoles.length === 0 ? "no role" : `${funderRoles.length} role(s)!`}`);
  console.log(`time lock    ${Number(timeLock) / 3600}h`);
  console.log(`policy       routine ≤ ${usd8(limits[0])}, large ≤ ${usd8(limits[1])} (owner review), daily ${usd8(limits[2])}, slippage ${limits[3]} bps, oracle age ≤ ${limits[4]}s`);
  console.log(`budget left  ${usd8(remaining)} today`);
  console.log(`holdings     ${formatUnits(usdBal, dep.tokens.usd.decimals)} ${dep.tokens.usd.symbol}, ${formatUnits(ethBal, dep.tokens.eth.decimals)} ${dep.tokens.eth.symbol}`);
  console.log(`pq gates     ${roles.map((role, i) => `${role} ${nonces[i]}`).join(", ")} ML-DSA-44 submissions`);
  const routing = !(await routedSupported(desk, dep))
    ? "SwapRouter02 (this desk predates routed swaps)"
    : uniswapApiKey()
      ? "Uniswap API route via the Universal Router; TradeGuard checks the outcome"
      : "SwapRouter02; add UNISWAP_API_KEY to route through the Uniswap API";
  console.log(`routing      ${routing}`);
  console.log(`pending      ${pending.length === 0 ? "none" : ""}`);
  for (const p of pending) {
    console.log(`  #${p.txId} ${statusName(p.status)} ${describePending(dep, p)}, release ${new Date(Number(p.releaseTime) * 1000).toISOString()}, requester ${p.requester}`);
  }
}

async function main() {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.network) process.env.DESK_NETWORK = flags.network;

  if (command === "help") {
    console.log(`commands:
  keys                          create or upgrade .env.desk (testnet keys); print actor addresses and balances
  setup [--new]                 deploy + provision everything (idempotent, resumable); ends with every
                                protected role on a PQGate (ML-DSA-44) and the funder holding none.
                                --new archives the current desk and builds another, reusing its tokens,
                                pool and verifier (a desk's configuration is frozen after the handoff)
  status                        account, roles, policy, holdings, pending reviews, PQ gates
  signals                       live signal snapshot (JSON) for the agent's decision, incl. Polymarket odds
  markets                       Polymarket ETH odds: current-hour up/down and the strike ladder vs Chainlink spot
  fomo [${Object.keys(FOMO_BOARDS).join("|")}] [--limit N]
                                fomo.family social flow via fomoapi.io (needs FOMO_API_KEY in .env.desk)
  trade --side buy|sell --usd N --thesis "..." [--sources "url1,url2"] [--route api|local|direct]
                                routine size: agent signs -> sentinel ML-DSA-44 co-sign -> sentinel gate -> account,
                                along a Uniswap API route (default with UNISWAP_API_KEY) that TradeGuard checks on-chain
                                above routine cap: time-locked request the owner approves or cancels
  pending                       held requests (trades and withdrawals)
  approve <txId>                owner approves a held request with its ML-DSA-44 key (early: agent-signed, owner gate submits)
  cancel <txId> [--by recovery] owner cancels a held request; --by recovery vetoes it with the recovery key
  withdraw --token kUSDC|kWETH --amount N --to 0x...
                                owner requests a withdrawal; it waits out the 24h time lock and the recovery can veto it
  attack <${ATTACKS.join("|")}|all> [--to 0x...]
                                on-chain rejection demos (each lands as a rejected tx or a FAILED record)
  sync-price                    move the mock pool back to the Chainlink price (testnet stand-in for arbitrage)
options: --network base-sepolia | base-sepolia-fork`);
    return;
  }

  if (command === "keys") {
    const added = ensureKeys();
    const desk = createDesk();
    console.log(`${added.length ? `added ${added.join(", ")} to` : "using"} ${envFile()}`);
    for (const actor of [desk.funder, desk.agent, desk.relayer]) {
      const balance = await desk.client.getBalance({ address: actor.address });
      console.log(`${actor.label.padEnd(18)} ${actor.address}  ${formatEther(balance)} ETH`);
    }
    console.log("owner, recovery and sentinel are ML-DSA-44 keys: setup deploys a PQGate for each");
    console.log(`fund the funder with ≥0.001 ETH on ${desk.network.name}, then \`${deskCommand("setup")}\``);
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
    const log = (line: string) => console.log(line);
    if (flags.new !== undefined) startNewDesk(desk, log);
    const dep = await setup(desk, log);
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
          const route = await chooseRoute(desk, dep, swap, flags.route);
          if (route) {
            const quoted = `${formatUnits(route.quotedOut, swap.tokenOut.decimals)} ${swap.tokenOut.symbol}`;
            console.log(`route ${route.source === "api" ? "Uniswap API" : "local"}: ${route.label}, quoted ${quoted}${route.requestId ? ` (request ${route.requestId})` : ""}`);
          } else {
            console.log("route SwapRouter02 exactInputSingle (desk pool)");
          }
          const result = await executeRoutine(desk, dep, swap, route ?? undefined);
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
        console.log(`  owner review (ML-DSA-44): \`${deskCommand(`approve ${held.txId}`)}\` or \`${deskCommand(`cancel ${held.txId}`)}\``);
        console.log(`  release time (delayed path) ${new Date(Number(held.releaseTime) * 1000).toISOString()}`);
        console.log(`  tx ${held.url}`);
      }
      return;
    }

    case "pending": {
      const pending = await pendingRequests(desk, dep);
      if (pending.length === 0) console.log("no pending requests");
      for (const p of pending) {
        console.log(`#${p.txId} ${statusName(p.status)} ${describePending(dep, p)}, release ${new Date(Number(p.releaseTime) * 1000).toISOString()}, requester ${p.requester}`);
      }
      return;
    }

    case "approve": {
      const txId = BigInt(positional[0] ?? NaN);
      const result = await approveLarge(desk, dep, txId);
      console.log(`approve #${txId} (${result.path}): ${result.outcomes.map((o) => `record #${o.txId} ${o.statusName}`).join(", ") || "no terminal record"}`);
      if (result.trade) console.log(`  swapped, notional ${usd8(result.trade.notionalUsd)}`);
      console.log(`  tx ${result.url}`);
      return;
    }

    case "cancel": {
      const txId = BigInt(positional[0] ?? NaN);
      const by = flags.by === "recovery" ? "recovery" : "owner";
      const result = await cancelLarge(desk, dep, txId, by);
      console.log(`cancel #${txId} by the ${by} gate: ${result.outcomes.map((o) => `record #${o.txId} ${o.statusName}`).join(", ") || "no terminal record"}`);
      console.log(`  tx ${result.url}`);
      return;
    }

    case "withdraw": {
      const token = [dep.tokens.usd, dep.tokens.eth].find((t) => t.symbol.toLowerCase() === (flags.token ?? "").toLowerCase());
      if (!token) throw new Error(`--token must be ${dep.tokens.usd.symbol} or ${dep.tokens.eth.symbol}`);
      if (!flags.to || !isAddress(flags.to)) throw new Error("--to must be an address");
      const amount = parseUnits(flags.amount ?? "", token.decimals);
      if (amount <= 0n) throw new Error("--amount must be positive");
      const result = await requestWithdrawal(desk, dep, token, flags.to, amount);
      console.log(`withdrawal of ${flags.amount} ${token.symbol} to ${flags.to}: held as request #${result.txId}`);
      console.log(`  approvable by the owner after ${new Date(Number(result.releaseTime) * 1000).toISOString()}; the recovery can veto it until then`);
      console.log(`  tx ${result.url}`);
      return;
    }

    case "attack": {
      const which = positional[0] ?? "all";
      if (which !== "all" && !isAttack(which)) throw new Error(`unknown attack "${which}" (${ATTACKS.join(", ")}, all)`);
      // bad-route needs TradeGuard's routed path; desks set up before it run the other six.
      const routed = await routedSupported(desk, dep);
      const attacks = which === "all" ? ATTACKS.filter((attack) => attack !== "bad-route" || routed) : [which];
      if (which === "all" && !routed) {
        console.log(`bad-route skipped: this desk's TradeGuard predates routed swaps (\`${deskCommand("setup --new")}\` builds a desk that has them)`);
      }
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
