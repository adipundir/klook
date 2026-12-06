/**
 * Signals from off-chain venues: Polymarket prediction markets (public Gamma API, no key) and
 * fomo social trading flow (fomoapi.io, an unofficial fomo.family API; needs a free FOMO_API_KEY).
 */
import { envFile, setting } from "./env";

const GAMMA_API = "https://gamma-api.polymarket.com";
const FOMO_API = "https://api.fomoapi.io";
const TIMEOUT_MS = 10_000;

interface GammaMarket {
  groupItemTitle: string;
  outcomes: string[];
  yes: number;
}

interface GammaEvent {
  slug: string;
  title: string;
  endDate: string;
  markets: GammaMarket[];
}

/** One field of an untrusted JSON object, still `unknown`: callers check the type they use. */
const field = (obj: object, key: string): unknown => Reflect.get(obj, key);

/** Gamma encodes outcome lists as JSON strings ("[\"Yes\", \"No\"]"). */
function stringList(value: unknown): string[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((x) => typeof x === "string") ? parsed : null;
  } catch {
    return null;
  }
}

/** First-outcome probability: the order-book mid when both sides quote, else the last displayed price. */
function firstOutcomePrice(market: object): number | null {
  const bid = Number(field(market, "bestBid"));
  const ask = Number(field(market, "bestAsk"));
  if (bid > 0 && ask > 0 && ask >= bid) return (bid + ask) / 2;
  const prices = stringList(field(market, "outcomePrices"));
  const first = prices ? Number(prices[0]) : NaN;
  return Number.isFinite(first) ? first : null;
}

function parseEvent(value: unknown): GammaEvent | null {
  if (typeof value !== "object" || value === null) return null;
  const slug = field(value, "slug");
  const title = field(value, "title");
  const endDate = field(value, "endDate");
  if (typeof slug !== "string" || typeof title !== "string" || typeof endDate !== "string") return null;
  const rawMarkets = field(value, "markets");
  const markets: GammaMarket[] = [];
  for (const m of Array.isArray(rawMarkets) ? rawMarkets : []) {
    if (typeof m !== "object" || m === null || field(m, "closed") === true || field(m, "active") === false) continue;
    const outcomes = stringList(field(m, "outcomes"));
    const yes = firstOutcomePrice(m);
    if (!outcomes || yes === null) continue;
    const strike = field(m, "groupItemTitle");
    markets.push({ groupItemTitle: typeof strike === "string" ? strike : "", outcomes, yes });
  }
  return { slug, title, endDate, markets };
}

/** Open events under a Gamma tag ending after `endsAfter`, soonest first. */
async function openEvents(tag: string, endsAfter: Date, limit: number): Promise<GammaEvent[]> {
  const query = new URLSearchParams({
    tag_slug: tag,
    closed: "false",
    end_date_min: endsAfter.toISOString(),
    order: "endDate",
    ascending: "true",
    limit: String(limit),
  });
  const response = await fetch(`${GAMMA_API}/events?${query}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Polymarket Gamma API HTTP ${response.status}`);
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new Error("Polymarket Gamma API: unexpected response");
  return body.map(parseEvent).filter((e): e is GammaEvent => e !== null);
}

export interface LadderPoint {
  strikeUsd: number;
  /** Crowd probability that ETH settles above the strike (monotone-cleaned). */
  pAbove: number;
}

export interface PredictionMarketSignal {
  source: "polymarket";
  /** "ETH Up or Down" for the current hour: crowd probability the hour closes above its open. */
  upDown1h: { event: string; url: string; endsAt: string; minutesLeft: number; pUp: number } | null;
  /** "Ethereum above ___ on <date>" strike ladder resolving at least two hours out. */
  ladder: {
    event: string;
    url: string;
    resolvesAt: string;
    hoursAhead: number;
    /** Price with 50/50 crowd odds at resolution; null when 50% falls outside the listed strikes. */
    impliedMedianUsd: number | null;
    medianVsSpotPct: number | null;
    /** Crowd probability ETH settles above the current Chainlink price; null when spot is outside the strikes. */
    pAboveSpot: number | null;
    points: LadderPoint[];
  } | null;
  /** Polymarket settles on Binance ETH/USDT; the desk prices with Chainlink ETH/USD. */
  note: string;
}

const eventUrl = (slug: string) => `https://polymarket.com/event/${slug}`;
const round = (value: number, digits: number) => Number(value.toFixed(digits));

/** Linear interpolation of P(above x) on a monotone ladder; null outside the strikes. */
function pAboveAt(points: LadderPoint[], x: number): number | null {
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (x >= a.strikeUsd && x <= b.strikeUsd) {
      return a.pAbove + ((x - a.strikeUsd) / (b.strikeUsd - a.strikeUsd)) * (b.pAbove - a.pAbove);
    }
  }
  return null;
}

