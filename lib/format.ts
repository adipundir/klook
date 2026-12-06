import { formatUnits } from "viem";

export function shortHex(value: string, head = 6, tail = 4): string {
  return value.length <= head + tail + 2 ? value : `${value.slice(0, head)}…${value.slice(-tail)}`;
}

function grouped(value: number, maxFractionDigits: number, minFractionDigits = 0): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: maxFractionDigits, minimumFractionDigits: minFractionDigits });
}

/** USD with 8 decimals (1e8 = $1), as used by TradeGuard and Chainlink USD feeds. */
export function usd8(value: bigint, fractionDigits = 2): string {
  const n = Number(formatUnits(value, 8));
  return `$${grouped(n, fractionDigits, fractionDigits)}`;
}

export function tokenAmount(value: bigint, decimals: number, maxFractionDigits = 6): string {
  const n = Number(formatUnits(value, decimals));
  const digits = Math.abs(n) >= 1000 ? 2 : maxFractionDigits;
  return grouped(n, digits);
}

export function duration(seconds: number | bigint): string {
  let s = Math.max(0, Math.round(Number(seconds)));
  if (s < 60) return `${s}s`;
  const d = Math.floor(s / 86_400);
  s -= d * 86_400;
  const h = Math.floor(s / 3600);
  s -= h * 3600;
  const m = Math.floor(s / 60);
  const parts = [d && `${d}d`, h && `${h}h`, m && `${m}m`].filter(Boolean);
  return parts.slice(0, 2).join(" ");
}

export function ago(seconds: number | bigint): string {
  return `${duration(seconds)} ago`;
}

export function utc(unixSeconds: number | bigint): string {
  return new Date(Number(unixSeconds) * 1000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
}
