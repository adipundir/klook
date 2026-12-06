import { formatUnits, keccak256, stringToHex, type Hex } from "viem";
import { chainlinkFeedAbi, mockErc20Abi, tradeGuardAbi } from "../abis";
import type { Deployment } from "../deployments";
import type { Desk } from "./context";
import { ethUsd8FromSqrtPrice, poolState } from "./uniswap";
import { uniswapApiKey, uniswapMarket, type UniswapMarket } from "./uniswap-api";
import { polymarketEth, type PredictionMarketSignal } from "./web";

interface Round {
  roundId: bigint;
  price: number;
  updatedAt: number;
}

export interface SignalSnapshot {
  at: string;
  oracle: {
    ethUsd: number;
    ageSec: number;
    change15mPct: number | null;
    change1hPct: number | null;
    realizedVol1hPct: number | null;
    samples: number;
  };
  pool: { ethUsd: number; deviationPct: number } | null;
  sentiment: { fearGreed: number; label: string } | null;
  /** Polymarket crowd odds on ETH (public Gamma API); null when the API is unreachable. */
  predictionMarket: PredictionMarketSignal | null;
  /**
   * The real Uniswap market (Base mainnet) for a routine-size trade, from the Uniswap Trading API, and its midpoint
   * against the oracle. Null without UNISWAP_API_KEY or when the API is unreachable.
   */
  uniswap: (UniswapMarket & { vsOraclePct: number }) | null;
  desk: {
    usdBalance: number;
    ethBalance: number;
    equityUsd: number;
    ethExposurePct: number;
    remainingDailyUsd: number;
    routineCapUsd: number;
    largeCapUsd: number;
  } | null;
}

async function round(desk: Desk, roundId: bigint): Promise<Round | null> {
  try {
    const [, answer, , updatedAt] = await desk.client.readContract({
      address: desk.network.chainlinkEthUsd,
      abi: chainlinkFeedAbi,
      functionName: "getRoundData",
      args: [roundId],
    });
    if (answer <= 0n || updatedAt === 0n) return null;
    return { roundId, price: Number(answer) / 1e8, updatedAt: Number(updatedAt) };
  } catch {
    return null;
  }
}

/** Latest round at or before `ts`: exponential probe back from `latest`, then binary search. */
async function roundAtOrBefore(desk: Desk, latest: Round, ts: number): Promise<Round | null> {
  if (latest.updatedAt <= ts) return latest;
  let newer = latest; // updatedAt > ts
  let step = 1n;
  let older: Round | null = null;
  while (step < 1n << 20n) {
    const candidate = latest.roundId - step;
    const r = await round(desk, candidate);
    if (!r) break;
    if (r.updatedAt <= ts) {
      older = r;
      break;
    }
    newer = r;
    step *= 2n;
  }
  if (!older) return null;
  while (newer.roundId - older.roundId > 1n) {
    const mid = await round(desk, (newer.roundId + older.roundId) / 2n);
    if (!mid) break;
    if (mid.updatedAt <= ts) older = mid;
    else newer = mid;
  }
  return older;
}

async function fearGreed(): Promise<SignalSnapshot["sentiment"]> {
  try {
    const response = await fetch("https://api.alternative.me/fng/?limit=1", { signal: AbortSignal.timeout(5000) });
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "data" in body && Array.isArray(body.data) && body.data[0]) {
      const row: unknown = body.data[0];
      if (row && typeof row === "object" && "value" in row && "value_classification" in row) {
        return { fearGreed: Number(row.value), label: String(row.value_classification) };
      }
    }
    return null;
  } catch {
    return null;
  }
}

const pct = (from: number, to: number) => Number((((to - from) / from) * 100).toFixed(3));

