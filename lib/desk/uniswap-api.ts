/**
 * Uniswap Trading API (https://developers.uniswap.org): routes for routine trades.
 *
 * The desk asks for a route with `swapSource: UNIVERSAL_ROUTER`: the calldata swaps whatever the Universal Router holds
 * when it runs and pays the swapper (the desk account). TradeGuard funds the router and runs that calldata in one call,
 * then checks the outcome on-chain, so a wrong or malicious route can only revert.
 */
import { decodeFunctionData, getAddress, type Address, type Hex } from "viem";
import { universalRouterAbi } from "../abis";
import { envFile, setting } from "./env";

const TRADE_API = "https://trade-api.gateway.uniswap.org/v1";
const TIMEOUT_MS = 20_000;
/** Attribution only (never changes a response): this traffic comes from an autonomous agent. */
const AGENT_INFO = JSON.stringify({ decision_origin: "autonomous", integration_name: "klook-desk", version: "0.1.0" });

export interface ApiRoute {
  requestId: string;
  /** Universal Router the calldata targets. */
  to: Address;
  commands: Hex;
  inputs: readonly Hex[];
  deadline: bigint;
  /** The API's quoted output for the full input. */
  quotedOut: bigint;
  /** Pools the route crosses, e.g. "v3 0.05%". */
  label: string;
}

export class UniswapApiError extends Error {}

export function uniswapApiKey(): string | null {
  return setting("UNISWAP_API_KEY")?.trim() || null;
}

export const missingKeyMessage = () =>
  `the Uniswap API needs UNISWAP_API_KEY: create a free key at https://developers.uniswap.org/dashboard and add UNISWAP_API_KEY=<key> to ${envFile()} yourself`;

/** One field of an untrusted JSON object, still `unknown`: callers check the type they use. */
const field = (obj: unknown, key: string): unknown => (obj !== null && typeof obj === "object" ? Reflect.get(obj, key) : undefined);

function text(obj: unknown, key: string, what: string): string {
  const value = field(obj, key);
  if (typeof value !== "string" || value === "") throw new UniswapApiError(`Uniswap API: ${what} has no ${key}`);
  return value;
}

async function post(path: string, body: object, key: string): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(`${TRADE_API}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-api-key": key, "x-agent-info": AGENT_INFO },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    throw new UniswapApiError(`Uniswap API ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const raw = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(raw);
  } catch {
    // Non-JSON error bodies are reported raw below.
  }
  if (!response.ok) {
    const detail = field(json, "detail") ?? field(json, "errorCode") ?? raw.slice(0, 200).replace(/\s+/g, " ");
    throw new UniswapApiError(`Uniswap API ${path}: HTTP ${response.status} ${String(detail)}`);
  }
  return json;
}

/** "v3 0.05% → v4 0.3%" for each split of the route. */
function describeRoute(route: unknown): string {
  if (!Array.isArray(route)) return "route";
  return route
    .map((leg: unknown) =>
      Array.isArray(leg)
        ? leg
            .map((pool: unknown) => {
              const type = String(field(pool, "type") ?? "pool").replace(/-pool$/, "");
              const fee = Number(field(pool, "fee"));
              return Number.isFinite(fee) && fee > 0 ? `${type} ${fee / 10_000}%` : type;
            })
            .join(" → ")
        : "leg",
    )
    .join(" + ");
}

/**
 * Exact-input route paid out of the Universal Router's balance (`swapSource: UNIVERSAL_ROUTER`, `enforceExactIn`),
 * output to `swapper`. Quote first (route, output), then /swap for the calldata, decoded into `execute`'s arguments.
 */
export async function uniswapRoute(opts: {
  chainId: number;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  swapper: Address;
  slippageBps: number;
}): Promise<ApiRoute> {
  const key = uniswapApiKey();
  if (!key) throw new UniswapApiError(missingKeyMessage());
  const source = { swapSource: "UNIVERSAL_ROUTER", enforceExactIn: true };
  const quoted = await post(
    "/quote",
    {
      type: "EXACT_INPUT",
      amount: opts.amountIn.toString(),
      tokenInChainId: opts.chainId,
      tokenOutChainId: opts.chainId,
      tokenIn: opts.tokenIn,
      tokenOut: opts.tokenOut,
      swapper: opts.swapper,
      slippageTolerance: opts.slippageBps / 100,
      routingPreference: "BEST_PRICE",
      protocols: ["V2", "V3", "V4"],
      ...source,
    },
    key,
  );
  const routing = field(quoted, "routing");
  if (routing !== "CLASSIC") throw new UniswapApiError(`Uniswap API: expected a CLASSIC route, got ${String(routing)}`);
  const quote = field(quoted, "quote");
  const requestId = String(field(quoted, "requestId") ?? field(quote, "requestId") ?? "");
  const quotedOut = BigInt(text(field(quote, "output"), "amount", "quote.output"));

  const swap = field(await post("/swap", { quote, ...source }, key), "swap");
  const to = getAddress(text(swap, "to", "swap"));
  const value = field(swap, "value");
  if (value !== undefined && BigInt(String(value)) !== 0n) throw new UniswapApiError(`Uniswap API: swap carries value ${String(value)}`);
  const decoded = decodeFunctionData({ abi: universalRouterAbi, data: text(swap, "data", "swap") as Hex });
  if (decoded.functionName !== "execute" || decoded.args.length !== 3) {
    throw new UniswapApiError("Uniswap API: calldata is not execute(commands, inputs, deadline)");
  }
  const [commands, inputs, deadline] = decoded.args;
  return { requestId, to, commands, inputs, deadline, quotedOut, label: describeRoute(field(quote, "route")) };
}
