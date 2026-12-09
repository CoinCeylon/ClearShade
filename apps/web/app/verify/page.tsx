import { Notice, PrivacyLabel } from "@clearshade/ui";
import type { Metadata } from "next";

import { SiteHeader } from "@/components/site-header";
import { SpiralTop } from "@/components/spiral";

export const metadata: Metadata = { title: "Verify a title" };

/** Public page, no sign-in. A placeholder until the verify logic (#18) replaces the body. */
export default function VerifyPage() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader current="verify" />

      <main className="mx-auto w-full max-w-[82rem] flex-1 px-5 pt-4 pb-12 sm:px-10">
        <div className="tile relative grid min-h-[30rem] content-center overflow-hidden px-6 py-14 sm:px-14">
          <SpiralTop className="absolute top-1/2 -right-56 w-[44rem] -translate-y-1/2 max-lg:hidden" />
          <div className="relative grid max-w-[36rem] justify-items-start gap-5">
            <PrivacyLabel kind="public-cardano" />
            <h1 className="type-display text-[clamp(2.5rem,6vw,4.25rem)]">Verify a title</h1>
            <p className="text-[1.0625rem] text-muted">
              Anyone will be able to check a title here without an account: who issued it, whether it is
              pledged, and whether a PDF matches it. The page reads the Cardano test network straight from
              your browser, and a PDF you check never leaves your device.
            </p>
            <Notice className="bg-surface">This check is being built and is not available yet.</Notice>
          </div>
        </div>
      </main>
    </div>
  );
}
