import { io } from "next/cache";
import Link from "next/link";
import type { ReactNode } from "react";
import type { NetworkConfig } from "@/lib/deployments";
import { ago, duration, shortHex, tokenAmount, usd8, utc } from "@/lib/format";
import { lookupDesks, type DeskRecord, type DeskView, type RoleHolder, type TokenHolding } from "@/lib/lookup";
import { ArrowUpRightIcon, SwapIcon } from "../_components/art";
import { Chip, ExtLink, Skeleton, pillSmall, type Tone } from "../_components/ui";

const USD8_ONE = 100_000_000n;

const nowSeconds = () => BigInt(Math.floor(Date.now() / 1000));

export async function DeskResults({ address }: { address: string }) {
  // Chain reads and relative times belong to the request, never to a prerendered shell.
  await io();
  const result = await lookupDesks(address);

  if (!result.ok) {
    return (
      <div role="alert" className="mt-10 rounded-xl bg-[#fff3f0] p-6">
        <p className="text-[17px] font-semibold text-ink">Couldn&apos;t look that up.</p>
        <p className="mt-1 break-all text-[15px] text-[#b22e17]">{result.error}</p>
      </div>
    );
  }

  if (result.desks.length === 0) {
    return (
      <div className="mt-10 rounded-xl bg-cream p-10 text-center">
        <p className="font-display text-[28px] font-medium tracking-[-0.03em] text-ink">No desk here.</p>
        <p className="mt-2 break-all font-mono text-[13px] text-mute">{result.input}</p>
        <Link href="/#install" className={`${pillSmall} mt-6 bg-coal text-white hover:bg-black`}>
          Install the skill
        </Link>
      </div>
    );
  }

  const now = nowSeconds();
  return (
    <div className="mt-12 space-y-16">
      {result.desks.map((desk) => (
        <Desk key={desk.account} desk={desk} network={result.network} now={now} />
      ))}
    </div>
  );
}

function Panel({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-xl bg-cream p-6">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="text-[17px] font-semibold text-ink">{title}</h3>
        {aside ? <span className="text-[15px] font-medium text-mute">{aside}</span> : null}
      </div>
      {children}
    </section>
  );
}

function RoleTerm({ label, holders, network }: { label: string; holders: RoleHolder[]; network: NetworkConfig }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <dt>{label}</dt>
      {holders.map((h) => (
        <dd key={h.address} className="flex items-center gap-1.5">
          <ExtLink href={`${network.explorer}/address/${h.address}`} className="font-mono text-body hover:underline">
            {shortHex(h.address)}
          </ExtLink>
          <Chip tone={h.pqGate ? "pq" : "muted"} title={h.pqGate ? `PQGate · ${h.pqSubmissions} ML-DSA-44 signatures accepted` : undefined}>
            {h.pqGate ? "ML-DSA-44" : "ECDSA"}
          </Chip>
        </dd>
      ))}
    </div>
  );
}

