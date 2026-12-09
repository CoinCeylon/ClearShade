import type { Metadata } from "next";
import Link from "next/link";

import { SeaPage } from "@/components/sea-page";
import { Wordmark } from "@/components/wordmark";

export const metadata: Metadata = { title: "Page not found" };

const link =
  "inline-flex h-10 items-center rounded-control px-4 transition-[filter,background-color,border-color]";

export default function NotFound() {
  return (
    <SeaPage
      ship={false}
      header={
        <Link href="/" className="rounded-control" aria-label="ClearShade, home">
          <Wordmark />
        </Link>
      }
    >
      <div className="grid justify-items-start gap-4">
        <p className="type-figures text-mist">Error 404</p>
        <h1 className="type-hull text-[clamp(2.75rem,6.5vw,4.5rem)]">Nothing but open water here</h1>
        <p className="max-w-[46ch] text-[1.0625rem] text-mist">
          No page lives at this address. It may have been mistyped, or the page may have moved.
        </p>
        <div className="mt-1 flex flex-wrap gap-3">
          <Link href="/" className={`${link} bg-accent font-semibold text-accent-ink hover:brightness-110`}>
            Go to sign-in
          </Link>
          <Link
            href="/verify"
            className={`${link} border border-swell bg-deck/60 text-foam hover:border-mist/60`}
          >
            Verify a title
          </Link>
        </div>
      </div>
    </SeaPage>
  );
}
