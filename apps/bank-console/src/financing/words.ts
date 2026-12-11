import type { CollateralMethod, RequestKind, RequestStatus } from "../api/financing";
import type { AlertKind, ClaimState, LoanEventKind, LoanState, TitleState } from "../api/loans";
import type { ListingMode, ListingState, ModeAState } from "../api/sales";
import type { Signer } from "../api/tx";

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

export const COLLATERAL_WORDS: Record<CollateralMethod, string> = {
  claim_and_pledge: "Claim and pledge",
  claim_only: "Claim only",
};

export const LOAN_STATE_WORDS: Record<LoanState, string> = {
  active: "Active",
  listed: "Listed for sale",
  repaid: "Repaid",
  enforced: "Enforced",
};

export const CLAIM_STATE_WORDS: Record<ClaimState, string> = {
  live: "Live",
  released: "Released",
  expired: "Expired",
};

export const TITLE_STATE_WORDS: Record<TitleState, string> = {
  active: "Active",
  pledged: "Pledged",
  listed: "Listed",
  surrender_requested: "Surrender requested",
  retired: "Retired",
};

export const LOAN_EVENT_WORDS: Record<LoanEventKind, string> = {
  approved: "Loan approved by an officer",
  claim_registered: "Claim registered on Midnight",
  pledged: "Title pledged on Cardano to a one-time key of your bank",
  listed: "Title listed for sale with your bank’s approval",
  listing_cancelled: "Listing cancelled: the title is pledged as before",
  payment_received: "Buyer’s payment received at your bank’s one-time address",
  deposit_burned: "Deposit tokens (tUSD-D) burned",
  repaid: "Loan marked repaid",
  pledge_released: "Pledge released on Cardano",
  title_released: "Title released to the buyer after a bank-confirmed sale",
  claim_renewed: "Claim renewed on Midnight",
  claim_released: "Claim released on Midnight",
  enforced: "Pledge enforced: the title moved to a key your bank controls",
};

/** What each reconciliation alert means, in one sentence, and what to do about it. */
export const ALERT_WORDS: Record<AlertKind, { title: string; meaning: string }> = {
  loan_without_claim: {
    title: "An open loan has no claim",
    meaning:
      "The financing registry has no live claim for this loan, so another bank could lend on the same shipment.",
  },
  pledge_missing: {
    title: "A pledge did not arrive",
    meaning:
      "The loan was made against a pledge, and Cardano shows no pledge after the time it should have confirmed.",
  },
  pledge_without_claim: {
    title: "A pledge has no claim",
    meaning:
      "A title is pledged to a one-time key of your bank, and the financing registry has no live claim for it.",
  },
  claim_without_loan: {
    title: "A claim has no open loan",
    meaning: "The claim blocks this shipment for every other bank. Release it if the loan is closed.",
  },
  claim_near_cap: {
    title: "A claim is near its one-year limit",
    meaning: "The claim reaches its lifetime limit within 30 days and cannot be renewed past it.",
  },
  renewal_failed: {
    title: "A claim could not be renewed",
    meaning:
      "The claim is close to its expiry and its renewal did not go through. Your node tries again every ten minutes; if this stays, renew the claim by hand on the Claims page.",
  },
  enforce_available: {
    title: "A pledge can be enforced",
    meaning:
      "The loan has passed the date agreed for its pledge and is not repaid. If it is in default, the title can be taken on the loan’s page.",
  },
};

export const LISTING_MODE_WORDS: Record<ListingMode, string> = {
  atomic_swap: "Atomic swap (Mode B)",
  bank_confirmed: "Bank-confirmed (Mode A)",
};

export const LISTING_STATE_WORDS: Record<ListingState, string> = {
  awaiting_approval: "Awaiting your approval",
  listing: "Being listed",
  listed: "Listed",
  cancelling: "Being cancelled",
  cancelled: "Cancelled",
};

export const MODE_A_STATE_WORDS: Record<ModeAState, string> = {
  awaiting_payment: "Awaiting the payment",
  awaiting_signatures: "Collecting signatures",
  releasing: "Being released",
  released: "Released",
  cancelled: "Cancelled",
  expired: "Expired",
};

/** Who signs a title transaction, as the lender’s officer reads it. */
export const SIGNER_WORDS: Record<Signer, string> = {
  importer_bank: "Importer’s bank",
  holder: "Exporter (holder of the title)",
  lender: "Lender (a one-time key)",
};
