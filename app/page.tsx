import Link from "next/link";
import type { ReactNode } from "react";
import {
  ArrowRightIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ClockIcon,
  CrossIcon,
  EyeIcon,
  HeroArtLeft,
  HeroArtRight,
  Logo,
  SearchIcon,
  SwapIcon,
  TerminalIcon,
} from "./_components/art";
import { CopyBlock } from "./_components/copy-block";
import { DEMO_ACCOUNT, LookupForm, REPO_URL, SiteFooter, SiteHeader } from "./_components/site";
import { Chip, ExtLink, buttonPrimary, buttonSecondary, container, h2Class, type Tone } from "./_components/ui";

const tx = (hash: string) => `https://sepolia.basescan.org/tx/${hash}`;

const proof: { label: string; tone: Tone; ok: boolean; hash: string }[] = [
  { label: "$5 trade", tone: "good", ok: true, hash: "0x36347502ccaf536211d533a98e0b1b1842fdfaf3fde0b5d16d86856e7ae7824b" },
  { label: "Owner approves $120 early", tone: "good", ok: true, hash: "0xe7ccc3df1fd943a3c58e8bff5ceaff65f3f5ec1b8140f57e2ea047591793ce53" },
  { label: "Owner cancels $60", tone: "muted", ok: true, hash: "0xd52a88830d307f294b791a996a089ab16a9c3bf70f12c617f798c4ffec6a0918" },
  { label: "Recovery vetoes $40", tone: "muted", ok: true, hash: "0xba372e46a6cab9de0dc09283382de0e05047e32ea290ea3e2cd521b88045952d" },
  { label: "Withdrawal held 24h", tone: "warn", ok: true, hash: "0xed115884ff7066e77025a1a83e2f8b339ba5ca96e8a2b1b738733fe431476206" },
  { label: "Ownership handed to a PQ key", tone: "pq", ok: true, hash: "0x2ef76bde3750b9e174350db2b63ec17de8d19888908669bfafffe314c253fcf3" },
  { label: "Agent skips the gate", tone: "bad", ok: false, hash: "0x89c740fd8a9a9eb6f1a798991bef20598915121b8b6d9b48629cbc5ad54e2130" },
  { label: "Drain attempt", tone: "bad", ok: false, hash: "0x3ba599f44abc5a84126b9cac4455c3edb241050be2afe08db36760727c0bc42b" },
  { label: "10× oversize", tone: "bad", ok: false, hash: "0xdca1a3c6260b87c13a3c545dc9b20a25c203903928453e860cd9f6950858c19b" },
  { label: "Forged sentinel key", tone: "bad", ok: false, hash: "0x7f50bcbb0a8d107681d2ead822637639466135c6bb3ca03519a3b58f8ffa78a9" },
  { label: "Old setup key", tone: "bad", ok: false, hash: "0xaf3ddbf744d67ad3e486044df086ebd03d0f0b16f9dd12f65ddb84dc3fe775b7" },
  { label: "Forged owner key", tone: "bad", ok: false, hash: "0xb8886929fd050b183e390cb65ba8c18975587ff35adf216e5a4d21582577f1e4" },
];

const reads = [
  { name: "Polymarket", role: "Odds", href: "https://polymarket.com", emoji: "🔮", tint: "bg-[#e8efff]" },
  { name: "fomo", role: "Social flow", href: "https://fomo.family", emoji: "🔥", tint: "bg-[#fff0e3]" },
  { name: "Chainlink", role: "Prices", href: "https://data.chain.link", emoji: "🔗", tint: "bg-[#e9edfb]" },
  { name: "The web", role: "News", href: null, emoji: "📰", tint: "bg-sand" },
] as const;

const acts = [
  { name: "Uniswap", role: "API routes", href: "https://developers.uniswap.org", emoji: "🦄", tint: "bg-[#ffe9f3]" },
  { name: "Bloxchain", role: "Guardrails", href: "https://bloxchain.app", emoji: "🛡️", tint: "bg-[#e6f6ed]" },
] as const;