/** Market and desk signals the agent decides on; every value is read live, nothing is mocked. */
export async function readSignals(desk: Desk, deployment: Deployment | null): Promise<SignalSnapshot> {
  const [roundId, answer, , updatedAt] = await desk.client.readContract({
    address: desk.network.chainlinkEthUsd,
    abi: chainlinkFeedAbi,
    functionName: "latestRoundData",
  });
  const latest: Round = { roundId, price: Number(answer) / 1e8, updatedAt: Number(updatedAt) };
  const now = Number((await desk.client.getBlock()).timestamp);
  const predictionMarket = polymarketEth(latest.price).catch(() => null);
  const market = uniswapApiKey()
    ? uniswapMarket(25, latest.price)
        .then((m) => ({ ...m, vsOraclePct: pct(latest.price, (m.buyEthUsd + m.sellEthUsd) / 2) }))
        .catch(() => null)
    : Promise.resolve(null);

  const [r15, r60] = await Promise.all([
    roundAtOrBefore(desk, latest, latest.updatedAt - 15 * 60),
    roundAtOrBefore(desk, latest, latest.updatedAt - 60 * 60),
  ]);
  // Realized volatility from ~12 evenly spaced rounds over the last hour.
  let vol: number | null = null;
  let samples = 0;
  if (r60 && latest.roundId - r60.roundId >= 2n) {
    const span = latest.roundId - r60.roundId;
    const ids = Array.from({ length: 13 }, (_, i) => r60.roundId + (span * BigInt(i)) / 12n);
    const rounds = (await Promise.all(ids.map((id) => round(desk, id)))).filter((r): r is Round => r !== null);
    samples = rounds.length;
    const returns = rounds.slice(1).map((r, i) => Math.log(r.price / rounds[i].price));
    if (returns.length >= 2) {
      const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
      const variance = returns.reduce((a, b) => a + (b - mean) ** 2, 0) / (returns.length - 1);
      vol = Number((Math.sqrt(variance * returns.length) * 100).toFixed(3));
    }
  }

  let pool: SignalSnapshot["pool"] = null;
  let deskState: SignalSnapshot["desk"] = null;
  if (deployment) {
    const { sqrtPriceX96 } = await poolState(desk, deployment.pool.address);
    const poolUsd = Number(ethUsd8FromSqrtPrice(deployment.tokens.eth, deployment.tokens.usd, sqrtPriceX96)) / 1e8;
    pool = { ethUsd: Number(poolUsd.toFixed(2)), deviationPct: pct(latest.price, poolUsd) };

    const read = (token: Hex) =>
      desk.client.readContract({ address: token, abi: mockErc20Abi, functionName: "balanceOf", args: [deployment.account] });
    const [usdRaw, ethRaw, remaining, limits] = await Promise.all([
      read(deployment.tokens.usd.address),
      read(deployment.tokens.eth.address),
      desk.client.readContract({ address: deployment.tradeGuard, abi: tradeGuardAbi, functionName: "remainingDailyUsd" }),
      desk.client.readContract({ address: deployment.tradeGuard, abi: tradeGuardAbi, functionName: "limits" }),
    ]);
    const usdBalance = Number(formatUnits(usdRaw, deployment.tokens.usd.decimals));
    const ethBalance = Number(formatUnits(ethRaw, deployment.tokens.eth.decimals));
    const equityUsd = usdBalance + ethBalance * latest.price;
    deskState = {
      usdBalance,
      ethBalance,
      equityUsd: Number(equityUsd.toFixed(2)),
      ethExposurePct: equityUsd > 0 ? Number(((ethBalance * latest.price * 100) / equityUsd).toFixed(2)) : 0,
      remainingDailyUsd: Number(formatUnits(remaining, 8)),
      routineCapUsd: Number(formatUnits(limits[0], 8)),
      largeCapUsd: Number(formatUnits(limits[1], 8)),
    };
  }

  return {
    at: new Date(now * 1000).toISOString(),
    oracle: {
      ethUsd: latest.price,
      ageSec: now - latest.updatedAt,
      change15mPct: r15 ? pct(r15.price, latest.price) : null,
      change1hPct: r60 ? pct(r60.price, latest.price) : null,
      realizedVol1hPct: vol,
      samples,
    },
    pool,
    sentiment: await fearGreed(),
    predictionMarket: await predictionMarket,
    uniswap: await market,
    desk: deskState,
  };
}

export const snapshotHash = (snapshot: SignalSnapshot): Hex => keccak256(stringToHex(JSON.stringify(snapshot)));
