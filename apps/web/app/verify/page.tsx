import { PrivacyLabel } from "@clearshade/ui";
import type { Metadata } from "next";

import { SiteHeader } from "@/components/site-header";
import { CargoArt } from "@/components/cargo";

import { RegistryPanel } from "./registry-panel";
import { TitleSearch } from "./title-search";

export const metadata: Metadata = { title: "Verify a title" };

/** Public page: no sign-in, no cookie. Everything it shows is read from Cardano, not from the platform. */
export default function VerifyPage() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader current="verify" />

      <main className="mx-auto grid w-full max-w-[82rem] flex-1 content-start gap-6 px-5 pt-4 pb-12 sm:px-10">
        <div className="tile relative grid min-h-[27rem] content-center overflow-hidden px-6 py-12 sm:px-14">
          <CargoArt
            kind="issue"
            className="absolute top-1/2 right-[1%] w-[33rem] -translate-y-1/2 max-lg:hidden"
          />
          <div className="relative grid max-w-[38rem] justify-items-start gap-5">
            <PrivacyLabel kind="public-cardano" />
            <h1 className="type-display text-[clamp(2.5rem,6vw,4.25rem)]">Verify a title</h1>
            <p className="text-[1.0625rem] text-muted">
              Check a title without an account: which carrier issued it, who holds it, and whether it is
              pledged or listed for sale. The answer is read from the Cardano test network, not from
              ClearShade&rsquo;s records.
            </p>
            <div className="panel w-full p-5">
              <TitleSearch />
            </div>
          </div>
        </div>

        <RegistryPanel />
      </main>
    </div>
  );
}
