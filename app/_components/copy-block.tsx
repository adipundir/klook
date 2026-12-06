"use client";

import { useState } from "react";

/** Shell commands on a dark card with a copy button. */
export function CopyBlock({ lines }: { lines: string[] }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="flex items-center gap-4 rounded-3xl bg-coal py-4 pl-6 pr-4 sm:pl-8">
      <pre className="min-w-0 flex-1 overflow-x-auto py-2 font-mono text-[14px] leading-7 text-[#ecebe7] sm:text-[15px]">
        {lines.map((line) => (
          <code key={line} className="block">
            <span aria-hidden="true" className="select-none text-[#7d7b77]">
              ${" "}
            </span>
            {line}
          </code>
        ))}
      </pre>
      <button
        type="button"
        onClick={copy}
        className="inline-flex h-9 shrink-0 items-center rounded-full bg-white/10 px-4 text-[14px] font-medium text-white transition-colors hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
      >
        {copied ? "Copied" : "Copy"}
      </button>
      <span className="sr-only" aria-live="polite">
        {copied ? "Copied to clipboard" : ""}
      </span>
    </div>
  );
}
