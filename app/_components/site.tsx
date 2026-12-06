import Link from "next/link";
import { Logo, SearchIcon } from "./art";
import { ExtLink, container, pillSmall } from "./ui";

export const REPO_URL = process.env.NEXT_PUBLIC_REPO_URL ?? "https://github.com/adipundir/klook";
export const DEMO_ACCOUNT = "0x9Dc89BCA4e3Ab15cfb175fBB02362E6d10dEaf7d";

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 bg-white/85 backdrop-blur">
      <div className={`${container} flex h-[72px] items-center justify-between gap-4 border-b border-line`}>
        <Link href="/" className="flex items-center gap-2 rounded-md focus-visible:outline-2 focus-visible:outline-sky">
          <Logo className="size-7" />
          <span className="font-display text-[19px] font-semibold tracking-[-0.03em] text-ink">klook</span>
        </Link>
        <nav aria-label="Main" className="flex items-center gap-2">
          <ExtLink href={REPO_URL} className="mr-2 hidden text-[15px] font-medium text-body hover:text-ink sm:inline">
            GitHub
          </ExtLink>
          <Link href="/desk" className={`${pillSmall} bg-sand text-coal hover:bg-[#ebe8e1]`}>
            Look up
          </Link>
          <Link href="/#install" className={`${pillSmall} bg-coal text-white hover:bg-black`}>
            Install
          </Link>
        </nav>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-auto">
      <div className={`${container} flex flex-col gap-4 border-t border-line py-10 text-[15px] sm:flex-row sm:items-center sm:justify-between`}>
        <div className="flex items-center gap-2 text-mute">
          <Logo className="size-5" />
          <span>Built for ETHGlobal Agentic Markets · Base Sepolia testnet</span>
        </div>
        <div className="flex gap-5 font-medium text-body">
          <ExtLink href={REPO_URL} className="hover:text-ink">
            GitHub
          </ExtLink>
          <ExtLink href={`${REPO_URL}/blob/main/FEEDBACK.md`} className="hover:text-ink">
            Feedback
          </ExtLink>
        </div>
      </div>
    </footer>
  );
}

/** Plain GET form to /desk, so it works without JavaScript. */
export function LookupForm({ defaultValue = "", autoFocus = false }: { defaultValue?: string; autoFocus?: boolean }) {
  return (
    <form action="/desk" method="get" role="search" className="w-full">
      <label htmlFor="desk-address" className="sr-only">
        Wallet or desk address
      </label>
      <div className="flex w-full items-center gap-2 rounded-full bg-sand p-1.5 focus-within:ring-2 focus-within:ring-sky/40">
        <SearchIcon className="ml-3 size-5 shrink-0 text-mute" />
        <input
          id="desk-address"
          name="address"
          type="text"
          inputMode="text"
          autoComplete="off"
          spellCheck={false}
          autoFocus={autoFocus}
          defaultValue={defaultValue}
          placeholder="0x… wallet or desk"
          required
          className="min-w-0 flex-1 bg-transparent py-2 font-mono text-[15px] text-ink outline-none placeholder:font-sans placeholder:text-mute"
        />
        <button type="submit" className={`${pillSmall} h-10 bg-coal px-5 text-white hover:bg-black`}>
          Look up
        </button>
      </div>
    </form>
  );
}
