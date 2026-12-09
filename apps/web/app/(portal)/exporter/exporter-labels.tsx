import { Badge, type BadgeTone } from "@clearshade/ui";

import type { CheckSummary, FinancingStatus, ListingStatus, ListingSummary } from "@/lib/api/exporter";

/* The exporter's checks, financing requests and sales in words. Colour only repeats the word. */

const FINANCING: Record<FinancingStatus, { label: string; tone: BadgeTone }> = {
  sent: { label: "Sent", tone: "neutral" },
  received: { label: "Received by the bank", tone: "neutral" },
  approved: { label: "Approved", tone: "ok" },
  declined: { label: "Declined", tone: "refused" },
};

export function FinancingBadge({ status }: { status: FinancingStatus }) {
  return <Badge tone={FINANCING[status].tone}>{FINANCING[status].label}</Badge>;
}

export function CheckBadge({ check }: { check: Pick<CheckSummary, "status" | "outcome"> }) {
  if (check.status === "running") return <Badge>Running</Badge>;
  if (check.status === "failed" || !check.outcome) return <Badge tone="refused">Could not be run</Badge>;
  if (check.outcome === "pass") return <Badge tone="ok">Passed</Badge>;
  if (check.outcome === "fail") return <Badge tone="refused">Failed</Badge>;
  return <Badge tone="accent">Needs review</Badge>;
}

const LISTING: Record<ListingStatus, { label: string; tone: BadgeTone }> = {
  awaiting_lender: { label: "Waiting for the lender", tone: "neutral" },
  open: { label: "Open", tone: "accent" },
  sold: { label: "Sold", tone: "ok" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  expired: { label: "Expired", tone: "neutral" },
};

export function ListingBadge({ status }: { status: ListingStatus }) {
  return <Badge tone={LISTING[status].tone}>{LISTING[status].label}</Badge>;
}

export const MODE_LABEL: Record<ListingSummary["mode"], string> = {
  A: "Mode A: the buyer’s bank releases the title",
  B: "Mode B: paid on Cardano",
};
