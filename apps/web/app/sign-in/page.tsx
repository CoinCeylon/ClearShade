import { PrivacyLabel } from "@clearshade/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";

import { cornerLink, SeaPage } from "@/components/sea-page";
import { Wordmark } from "@/components/wordmark";

import { SignInPanel } from "./sign-in-panel";

export const metadata: Metadata = { title: "Sign in" };

export default function SignInPage() {
  return (
    <SeaPage
      header={
        <>
          <Wordmark />
          <Link href="/verify" className={cornerLink}>
            Verify a title
          </Link>
        </>
      }
      footer={
        <>
          <hr className="waterline" />
          <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
            <p>Every screen marks where its data lives:</p>
            <ul className="flex flex-wrap gap-2">
              <li>
                <PrivacyLabel kind="public-cardano" />
              </li>
              <li>
                <PrivacyLabel kind="private-bank" />
              </li>
              <li>
                <PrivacyLabel kind="off-chain" />
              </li>
            </ul>
          </div>
        </>
      }
    >
      <div className="grid gap-3">
        <h1 className="type-hull text-[clamp(2.75rem,6.5vw,4.5rem)]">One cargo, pledged once.</h1>
        <p className="max-w-[52ch] text-[1.0625rem] text-mist">
          ClearShade turns a bill of lading into a single title on Cardano, and lets banks check on Midnight
          that a shipment is not already financed, without showing each other their loans.
        </p>
      </div>

      {/* The panel reads `?next=` from the address, which is only known in the browser. */}
      <Suspense>
        <SignInPanel />
      </Suspense>
    </SeaPage>
  );
}
