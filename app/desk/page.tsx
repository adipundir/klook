import type { Metadata } from "next";
import { Suspense } from "react";
import { LookupForm, SiteFooter, SiteHeader } from "../_components/site";
import { container } from "../_components/ui";
import { DeskResults, DeskResultsSkeleton } from "./desk-results";

export const metadata: Metadata = {
  title: "Look up a desk",
  description: "See a klook desk's limits, holdings and every trade, read from the chain.",
};

export default function DeskPage(props: PageProps<"/desk">) {
  return (
    <>
      <SiteHeader />
      <main className={`${container} flex-1 py-16 sm:py-20`}>
        <h1 className="font-display text-[40px] font-medium leading-[1.08] tracking-[-0.035em] text-ink sm:text-[52px]">
          Look up a desk.
        </h1>
        <Suspense
          fallback={
            <div className="mt-8 max-w-[560px]">
              <LookupForm />
            </div>
          }
        >
          <Lookup searchParams={props.searchParams} />
        </Suspense>
      </main>
      <SiteFooter />
    </>
  );
}

async function Lookup({ searchParams }: Pick<PageProps<"/desk">, "searchParams">) {
  const raw = (await searchParams).address;
  const address = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  return (
    <>
      <div className="mt-8 max-w-[560px]">
        <LookupForm defaultValue={address} autoFocus={!address} />
      </div>
      {address ? (
        <Suspense key={address} fallback={<DeskResultsSkeleton />}>
          <DeskResults address={address} />
        </Suspense>
      ) : null}
    </>
  );
}
