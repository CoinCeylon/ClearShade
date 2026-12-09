import type { Metadata } from "next";
import Link from "next/link";

import { SiteHeader } from "@/components/site-header";
import { normaliseTitleId } from "@/lib/chain/title-id";

import { TitleSearch } from "../title-search";
import { TitleView } from "../title-view";

export const metadata: Metadata = { title: "Verify a title" };

/** What was typed after /verify/, as text. A malformed escape is shown as it came. */
function readSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Public page for one title. The ID in the address is checked here; the chain is read in the browser. */
export default async function VerifyTitlePage({ params }: { params: Promise<{ titleId: string }> }) {
  const typed = readSegment((await params).titleId);
  const titleId = normaliseTitleId(typed);

  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader current="verify" />

      <main className="mx-auto grid w-full max-w-[82rem] flex-1 content-start gap-6 px-5 pt-4 pb-12 sm:px-10">
        <div className="tile grid gap-5 px-6 py-8 sm:px-10">
          <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2">
            <h1 className="type-display text-[clamp(2rem,4vw,2.75rem)]">Verify a title</h1>
            <Link
              href="/verify"
              className="rounded-sm text-[0.9375rem] font-medium text-ink underline underline-offset-4"
            >
              Consortium registry
            </Link>
          </div>
          <div className="panel w-full max-w-[52rem] p-5">
            {/* Keyed by the ID so the box shows the title being viewed after a new search. */}
            <TitleSearch key={typed} initial={(titleId ?? typed).slice(0, 80)} invalid={titleId === null} />
          </div>
        </div>

        {titleId ? <TitleView titleId={titleId} /> : null}
      </main>
    </div>
  );
}
