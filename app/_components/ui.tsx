import type { ReactNode } from "react";

export const container = "mx-auto w-full max-w-[1024px] px-5 sm:px-6";

const focusRing = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky";

export const buttonPrimary = `inline-flex h-12 items-center justify-center gap-2 rounded-full bg-coal px-6 text-[17px] font-medium tracking-[-0.01em] text-white transition-colors hover:bg-black ${focusRing}`;
export const buttonSecondary = `inline-flex h-12 items-center justify-center gap-2 rounded-full bg-sand px-6 text-[17px] font-medium tracking-[-0.01em] text-coal transition-colors hover:bg-[#ebe8e1] ${focusRing}`;
export const pillSmall = `inline-flex h-9 items-center justify-center gap-1.5 rounded-full px-4 text-[15px] font-medium tracking-[-0.01em] transition-colors ${focusRing}`;

export const h2Class = "font-display text-[34px] font-medium leading-[1.08] tracking-[-0.03em] text-ink sm:text-[46px]";

const chipTones = {
  good: "bg-[#e6f6ed] text-[#0e7444]",
  warn: "bg-[#fff3d4] text-[#8a5800]",
  bad: "bg-[#ffe8e3] text-[#b22e17]",
  muted: "bg-sand text-mute",
  info: "bg-[#e8f0ff] text-[#1f5bbf]",
  pq: "bg-[#f0eaff] text-[#6337d1]",
} as const;

export type Tone = keyof typeof chipTones;

export function Chip({ tone = "muted", children, title }: { tone?: Tone; children: ReactNode; title?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-semibold leading-none ${chipTones[tone]}`}
    >
      {children}
    </span>
  );
}

/** Opens in a new tab; screen readers hear that it does. */
export function ExtLink({ href, children, className = "" }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noreferrer" className={`rounded-sm ${focusRing} ${className}`}>
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function Skeleton({ className = "" }: { className?: string }) {
  return <div aria-hidden="true" className={`animate-pulse rounded-full bg-sand ${className}`} />;
}
