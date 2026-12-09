import { buttonClass } from "@clearshade/ui";
import type { Metadata } from "next";
import Link from "next/link";

import { SiteHeader } from "@/components/site-header";
import { CargoArt } from "@/components/cargo";

export const metadata: Metadata = { title: "Page not found" };

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader />

      <main className="mx-auto w-full max-w-[82rem] flex-1 px-5 pt-4 pb-12 sm:px-10">
        <div className="tile relative grid min-h-[30rem] content-center overflow-hidden px-6 py-14 sm:px-14">
          {/* A container being carried off: whatever was here has gone. */}
          <CargoArt kind="hook" className="absolute top-0 right-[7%] h-[25rem] w-auto max-lg:hidden" />
          <div className="relative grid max-w-[36rem] justify-items-start gap-5">
            <p className="type-figures font-medium text-muted">Error 404</p>
            <h1 className="type-display text-[clamp(2.5rem,6vw,4.25rem)]">This page does not exist</h1>
            <p className="text-[1.0625rem] text-muted">
              No page lives at this address. It may have been mistyped, or the page may have moved.
            </p>
            <div className="mt-1 flex flex-wrap gap-3">
              <Link href="/" className={buttonClass("primary", "lg")}>
                Go to the home page
              </Link>
              <Link href="/verify" className={buttonClass("secondary", "lg")}>
                Verify a title
              </Link>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