function Desk({ desk, network, now }: { desk: DeskView; network: NetworkConfig; now: bigint }) {
  const accountUrl = `${network.explorer}/address/${desk.account}`;
  const holders = [desk.owner, desk.recovery, ...desk.broadcasters];
  const pq = holders.every((h) => h.pqGate) ? "Post-quantum" : holders.some((h) => h.pqGate) ? "Partly post-quantum" : null;
  return (
    <article aria-label={`Desk ${desk.account}`} className="space-y-6">
      <header className="flex flex-col gap-5 rounded-xl bg-cream p-6 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            {desk.tradeGuard ? <Chip tone="good">klook desk</Chip> : <Chip>Not a klook desk</Chip>}
            {pq ? <Chip tone="pq">{pq}</Chip> : null}
          </div>
          <ExtLink href={accountUrl} className="mt-3 block break-all font-mono text-[17px] font-medium text-ink hover:underline">
            {desk.account}
          </ExtLink>
          <dl className="mt-3 flex flex-wrap gap-x-5 gap-y-2 text-[14px] text-mute">
            <RoleTerm label="Owner" holders={[desk.owner]} network={network} />
            <RoleTerm label="Recovery" holders={[desk.recovery]} network={network} />
            <RoleTerm label="Broadcasters" holders={desk.broadcasters} network={network} />
          </dl>
        </div>
        <div className="flex shrink-0 gap-2">
          <ExtLink href={`https://bloxchain.app/workspace/${network.chainId}/${desk.account}`} className={`${pillSmall} bg-white text-coal hover:bg-sand`}>
            bloxchain.app <ArrowUpRightIcon className="size-4" />
          </ExtLink>
          <ExtLink href={`${accountUrl}#tokentxns`} className={`${pillSmall} bg-white text-coal hover:bg-sand`}>
            Basescan <ArrowUpRightIcon className="size-4" />
          </ExtLink>
        </div>
      </header>

      {desk.errors.length > 0 ? (
        <p role="status" className="rounded-xl bg-[#fff3d4] p-4 text-[14px] text-[#8a5800]">
          Partly unreadable: {desk.errors.join(" · ")}
        </p>
      ) : null}

      <Limits desk={desk} />

      <div className="grid gap-6 lg:grid-cols-[1fr_2fr]">
        <Holdings holdings={desk.holdings} />
        <Activity desk={desk} now={now} />
      </div>
    </article>
  );
}

function Limits({ desk }: { desk: DeskView }) {
  const l = desk.limits;
  if (!l) return null;
  const tiles = [
    { label: "Per trade", value: usd8(l.routineCapUsd8, 0) },
    { label: "Today", value: `${usd8(l.remainingTodayUsd8, 0)} left`, sub: `of ${usd8(l.dailyCapUsd8, 0)}` },
    { label: "Held trades", value: `≤ ${usd8(l.largeCapUsd8, 0)}`, sub: `${duration(desk.timeLockSec)} review` },
    { label: "Slippage", value: `${(l.maxSlippageBps / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}%`, sub: "vs Chainlink" },
  ];
  return (
    <dl className="grid grid-cols-2 gap-4 md:grid-cols-4">
      {tiles.map((t) => (
        <div key={t.label} className="rounded-xl bg-cream p-5">
          <dt className="text-[14px] font-medium text-mute">{t.label}</dt>
          <dd className="mt-1 font-display text-[26px] font-medium tracking-[-0.03em] text-ink">{t.value}</dd>
          {t.sub ? <dd className="text-[13px] text-mute">{t.sub}</dd> : null}
        </div>
      ))}
    </dl>
  );
}

const priceOf = (h: TokenHolding) => h.priceUsd8 ?? (h.stable ? USD8_ONE : null);

