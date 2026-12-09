import type { CollateralMethod, RequestKind, RequestStatus } from "../api/financing";
import type { AlertKind, ClaimState, LoanEventKind, LoanState, TitleState } from "../api/loans";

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
  listed: "Title listed for sale with your bank’s share",
  payment_received: "Buyer’s payment received at your bank’s one-time address",
  deposit_burned: "Deposit tokens (tUSD-D) burned",
  repaid: "Loan marked repaid",
  pledge_released: "Pledge released on Cardano",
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
};