const demoTrades: { id: number; label: string; status: string; tone: Tone }[] = [
  { id: 13, label: "Buy $250", status: "Refused", tone: "bad" },
  { id: 12, label: "Withdraw $10", status: "Held", tone: "warn" },
  { id: 11, label: "Buy $40", status: "Cancelled", tone: "muted" },
  { id: 9, label: "Buy $120", status: "Approved", tone: "good" },
  { id: 8, label: "Buy $5", status: "Done", tone: "good" },
];

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main className="flex-1">
        <Hero />
        <Features />
        <Signals />
        <Lookup />
        <Proof />
        <Install />
      </main>
      <SiteFooter />
    </>
  );
}

function Hero() {
  return (
    <section className="relative overflow-hidden">
      <HeroArtLeft className="pointer-events-none absolute top-10 hidden lg:-left-6 lg:block lg:w-[270px] xl:left-0 xl:w-[330px] 2xl:left-[4%] 2xl:w-[400px]" />
      <HeroArtRight className="pointer-events-none absolute top-10 hidden lg:-right-6 lg:block lg:w-[270px] xl:right-0 xl:w-[330px] 2xl:right-[4%] 2xl:w-[400px]" />
      <div className={`${container} relative flex flex-col items-center py-24 text-center sm:py-32`}>
        <h1 className="font-display text-[46px] font-medium leading-[1.06] tracking-[-0.035em] text-ink sm:text-[56px] xl:text-[70px]">
          Your Claude trades.
          <br />
          The chain decides.
        </h1>
        <p className="mt-5 max-w-[400px] text-[17px] font-medium leading-[26px] tracking-[-0.01em] text-body">
          An autonomous trading agent for your own Claude, held to on-chain limits.
        </p>
        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <a href="#install" className={buttonPrimary}>
            <TerminalIcon className="size-5" />
            Install the skill
          </a>
          <Link href="/desk" className={buttonSecondary}>
            <SearchIcon className="size-5" />
            Look up a desk
          </Link>
        </div>
      </div>
    </section>
  );
}

function Feature({ title, text, className = "", children }: { title: string; text: string; className?: string; children: ReactNode }) {
  return (
    <div className={`flex flex-col overflow-hidden rounded-xl bg-cream ${className}`}>
      <div className="flex min-h-[170px] flex-1 items-center justify-center px-6 pt-6">{children}</div>
      <div className="px-6 pb-6 pt-5">
        <h3 className="text-[17px] font-semibold tracking-[-0.01em] text-ink">{title}</h3>
        <p className="mt-1 text-[15px] leading-6 text-mute">{text}</p>
      </div>
    </div>
  );
}

