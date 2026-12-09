import type { RequestKind, RequestStatus } from "../api/financing";

export const KIND_WORDS: Record<RequestKind, string> = {
  pledge: "Loan against the title",
  invoice_finance: "Invoice finance",
};

export const STATUS_WORDS: Record<RequestStatus, string> = {
  awaiting_decision: "Awaiting a decision",
  in_progress: "Being financed",
  financed: "Financed",
  declined: "Declined",
  stopped: "Not financed",
};
