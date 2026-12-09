import { PrivacyLabel } from "@clearshade/ui";
import type { Metadata } from "next";
import Link from "next/link";

import { cornerLink, SeaPage } from "@/components/sea-page";
import { Wordmark } from "@/components/wordmark";

export const metadata: Metadata = { title: "Verify a title" };

/** Public page, no sign-in. A placeholder until the verify logic (#18) replaces the body. */
export default function VerifyPage() {
  return (
    <SeaPage
      header={
        <>
          <Link href="/" className="rounded-control" aria-label="ClearShade, home">
            <Wordmark />
          </Link>
          <Link href="/sign-in" className={cornerLink}>
            Sign in
          </Link>
        </>
      }
    >
      <div className="grid justify-items-start gap-4">
        <h1 className="type-hull text-[clamp(2.75rem,6.5vw,4.5rem)]">Verify a title</h1>
        <p className="max-w-[46ch] text-[1.0625rem] text-mist">
          Anyone will be able to check a title here without an account: who issued it, whether it is pledged,
          and whether a PDF matches it. The page reads the Cardano test network straight from your browser,
          and a PDF you check never leaves your device.
        </p>
        <PrivacyLabel kind="public-cardano" />
        <p className="panel panel-glass max-w-[46ch] px-4 py-3 text-foam">
          This check is being built and is not available yet.
        </p>
      </div>
    </SeaPage>
  );
}