function Features() {
  const moves = [
    { icon: <EyeIcon />, tint: "bg-leaf", name: "Read", note: "Odds, prices, news" },
    { icon: <SwapIcon />, tint: "bg-sky", name: "Swap", note: "Up to $25, routed by Uniswap" },
    { icon: <ClockIcon />, tint: "bg-sun", name: "Ask", note: "Up to $500, you approve" },
    { icon: <CrossIcon />, tint: "bg-tomato", name: "Withdraw", note: "Never", tag: "Reverts" },
  ];
  return (
    <section className={`${container} pb-28`}>
      <div className="grid gap-6 md:grid-cols-3 md:grid-rows-2">
        <Feature title="Narrow" text="It can read, swap and ask. Nothing else." className="md:row-span-2">
          <ul className="-mr-12 w-full self-center rounded-l-[26px] bg-black p-1">
            {moves.map((m) => (
              <li key={m.name} className="mb-1 flex items-start gap-3 rounded-l-[22px] bg-[#1b1b1b] px-4 py-3.5 last:mb-0">
                <span className={`mt-0.5 grid size-9 shrink-0 place-items-center rounded-full text-[18px] text-white ${m.tint}`}>
                  {m.icon}
                </span>
                <span>
                  <span className="flex items-center gap-2 text-[17px] font-semibold text-white">
                    {m.name}
                    {m.tag ? <span className="rounded-md border border-white/25 px-1.5 py-0.5 text-[11px] font-medium text-white/70">{m.tag}</span> : null}
                  </span>
                  <span className="text-[14px] text-white/55">{m.note}</span>
                </span>
              </li>
            ))}
          </ul>
        </Feature>

        <Feature title="Capped" text="$25 a trade. $100 a day.">
          <div className="rounded-full p-[5px] ring-[3px] ring-[#c6eed7]">
            <div className="rounded-full p-[5px] ring-[3px] ring-[#86dcae]">
              <div className="flex items-center gap-2 rounded-full bg-leaf px-6 py-3 text-[20px] font-semibold text-white">
                <CheckIcon className="size-6" />
                Within limits
              </div>
            </div>
          </div>
        </Feature>

        <Feature title="Reviewable" text="Big trades and withdrawals wait 24h.">
          <ol className="w-full rounded-2xl bg-white px-4 py-2 shadow-[0_1px_3px_rgba(0,0,0,0.06)]">
            {[
              { label: "Requested", icon: <CheckIcon className="size-3.5" />, tint: "bg-sky" },
              { label: "Held for you", icon: <ClockIcon className="size-3.5" />, tint: "bg-sun" },
              { label: "Approved", icon: <CheckIcon className="size-3.5" />, tint: "bg-sky" },
            ].map((step, i) => (
              <li key={step.label} className={`flex items-center gap-3 py-2 ${i ? "border-t border-line" : ""}`}>
                <span className={`grid size-5 place-items-center rounded-full text-white ${step.tint}`}>{step.icon}</span>
                <span className="text-[15px] font-medium text-sky">{step.label}</span>
              </li>
            ))}
          </ol>
        </Feature>

        <Feature title="Post-quantum" text="Every key that governs your funds is ML-DSA-44.">
          <ul className="w-full rounded-2xl bg-white px-4 py-2 shadow-[0_1px_3px_rgba(0,0,0,0.06)]">
            {["Owner", "Recovery", "Sentinel"].map((role, i) => (
              <li key={role} className={`flex items-center justify-between py-2 ${i ? "border-t border-line" : ""}`}>
                <span className="text-[15px] font-medium text-ink">{role}</span>
                <span className="flex items-center gap-1 rounded-full bg-[#f0eaff] px-2.5 py-1 text-[13px] font-semibold text-plum">
                  <CheckIcon className="size-3.5" />
                  ML-DSA-44
                </span>
              </li>
            ))}
          </ul>
        </Feature>

        <Feature title="Accountable" text="Its reasoning is hashed into every trade.">
          <div className="flex flex-col items-center gap-2">
            <code className="whitespace-nowrap rounded-xl bg-white px-3 py-2 font-mono text-[12px] text-body shadow-[0_1px_3px_rgba(0,0,0,0.06)]">
              keccak256(thesis, sources, signals)
            </code>
            <ArrowRightIcon className="size-5 rotate-90 text-mute" />
            <Chip tone="info">on-chain</Chip>
          </div>
        </Feature>
      </div>
    </section>
  );
}

function Platform({ p }: { p: { name: string; role: string; href: string | null; emoji: string; tint: string } }) {
  const body = (
    <>
      <span className={`grid size-[72px] place-items-center rounded-full text-[32px] transition-transform group-hover:-translate-y-1 ${p.tint}`}>
        {p.emoji}
      </span>
      <span className="mt-3 text-[15px] font-semibold text-ink">{p.name}</span>
      <span className="text-[13px] text-mute">{p.role}</span>
    </>
  );
  return p.href ? (
    <ExtLink href={p.href} className="group flex w-24 flex-col items-center">
      {body}
    </ExtLink>
  ) : (
    <div className="group flex w-24 flex-col items-center">{body}</div>
  );
}

