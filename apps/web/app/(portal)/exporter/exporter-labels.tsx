import { Badge, type BadgeTone } from "@clearshade/ui";

import type { CheckSummary } from "@/lib/api/checks";
import type { DocumentType } from "@/lib/api/documents";
import type { FinancingRequest, Instrument } from "@/lib/api/financing";
import { TUSD_D_DECIMALS, type Listing, type Settlement } from "@/lib/api/listings";

/* The exporter's documents, checks, financing requests and sales in words. Colour only repeats the word. */

/** Query keys of the exporter's own records. Everything under `["exporter"]` is re-read after a change. */
export const EXPORTER_KEY = ["exporter"] as const;
export const FINANCING_REQUESTS_KEY = ["exporter", "financing-requests"] as const;

export const DOCUMENT_LABEL: Record<DocumentType, string> = {
  invoice: "Commercial invoice",
  packing_list: "Packing list",
  bill_of_lading: "Bill of lading",
  lc_terms: "Letter of credit terms",
};

/** The same four, as they read after "Upload the …". */
export const DOCUMENT_NOUN: Record<DocumentType, string> = {
  invoice: "invoice",
  packing_list: "packing list",
  bill_of_lading: "bill of lading",
  lc_terms: "LC terms",
};

type Words = { label: string; tone: BadgeTone };

const FINANCING: Record<string, Words> = {
  open: { label: "Sent to the bank", tone: "neutral" },
  pledged: { label: "Financed: title pledged", tone: "ok" },
  declined: { label: "Declined", tone: "refused" },
};

export function FinancingBadge({ status }: { status: FinancingRequest["status"] }) {
  // A status this app does not know yet is shown as the API wrote it, not guessed at.
  const words = FINANCING[status] ?? { label: status, tone: "neutral" as const };
  return <Badge tone={words.tone}>{words.label}</Badge>;
}

const DECLINE_REASON: Record<string, string> = {
  already_financed: "The bank found that this shipment is already financed.",
  verification_failed: "The bank could not verify the title or the report.",
  credit_declined: "The bank declined on its own credit grounds.",
};

/** Why a bank declined, in words; undefined for a request that was not declined. */
export function declineReason(request: Pick<FinancingRequest, "status" | "reasonCode">): string | undefined {
  if (request.status !== "declined") return undefined;
  return DECLINE_REASON[request.reasonCode ?? ""] ?? "The bank gave no reason.";
}

export const INSTRUMENT_LABEL: Record<Instrument, string> = {
  title: "Against the title",
  invoice: "Invoice finance",
};

export function CheckBadge({ check }: { check: Pick<CheckSummary, "status" | "outcome"> }) {
  if (check.status === "failed") return <Badge tone="refused">Could not be run</Badge>;
  if (check.status !== "completed" || !check.outcome) return <Badge>Running</Badge>;
  if (check.outcome === "pass") return <Badge tone="ok">Passed</Badge>;
  if (check.outcome === "fail") return <Badge tone="refused">Failed</Badge>;
  return <Badge tone="accent">Needs review</Badge>;
}

const LISTING: Record<string, Words> = {
  awaiting_lender: { label: "Waiting for the lender", tone: "neutral" },
  pending: { label: "Being listed", tone: "neutral" },
  open: { label: "Open", tone: "accent" },
  expired: { label: "Expired", tone: "neutral" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  sold: { label: "Sold", tone: "ok" },
};

export function ListingBadge({ status }: { status: Listing["status"] }) {
  const words = LISTING[status] ?? { label: status, tone: "neutral" as const };
  return <Badge tone={words.tone}>{words.label}</Badge>;
}

export const SETTLEMENT_LABEL: Record<Settlement, string> = {
  bank_confirmed: "Mode A: the buyer’s bank releases the title",
  atomic_swap: "Mode B: paid on Cardano",
};

/** A Mode B price as people read it: "48,500 tUSD-D". */
export function formatTusd(baseUnits: string): string {
  const padded = baseUnits.padStart(TUSD_D_DECIMALS + 1, "0");
  const whole = padded.slice(0, padded.length - TUSD_D_DECIMALS).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const fraction = TUSD_D_DECIMALS ? `.${padded.slice(-TUSD_D_DECIMALS)}` : "";
  return `${whole}${fraction} tUSD-D`;
}
