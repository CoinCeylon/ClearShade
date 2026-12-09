import type { Metadata } from "next";
import { Suspense } from "react";

import { SettlementCard, TitlesCard } from "@/components/illustrations";
import { SiteHeader } from "@/components/site-header";
import { OrbitRings, SpiralTop } from "@/components/spiral";

import { SignInPanel } from "./sign-in-panel";

export const metadata: Metadata = { title: "Sign in" };

export default function SignInPage() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader current="sign-in" />

      <main className="mx-auto grid w-full max-w-[82rem] flex-1 gap-10 px-5 pt-4 pb-12 sm:px-10 lg:grid-cols-[minmax(0,27rem)_minmax(0,1fr)] lg:gap-16">
        <div className="grid content-center gap-8">
          <div className="grid gap-3">
            <h1 className="type-display text-[clamp(2.5rem,5vw,3.5rem)]">Welcome back</h1>
            <p className="text-[1.0625rem] text-muted">
              Sign in to your organisation&rsquo;s portal: carrier, exporter, importer or consortium admin.
            </p>
          </div>

          {/* The panel reads `?next=` from the address, which is only known in the browser. */}
          <Suspense>
            <SignInPanel />
          </Suspense>
        </div>

        {/* A picture beside the form on wide screens. It says nothing the page does not say in words. */}
        <div aria-hidden className="tile relative min-h-[34rem] overflow-hidden max-lg:hidden">
          <OrbitRings className="top-[12%]" />
          <SpiralTop className="absolute top-[26%] left-1/2 w-[46rem] -translate-x-1/2" />
          <p className="type-display absolute inset-x-10 top-10 max-w-[12ch] text-[2.75rem]">
            One cargo, pledged once.
          </p>
          <TitlesCard className="top-[38%] right-[6%] rotate-6" />
          <SettlementCard className="bottom-[9%] left-[7%] -rotate-6" />
        </div>
      </main>
    </div>
  );
}