function Holdings({ holdings }: { holdings: TokenHolding[] }) {
  let total = 0n;
  for (const h of holdings) {
    const price = priceOf(h);
    if (price !== null) total += (h.balance * price) / 10n ** BigInt(h.decimals);
  }
  return (
    <Panel title="Holdings" aside={holdings.length ? usd8(total) : undefined}>
      {holdings.length === 0 ? (
        <p className="text-[15px] text-mute">None.</p>
      ) : (
        <ul>
          {holdings.map((h) => {
            const price = priceOf(h);
            return (
              <li key={h.address} className="flex items-center justify-between border-t border-line py-3 first:border-t-0">
                <span>
                  <span className="block text-[15px] font-semibold text-ink">{h.symbol}</span>
                  <span className="font-mono text-[13px] text-mute">{tokenAmount(h.balance, h.decimals, 4)}</span>
                </span>
                <span className="font-mono text-[15px] text-ink">
                  {price === null ? "–" : usd8((h.balance * price) / 10n ** BigInt(h.decimals))}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

function statusOf(r: DeskRecord, now: bigint): { label: string; tone: Tone; note?: string } {
  switch (r.status) {
    case "COMPLETED":
      return { label: r.kind === "routine" ? "Done" : r.kind === "large" ? "Approved" : "Sent", tone: "good" };
    case "PENDING":
      return {
        label: "Held",
        tone: "warn",
        note:
          r.releaseTime > now
            ? `${duration(r.releaseTime - now)} left to ${r.kind === "withdrawal" ? "veto" : "review"}`
            : "awaiting the owner",
      };
    case "CANCELLED":
      return { label: "Cancelled", tone: "muted" };
    case "FAILED":
      return { label: "Refused", tone: "bad" };
    default:
      return { label: r.status, tone: "muted" };
  }
}

function RecordTitle({ r }: { r: DeskRecord }) {
  if (r.kind === "withdrawal") {
    return (
      <>
        Withdraw{" "}
        <span className="font-mono font-medium">
          {tokenAmount(r.token.amount, r.token.decimals, 4)} {r.token.symbol}
        </span>
        <span className="text-mute"> → </span>
        <span className="font-mono font-medium">{shortHex(r.to)}</span>
      </>
    );
  }
  return (
    <>
      {r.side === "buy" ? "Buy" : "Sell"}{" "}
      <span className="font-mono font-medium">
        {tokenAmount(r.tokenIn.amount, r.tokenIn.decimals, 4)} {r.tokenIn.symbol}
      </span>
      <span className="text-mute"> → ≥ </span>
      <span className="font-mono font-medium">
        {tokenAmount(r.tokenOut.minAmount, r.tokenOut.decimals, 4)} {r.tokenOut.symbol}
      </span>
    </>
  );
}

function Activity({ desk, now }: { desk: DeskView; now: bigint }) {
  return (
    <Panel title="Activity" aside={desk.activity.length ? `${desk.activity.length}` : undefined}>
      {desk.activity.length === 0 ? (
        <p className="text-[15px] text-mute">None yet.</p>
      ) : (
        <ul>
          {desk.activity.map((r) => {
            const s = statusOf(r, now);
            const tint = r.kind === "withdrawal" ? "bg-sun" : r.side === "buy" ? "bg-leaf" : "bg-sky";
            return (
              <li key={r.txId.toString()} className="flex items-center gap-4 border-t border-line py-3.5 first:border-t-0">
                <span className={`grid size-9 shrink-0 place-items-center rounded-full text-[17px] text-white ${tint}`}>
                  {r.kind === "withdrawal" ? <ArrowUpRightIcon /> : <SwapIcon />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[15px] font-semibold text-ink">
                    <RecordTitle r={r} />
                  </span>
                  <span className="text-[13px] text-mute">
                    #{r.txId.toString()} · {r.kind}
                    {r.kind !== "withdrawal" && r.routed ? " · Uniswap route" : ""} ·{" "}
                    <time dateTime={new Date(Number(r.requestedAt) * 1000).toISOString()} title={utc(r.requestedAt)}>
                      {now >= r.requestedAt ? ago(now - r.requestedAt) : utc(r.requestedAt)}
                    </time>
                    {s.note ? ` · ${s.note}` : ""}
                  </span>
                </span>
                <Chip tone={s.tone} title={r.status}>
                  {s.label}
                </Chip>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-3 text-[13px] text-mute">Read from Bloxchain records.</p>
    </Panel>
  );
}

export function DeskResultsSkeleton() {
  return (
    <div className="mt-12 space-y-6" aria-busy="true">
      <p role="status" className="sr-only">
        Reading the desk from Base Sepolia
      </p>
      <div className="space-y-3 rounded-xl bg-cream p-6">
        <Skeleton className="h-6 w-28" />
        <Skeleton className="h-5 w-full max-w-md" />
      </div>
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-3 rounded-xl bg-cream p-5">
            <Skeleton className="h-3.5 w-16" />
            <Skeleton className="h-6 w-20" />
          </div>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-[1fr_2fr]">
        {[3, 4].map((rows) => (
          <div key={rows} className="space-y-4 rounded-xl bg-cream p-6">
            {Array.from({ length: rows }, (_, i) => (
              <Skeleton key={i} className="h-5" />
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
