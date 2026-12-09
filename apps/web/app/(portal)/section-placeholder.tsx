"use client";

import { EmptyState, PrivacyLabel, type PrivacyKind } from "@clearshade/ui";
import { notFound, usePathname } from "next/navigation";

import { PageMasthead } from "@/components/page-masthead";
import { navFor, type Role } from "@/lib/nav";

/*
 * Stands in for each portal screen until its own issue builds it (#34 carrier, #35 and #45
 * exporter, #47 importer, #57 admin). Replace a route's page with the real screen; delete this file
 * when the last one is gone.
 */

type Outline = { summary: string; privacy: PrivacyKind[] };

const OUTLINES: Record<string, Outline> = {
  "/carrier": {
    summary: "Every bill of lading your line has issued as a title, with its current status on Cardano.",
    privacy: ["public-cardano", "off-chain"],
  },
  "/carrier/issue": {
    summary: "Enter the bill of lading details and attach its PDF to issue the title.",
    privacy: ["public-cardano", "off-chain"],
  },
  "/carrier/surrenders": {
    summary: "Holders who want to hand a title back and collect their cargo wait here for your approval.",
    privacy: ["public-cardano"],
  },
  "/carrier/api-keys": {
    summary: "Keys that let your own systems issue titles for your organisation.",
    privacy: ["off-chain"],
  },
  "/exporter": {
    summary: "Your titles, document checks, financing requests and sales in one view.",
    privacy: ["public-cardano", "private-bank", "off-chain"],
  },
  "/exporter/titles": {
    summary: "The titles you hold, and whether each one is free, pledged or listed for sale.",
    privacy: ["public-cardano"],
  },
  "/exporter/financing": {
    summary: "Ask a member bank to lend against a title. The amount and terms stay with that bank.",
    privacy: ["private-bank", "off-chain"],
  },
  "/exporter/sales": {
    summary: "Offer a title to a buyer and follow the sale through to settlement.",
    privacy: ["public-cardano", "off-chain"],
  },
  "/importer": {
    summary: "Connect Lace or Eternl to receive titles and pay for them.",
    privacy: ["public-cardano"],
  },
  "/importer/offers": {
    summary: "Titles that sellers have offered to you, with their price and expiry.",
    privacy: ["public-cardano", "off-chain"],
  },
  "/importer/titles": {
    summary: "The titles you hold. Surrender one to the carrier to collect the cargo.",
    privacy: ["public-cardano"],
  },
  "/admin": {
    summary: "The carriers and banks that belong to the consortium, on Cardano and on Midnight.",
    privacy: ["public-cardano"],
  },
  "/admin/registry": {
    summary: "Changes to the on-chain member registry, each signed by the consortium keys.",
    privacy: ["public-cardano"],
  },
  "/admin/health": {
    summary: "Whether the API, the chains' services and the bank nodes are answering.",
    privacy: ["off-chain"],
  },
  "/admin/audit-log": {
    summary: "Who did what and when: sign-ins, key changes and refused actions.",
    privacy: ["off-chain"],
  },
};

export function SectionPlaceholder({ role }: { role: Role }) {
  const pathname = usePathname();
  const item = navFor(role).find((candidate) => candidate.href === pathname);
  const outline = OUTLINES[pathname];
  // An address under a portal that is not one of its screens.
  if (!item || !outline) notFound();

  return (
    <div className="grid gap-6">
      <PageMasthead title={item.label}>
        <p>{outline.summary}</p>
        <ul className="flex flex-wrap gap-2">
          {outline.privacy.map((kind) => (
            <li key={kind}>
              <PrivacyLabel kind={kind} />
            </li>
          ))}
        </ul>
      </PageMasthead>
      <EmptyState title="This screen is being built">
        <p>
          The menu, sign-in and roles work today. This screen arrives as its part of the platform is finished.
        </p>
      </EmptyState>
    </div>
  );
}