/** Strike where P(above) crosses 50%; null when the crossing is outside the strikes. */
function impliedMedian(points: LadderPoint[]): number | null {
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a.pAbove >= 0.5 && b.pAbove < 0.5) {
      return a.strikeUsd + ((a.pAbove - 0.5) / (a.pAbove - b.pAbove)) * (b.strikeUsd - a.strikeUsd);
    }
  }
  return null;
}

function ladderPoints(event: GammaEvent): LadderPoint[] {
  const raw = event.markets
    .map((m) => ({ strikeUsd: Number(m.groupItemTitle.replace(/[$,]/g, "")), pAbove: m.yes }))
    .filter((p) => Number.isFinite(p.strikeUsd) && p.strikeUsd > 0)
    .sort((a, b) => a.strikeUsd - b.strikeUsd);
  // Thin far strikes can quote above nearer ones; P(above) must not rise with the strike.
  let ceiling = 1;
  return raw.map((p) => {
    ceiling = Math.min(ceiling, p.pAbove);
    return { strikeUsd: p.strikeUsd, pAbove: round(ceiling, 4) };
  });
}

/** Live Polymarket read on ETH: current-hour up/down odds and the nearest strike ladder two or more hours out. */
export async function polymarketEth(spotUsd: number, now = new Date()): Promise<PredictionMarketSignal> {
  const [soon, ladders] = await Promise.all([
    openEvents("ethereum", now, 40),
    // Strike ladders across assets; ETH's are filtered by slug below.
    openEvents("multi-strikes", new Date(now.getTime() + 2 * 3600_000), 100),
  ]);

  let upDown1h: PredictionMarketSignal["upDown1h"] = null;
  const hourly = soon.find((e) => e.slug.startsWith("eth-updown-1h-"));
  const upMarket = hourly?.markets[0];
  if (hourly && upMarket) {
    const upIndex = upMarket.outcomes.findIndex((o) => o.toLowerCase() === "up");
    if (upIndex === 0 || upIndex === 1) {
      const pUp = upIndex === 0 ? upMarket.yes : 1 - upMarket.yes;
      upDown1h = {
        event: hourly.title,
        url: eventUrl(hourly.slug),
        endsAt: hourly.endDate,
        minutesLeft: Math.max(0, Math.round((Date.parse(hourly.endDate) - now.getTime()) / 60_000)),
        pUp: round(pUp, 4),
      };
    }
  }

  let ladder: PredictionMarketSignal["ladder"] = null;
  const ladderEvent = ladders.find((e) => e.slug.startsWith("ethereum-above-on-") && e.markets.length >= 3);
  if (ladderEvent) {
    const points = ladderPoints(ladderEvent);
    const median = impliedMedian(points);
    const pSpot = pAboveAt(points, spotUsd);
    ladder = {
      event: ladderEvent.title,
      url: eventUrl(ladderEvent.slug),
      resolvesAt: ladderEvent.endDate,
      hoursAhead: round((Date.parse(ladderEvent.endDate) - now.getTime()) / 3600_000, 1),
      impliedMedianUsd: median === null ? null : round(median, 2),
      medianVsSpotPct: median === null ? null : round(((median - spotUsd) / spotUsd) * 100, 3),
      pAboveSpot: pSpot === null ? null : round(pSpot, 4),
      points,
    };
  }

  return {
    source: "polymarket",
    upDown1h,
    ladder,
    note: "Polymarket settles on Binance ETH/USDT; spot here is Chainlink ETH/USD.",
  };
}

// ============ fomo (unofficial API) ============

export const FOMO_BOARDS = {
  trending: "/v2/leaderboard/tokens/trending",
  "most-held": "/v2/leaderboard/tokens/most-held",
  theses: "/v2/thesis",
  activity: "/v2/tokens/activity",
  traders: "/v2/leaderboard/24h",
} as const;
export type FomoBoard = keyof typeof FOMO_BOARDS;

export const isFomoBoard = (value: string): value is FomoBoard => Object.hasOwn(FOMO_BOARDS, value);

/** One fomo board as JSON, straight from fomoapi.io. The key stays in this process. */
export async function fomoBoard(board: FomoBoard, limit: number): Promise<unknown> {
  const key = setting("FOMO_API_KEY");
  if (!key) {
    throw new Error(
      `fomo needs FOMO_API_KEY: create a free key at https://fomoapi.io/dashboard (unofficial fomo.family API) and add FOMO_API_KEY=<key> to ${envFile()} yourself`,
    );
  }
  const response = await fetch(`${FOMO_API}${FOMO_BOARDS[board]}?limit=${limit}`, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) {
    const detail = (await response.text()).slice(0, 200).replace(/\s+/g, " ");
    throw new Error(`fomoapi.io ${FOMO_BOARDS[board]}: HTTP ${response.status} ${detail}`);
  }
  return response.json();
}