function Signals() {
  return (
    <section className="bg-cream py-24">
      <div className={container}>
        <h2 className={`${h2Class} text-center`}>Reads the room.</h2>
        <div className="mt-14 flex flex-col items-center justify-center gap-10 md:flex-row md:gap-6">
          <div className="flex flex-wrap justify-center gap-4">
            {reads.map((p) => (
              <Platform key={p.name} p={p} />
            ))}
          </div>
          <ArrowRightIcon className="size-7 shrink-0 rotate-90 text-mute md:rotate-0" />
          <div className="flex flex-wrap justify-center gap-4">
            {acts.map((p) => (
              <Platform key={p.name} p={p} />
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

function Lookup() {
  return (
    <section id="lookup" className={`${container} grid items-center gap-14 py-28 md:grid-cols-2`}>
      <div>
        <p className="text-sm font-semibold text-leaf">Look up</p>
        <h2 className={`${h2Class} mt-2`}>Watch any desk.</h2>
        <p className="mt-4 text-[17px] font-medium text-body">Paste a wallet or desk address.</p>
        <div className="mt-7">
          <LookupForm />
        </div>
        <ul className="mt-7 space-y-2.5 text-[17px] font-medium text-leaf">
          {["Every trade it asked for", "Held and refused ones too", "Read from the chain"].map((item) => (
            <li key={item} className="flex items-center gap-2.5">
              <CheckIcon className="size-5" />
              {item}
            </li>
          ))}
        </ul>
      </div>
      <div className="flex justify-center rounded-xl bg-cream px-6 pt-10">
        <div className="w-full max-w-[300px] rounded-t-[44px] border-x-[10px] border-t-[10px] border-[#1d1d1d] bg-white px-5 pb-6 pt-5">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2">
              <Logo className="size-7" />
              <span className="font-semibold text-ink">Demo desk</span>
            </span>
            <Chip tone="pq">PQ</Chip>
          </div>
          <ul className="mt-5">
            {demoTrades.map((t) => (
              <li key={t.id} className="flex items-center justify-between border-t border-line py-3">
                <span>
                  <span className="block text-[15px] font-semibold text-ink">{t.label}</span>
                  <span className="text-[13px] text-mute">#{t.id}</span>
                </span>
                <Chip tone={t.tone}>{t.status}</Chip>
              </li>
            ))}
          </ul>
          <Link
            href={`/desk?address=${DEMO_ACCOUNT}`}
            className="mt-2 inline-flex items-center gap-1 rounded-sm text-[15px] font-semibold text-sky hover:underline focus-visible:outline-2 focus-visible:outline-sky"
          >
            Open <ArrowRightIcon className="size-4" />
          </Link>
        </div>
      </div>
    </section>
  );
}

function Proof() {
  return (
    <section className="bg-cream py-24">
      <div className={container}>
        <h2 className={`${h2Class} text-center`}>Live on Base Sepolia.</h2>
        <ul className="mx-auto mt-12 grid max-w-[860px] gap-3 sm:grid-cols-2">
          {proof.map((p) => (
            <li key={p.hash}>
              <ExtLink
                href={tx(p.hash)}
                className="flex items-center justify-between gap-3 rounded-2xl bg-white px-5 py-4 shadow-[0_1px_3px_rgba(0,0,0,0.05)] transition-shadow hover:shadow-[0_4px_14px_rgba(0,0,0,0.08)]"
              >
                <span className="flex items-center gap-3 text-[16px] font-semibold text-ink">
                  <Chip tone={p.tone}>{p.ok ? <CheckIcon className="size-3.5" /> : <CrossIcon className="size-3.5" />}</Chip>
                  {p.label}
                </span>
                <ArrowUpRightIcon className="size-4 text-mute" />
              </ExtLink>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Install() {
  return (
    <section id="install" className={`${container} scroll-mt-24 py-28`}>
      <div className="mx-auto max-w-[720px] text-center">
        <h2 className={h2Class}>Install the skill.</h2>
        <p className="mt-4 text-[17px] font-medium text-body">
          Then tell Claude: <span className="text-ink">&ldquo;set up my klook desk&rdquo;</span>.
        </p>
      </div>
      <div className="mx-auto mt-10 max-w-[760px]">
        <CopyBlock lines={["claude plugin install klook-desk --marketplace adipundir/klook"]} />
        <p className="mt-4 text-center text-[14px] text-mute">
          Needs Claude Code and Node 22. No package to install.{" "}
          <ExtLink href={REPO_URL} className="font-medium text-body hover:text-ink">
            Source
          </ExtLink>
        </p>
      </div>
    </section>
  );
}
