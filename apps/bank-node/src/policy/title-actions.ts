/*
 * The signing policy for every title action a bank signs after the Pledge (#39): List,
 * CancelListing, ConfirmRelease, Enforce and ReleasePledge. Each is the same core check
 * (signing-policy.ts) with what the action starts from, the datum the bank encodes for its
 * result, its redeemer, its signers and its bounds.
 *
 * The rules are the validator's own (DESIGN §5.4), applied before the key signs, so the bank
 * never signs something whose effect it has not spelled out itself.
 */
import {
  decodeTitleAction,
  encodeTitleAction,
  encodeTitleDatum,
  fromCbor,
  toCbor,
  type Pledge,
  type SaleTerms,
  type TitleAction,
  type TitleDatum,
  type TitleStatus,
} from "@clearshade/cardano/codecs";

import { checkTitleSpend, type PolicyVerdict, type TitleFacts } from "./signing-policy.js";

const datumWith = (datum: TitleDatum, change: Partial<Pick<TitleDatum, "holder" | "status">>): string =>
  toCbor(encodeTitleDatum({ ...datum, ...change }));
const redeemerOf = (action: TitleAction): string => toCbor(encodeTitleAction(action));

/** The pledge on a title, whether it is Pledged or Listed with a pledge. */
export function pledgeOn(status: TitleStatus): Pledge | null {
  if (status.kind === "Pledged") return status.pledge;
  if (status.kind === "Listed") return status.pledge;
  return null;
}

const NOT_STARTABLE = "wrong_title_status" as const;

/**
 * List: a title pledged to this loan's key becomes Listed, with the pledge unchanged and exactly
 * the terms the bank approved. The holder and the lender sign; it must end before the terms expire.
 */
export function checkListTx(
  cborHex: string,
  expectation: TitleFacts & { lender: string; terms: SaleTerms },
): PolicyVerdict {
  const { title, lender, terms } = expectation;
  const { status } = title.datum;
  const pledge = status.kind === "Pledged" ? status.pledge : null;
  return checkTitleSpend(cborHex, {
    ...expectation,
    startsFrom: { ok: pledge !== null && pledge.lender === lender, refusal: NOT_STARTABLE },
    expectedDatum: datumWith(title.datum, { status: { kind: "Listed", pledge, terms } }),
    redeemer: redeemerOf({ kind: "List", terms }),
    requiredSigners: [title.datum.holder, lender],
    validBeforeMs: terms.expiresAt,
  });
}

/** CancelListing by the lender: a listing with this loan's pledge goes back to Pledged, same pledge. */
export function checkCancelListingTx(
  cborHex: string,
  expectation: TitleFacts & { lender: string },
): PolicyVerdict {
  const { title, lender } = expectation;
  const { status } = title.datum;
  const pledge = status.kind === "Listed" ? status.pledge : null;
  return checkTitleSpend(cborHex, {
    ...expectation,
    startsFrom: { ok: pledge !== null && pledge.lender === lender, refusal: NOT_STARTABLE },
    // With no pledge of ours there is nothing to restore; the datum below then matches nothing.
    expectedDatum: datumWith(title.datum, {
      status: pledge ? { kind: "Pledged", pledge } : { kind: "Active" },
    }),
    redeemer: redeemerOf({ kind: "CancelListing" }),
    requiredSigners: [lender],
  });
}

export type ReleaseSigner =
  /** The lender: its pledge is on the listing. It does not know the payment reference. */
  | { as: "lender"; lender: string }
  /** The importer's bank: it is the listing's `buyer_bank`, and the payment reference is its own. */
  | { as: "buyer_bank"; bankKeyHash: string; paymentRef: string };

/**
 * ConfirmRelease (Mode A): a bank-confirmed listing whose terms hash is the one this bank holds
 * releases the title to the buyer. The importer's bank, the holder and, when pledged, the lender
 * sign; it must end before the listing expires.
 */
export function checkConfirmReleaseTx(
  cborHex: string,
  expectation: TitleFacts & { signer: ReleaseSigner; termsHash: string },
): PolicyVerdict {
  const { title, signer, termsHash } = expectation;
  const { status } = title.datum;
  const listed = status.kind === "Listed" && status.terms.settlement.kind === "BankConfirmed" ? status : null;
  const settlement = listed?.terms.settlement.kind === "BankConfirmed" ? listed.terms.settlement : null;
  const pledge = listed?.pledge ?? null;
  const startable =
    listed !== null &&
    settlement !== null &&
    settlement.termsHash === termsHash &&
    (signer.as === "lender"
      ? pledge !== null && pledge.lender === signer.lender
      : settlement.buyerBank === signer.bankKeyHash);

  // The lender takes any well-formed ConfirmRelease: the reference is the importer's bank's.
  const redeemer =
    signer.as === "buyer_bank"
      ? redeemerOf({ kind: "ConfirmRelease", paymentRef: signer.paymentRef })
      : (data: string) => {
          try {
            const action = decodeTitleAction(fromCbor(data));
            return action.kind === "ConfirmRelease" && redeemerOf(action) === data;
          } catch {
            return false;
          }
        };
  return checkTitleSpend(cborHex, {
    ...expectation,
    startsFrom: { ok: startable, refusal: NOT_STARTABLE },
    expectedDatum: datumWith(title.datum, {
      holder: listed?.terms.buyer ?? title.datum.holder,
      status: { kind: "Active" },
    }),
    redeemer,
    requiredSigners: [
      ...(settlement ? [settlement.buyerBank] : []),
      title.datum.holder,
      ...(pledge ? [pledge.lender] : []),
    ],
    // Three parties sign a release in turn: it may stay valid for two hours, and nothing else may.
    validityLimit: "confirmRelease",
    ...(listed ? { validBeforeMs: listed.terms.expiresAt } : {}),
  });
}

/**
 * Enforce: a title pledged to this loan's key (and not listed) goes to a holder the lender
 * chose. The lender alone signs, and the transaction cannot be valid before `enforceable_after`.
 */
export function checkEnforceTx(
  cborHex: string,
  expectation: TitleFacts & { lender: string; newHolder: string },
): PolicyVerdict {
  const { title, lender, newHolder } = expectation;
  const { status } = title.datum;
  const pledge = status.kind === "Pledged" ? status.pledge : null;
  return checkTitleSpend(cborHex, {
    ...expectation,
    startsFrom: { ok: pledge !== null && pledge.lender === lender, refusal: NOT_STARTABLE },
    expectedDatum: datumWith(title.datum, { holder: newHolder, status: { kind: "Active" } }),
    redeemer: redeemerOf({ kind: "Enforce", newHolder }),
    requiredSigners: [lender],
    // With no pledge there is no date: nothing can start, and the refusal above says so.
    validFromMs: pledge?.enforceableAfter ?? 2n ** 62n,
  });
}

/** ReleasePledge: a title pledged to this loan's key becomes Active again, same holder. */
export function checkReleasePledgeTx(
  cborHex: string,
  expectation: TitleFacts & { lender: string },
): PolicyVerdict {
  const { title, lender } = expectation;
  const { status } = title.datum;
  const pledge = status.kind === "Pledged" ? status.pledge : null;
  return checkTitleSpend(cborHex, {
    ...expectation,
    startsFrom: { ok: pledge !== null && pledge.lender === lender, refusal: NOT_STARTABLE },
    expectedDatum: datumWith(title.datum, { status: { kind: "Active" } }),
    redeemer: redeemerOf({ kind: "ReleasePledge" }),
    requiredSigners: [lender],
  });
}
