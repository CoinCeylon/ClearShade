/*
 * How the bank signs a title transaction outside the saga (#39): List, CancelListing,
 * ConfirmRelease, Enforce, and the tUSD-D mint of the demo.
 *
 * Always the same order, and the order is the point:
 *   1. read the title from the chain, by its policy token;
 *   2. ask the platform to build the transaction (the platform is not trusted);
 *   3. read every input of that transaction from the chain;
 *   4. check it with the signing policy; any refusal stops here, with its reasons;
 *   5. write the transaction's ID and upper bound to the database;
 *   6. only then sign, and hand the witness to the platform.
 *
 * `tick` looks at what was signed: it follows each transaction on the chain itself and, when
 * one is confirmed, does what follows from it (a listing is listed, a loan is enforced or
 * repaid, a claim is released through the guard).
 */
import { slotToPosixMs } from "@clearshade/cardano/codecs";
import { claimOwnedBy } from "@clearshade/midnight/registry";
import { and, eq, inArray } from "drizzle-orm";

import { refKey, type ChainUtxo, type TitleUtxo } from "../chain/reader.js";
import { decodeTx, TxDecodeError, type OutRef } from "../chain/tx-decode.js";
import { chainTxs, claims, listings, loans, oneTimeKeys, sagas } from "../db/schema.js";
import { ReleaseRefused } from "../policy/release-guard.js";
import type { PolicyVerdict, SpendFacts, TitleFacts } from "../policy/signing-policy.js";
import { checkCancelListingTx, checkEnforceTx, checkReleasePledgeTx } from "../policy/title-actions.js";
import { COMPENSATION_MARGIN_SLOTS } from "../saga/compensation.js";
import type { PendingTransaction } from "../platform/client.js";
import type { RenewClaim } from "../reconcile/snapshot.js";
import { CONFIRMATIONS_NEEDED, type CardanoSettings, type SagaData } from "../saga/types.js";
import type { ConsoleDeps } from "./context.js";
import { iso } from "./context.js";

export type TxKind =
  | "list"
  | "cancel_listing"
  | "cancel_for_enforce"
  | "enforce"
  | "release_pledge"
  | "confirm_release"
  | "tusd_mint"
  | "tusd_burn";
export type TxRow = typeof chainTxs.$inferSelect;

/** The signing policy refused a transaction the platform built. Carries the reasons' codes. */
export class PolicyRefused extends Error {
  readonly reasons: string[];
  constructor(reasons: string[]) {
    super(`the transaction was refused: ${reasons.join(", ")}`);
    this.name = "PolicyRefused";
    this.reasons = reasons;
  }
}

/** The action cannot be done as things stand (a title that is gone, a node that does not pledge). */
export class ActionConflict extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "ActionConflict";
    this.code = code;
  }
}

export function cardanoOf(deps: ConsoleDeps): CardanoSettings {
  if (deps.saga.cardano === null) throw new ActionConflict("this_node_does_not_sign_title_transactions");
  return deps.saga.cardano;
}

/** What the policy needs from the chain about a built transaction: its inputs, as the chain shows them. */
async function spendFacts(
  deps: ConsoleDeps,
  cbor: string,
  extraReferences: OutRef[] = [],
): Promise<SpendFacts> {
  const cardano = cardanoOf(deps);
  const resolved = new Map<string, ChainUtxo>();
  try {
    const tx = decodeTx(cbor);
    for (const output of await deps.saga.chain.outputs([...tx.inputs, ...tx.collateral]))
      if (!output.spent) resolved.set(refKey(output.ref), output);
  } catch (error) {
    // The policy says "undecodable" itself; here there is simply nothing to resolve.
    if (!(error instanceof TxDecodeError)) throw error;
  }
  const registry = await deps.saga.chain.registry();
  return {
    nowMs: deps.saga.clock(),
    slotConfig: cardano.slotConfig,
    feeSponsorAddress: cardano.feeSponsorAddress,
    resolved,
    allowedReferenceInputs: [cardano.titleScriptRef, registry.ref, ...extraReferences],
  };
}

type Signing = {
  kind: TxKind;
  loanId?: string | null;
  listingId?: string | null;
  /** Asks the platform for the transaction. */
  build: () => Promise<PendingTransaction | null>;
  check: (cbor: string, facts: SpendFacts) => PolicyVerdict;
  /** Signs the transaction's bytes and returns the witness set. */
  sign: (cbor: string) => Promise<string>;
  /** For the witness's Idempotency-Key at the platform. */
  witnessKey: string;
  extraReferences?: OutRef[];
};

/** Steps 2 to 6 above. Returns the stored record of the signed transaction. */
export async function checkAndSign(deps: ConsoleDeps, signing: Signing): Promise<TxRow> {
  const pending = await signing.build();
  if (pending === null || !pending.cbor) throw new ActionConflict("the_platform_has_no_transaction_to_sign");
  const facts = await spendFacts(deps, pending.cbor, signing.extraReferences);
  const verdict = signing.check(pending.cbor, facts);
  if (!verdict.ok) {
    await deps.saga.audit({
      actor: "system",
      action: `signing_policy.refused.${signing.kind}`,
      ...(signing.loanId ? { subject: signing.loanId } : {}),
      detail: { reasons: verdict.reasons.map((reason) => reason.code), platformTx: pending.id },
    });
    throw new PolicyRefused(verdict.reasons.map((reason) => reason.code));
  }

  // The record first: from here on the node knows a transaction of its own may land.
  const now = new Date(deps.saga.clock());
  const [row] = await deps.saga.db
    .insert(chainTxs)
    .values({
      kind: signing.kind,
      loanId: signing.loanId ?? null,
      listingId: signing.listingId ?? null,
      platformTxId: pending.id,
      txHash: verdict.txHash,
      ttlSlot: verdict.ttlSlot,
      status: "signed",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (row === undefined) throw new Error("the transaction was not recorded");

  const witness = await signing.sign(pending.cbor);
  await deps.platform.postWitness(pending.id, witness, signing.witnessKey);
  const [sent] = await deps.saga.db
    .update(chainTxs)
    .set({ status: "submitted", updatedAt: new Date(deps.saga.clock()) })
    .where(eq(chainTxs.id, row.id))
    .returning();
  return sent ?? row;
}

/** The title facts of a check: the spend facts and the title as the chain shows it now. */
export async function liveTitle(deps: ConsoleDeps, titleId: string): Promise<TitleUtxo> {
  const title = await deps.saga.chain.titleByToken(titleId);
  if (title === null) throw new ActionConflict("the_title_is_not_on_the_chain");
  return title;
}

export const withTitle = (
  deps: ConsoleDeps,
  facts: SpendFacts,
  title: TitleUtxo,
  titleId: string,
): TitleFacts => ({
  ...facts,
  title,
  titleUnit: cardanoOf(deps).titlePolicyId + titleId,
});

/** A transaction as the console shows it. */
export function txView(deps: ConsoleDeps, row: TxRow | undefined | null) {
  if (!row) return null;
  const cardano = deps.saga.cardano;
  let validTo: string | undefined;
  try {
    if (cardano) validTo = iso(slotToPosixMs(row.ttlSlot, cardano.slotConfig));
  } catch {
    validTo = undefined;
  }
  return {
    status: row.status as "signed" | "submitted" | "confirmed" | "expired",
    txHash: row.txHash,
    confirmations: { have: Math.min(row.confirmations, CONFIRMATIONS_NEEDED), need: CONFIRMATIONS_NEEDED },
    ...(validTo ? { validTo } : {}),
  };
}

const MOVING = ["signed", "submitted"];

/** The loan's pledge key and the Pledge transactions its saga signed, for the release guard. */
export async function pledgeOf(deps: ConsoleDeps, loanId: string) {
  const { db } = deps.saga;
  const keys = await db.select().from(oneTimeKeys).where(eq(oneTimeKeys.loanId, loanId));
  const key = keys.find((row) => row.usedFor === "pledge") ?? null;
  const [saga] = await db.select({ data: sagas.data }).from(sagas).where(eq(sagas.loanId, loanId));
  return { key, signed: (saga?.data as SagaData | undefined)?.signed ?? [] };
}

/** Releases a loan's claim through the guard and records it. Throws `ReleaseRefused`. */
export async function releaseLoanClaim(
  deps: ConsoleDeps,
  loanId: string,
  reason: "loan_closed" | "compensation" = "loan_closed",
): Promise<{ txId: string; txHash: string } | null> {
  const { db } = deps.saga;
  const [claim] = await db.select().from(claims).where(eq(claims.loanId, loanId));
  if (claim === undefined || claim.status === "released") return null;
  const [loan] = await db.select({ titleId: loans.titleId }).from(loans).where(eq(loans.id, loanId));
  const { key, signed } = await pledgeOf(deps, loanId);
  deps.saga.scrubber.addBytes(claim.claimSecret);
  deps.saga.scrubber.addBytes(claim.key);
  const tx = await deps.saga.release.release(
    {
      key: claim.key,
      claimSecret: claim.claimSecret,
      titleId: loan?.titleId ?? null,
      oneTimeKeyHash: key?.keyHash ?? null,
      signed,
    },
    reason,
  );
  await db.update(claims).set({ status: "released", midnightTxId: tx.txId }).where(eq(claims.id, claim.id));
  await deps.saga.audit({
    actor: "system",
    action: "claim.released",
    subject: claim.id,
    detail: { loanId, reason, midnightTx: tx.txId },
  });
  return { txId: tx.txId, txHash: tx.txHash };
}

/**
 * Moves a claim's expiry in the registry to `newExpiresAt` and records it. The caller has
 * decided that the claim is still needed and what the new expiry is; the contract checks that
 * it is later than the present one and within the lifetime cap.
 *
 * The outcome of a transaction that was sent can go unseen, and a second try of a renewal that
 * landed is refused as "not later". So when the call fails, the registry is read: if it shows
 * this bank's claim with exactly the expiry asked for, the renewal happened and is recorded.
 */
export async function renewLoanClaim(
  deps: ConsoleDeps,
  renew: RenewClaim | undefined,
  claim: typeof claims.$inferSelect,
  newExpiresAt: bigint,
  by: string,
): Promise<{ txId: string; txHash: string }> {
  if (renew === undefined) throw new ActionConflict("renewal_not_available");
  const { db, audit, scrubber, clock, midnight } = deps.saga;
  scrubber.addBytes(claim.claimSecret);
  scrubber.addBytes(claim.key);
  let tx: { txId: string; txHash: string };
  try {
    tx = await renew({ key: claim.key, claimSecret: claim.claimSecret, newExpiresAt });
  } catch (error) {
    const onChain = await midnight.reader.readClaim(claim.key).catch(() => null);
    if (onChain?.expiresAt !== newExpiresAt || !claimOwnedBy(onChain, claim.claimSecret)) throw error;
    tx = { txId: "", txHash: "" };
  }
  await db
    .update(claims)
    .set({ expiresAt: newExpiresAt, lastRenewedAt: new Date(clock()) })
    .where(eq(claims.id, claim.id));
  await audit({
    actor: by,
    action: "claim.renewed",
    subject: claim.id,
    // Public facts: the loan's ID and the transaction. The new expiry is on the registry.
    detail: { loanId: claim.loanId, ...(tx.txId === "" ? { seenOnChain: true } : { midnightTx: tx.txId }) },
  });
  return tx;
}

/** Starts the Enforce of a loan whose title is Pledged to its key. */
export async function startEnforce(
  deps: ConsoleDeps,
  loanId: string,
  titleId: string,
  by: string,
): Promise<TxRow> {
  const { key } = await pledgeOf(deps, loanId);
  if (key === null) throw new ActionConflict("the_loan_has_no_pledge_key");
  const title = await liveTitle(deps, titleId);

  // A key of its own for the title's new holder, allocated once per loan.
  const { db } = deps.saga;
  const existing = (await db.select().from(oneTimeKeys).where(eq(oneTimeKeys.loanId, loanId))).find(
    (row) => row.usedFor === "enforce_holder",
  );
  const holder =
    existing?.keyHash ??
    (await deps.keys.allocateOneTimeKey("enforce_holder", loanId, { actor: by })).keyHash;

  return checkAndSign(deps, {
    kind: "enforce",
    loanId,
    build: () =>
      deps.platform.requestEnforceTransaction(
        titleId,
        { newHolder: holder },
        `enforce:${loanId}:${title.ref.txHash.slice(0, 16)}`,
      ),
    check: (cbor, facts) =>
      checkEnforceTx(cbor, {
        ...withTitle(deps, facts, title, titleId),
        lender: key.keyHash,
        newHolder: holder,
      }),
    sign: (cbor) => deps.keys.signWithOneTimeKey(key.accountIndex, cbor, { actor: by }),
    witnessKey: `enforce:${loanId}:witness:${title.ref.txHash.slice(0, 16)}`,
  });
}

/**
 * Starts the ReleasePledge of a loan repaid early: the title goes back to Active with the same
 * holder. The platform builds it for the bank whose node asked for the pledge; this node checks it
 * with `checkReleasePledgeTx` and signs with the loan's one-time key, and with nothing else.
 */
export async function startReleasePledge(
  deps: ConsoleDeps,
  loanId: string,
  titleId: string,
  by: string,
): Promise<TxRow> {
  const { key } = await pledgeOf(deps, loanId);
  if (key === null) throw new ActionConflict("the_loan_has_no_pledge_key");
  const title = await liveTitle(deps, titleId);
  return checkAndSign(deps, {
    kind: "release_pledge",
    loanId,
    build: () =>
      deps.platform.requestReleasePledgeTransaction(
        titleId,
        `release-pledge:${loanId}:${title.ref.txHash.slice(0, 16)}`,
      ),
    check: (cbor, facts) =>
      checkReleasePledgeTx(cbor, { ...withTitle(deps, facts, title, titleId), lender: key.keyHash }),
    sign: (cbor) => deps.keys.signWithOneTimeKey(key.accountIndex, cbor, { actor: by }),
    witnessKey: `release-pledge:${loanId}:witness:${title.ref.txHash.slice(0, 16)}`,
  });
}

/** Starts the CancelListing of a listing whose pledge is this loan's. */
export async function startCancel(
  deps: ConsoleDeps,
  listing: typeof listings.$inferSelect,
  kind: "cancel_listing" | "cancel_for_enforce",
  by: string,
): Promise<TxRow> {
  if (listing.loanId === null) throw new ActionConflict("only_the_lender_cancels");
  const { key } = await pledgeOf(deps, listing.loanId);
  if (key === null) throw new ActionConflict("the_loan_has_no_pledge_key");
  const title = await liveTitle(deps, listing.titleId);
  const row = await checkAndSign(deps, {
    kind,
    loanId: listing.loanId,
    listingId: listing.id,
    build: () =>
      deps.platform.cancelListing(
        listing.platformListingId,
        `cancel:${listing.id}:${title.ref.txHash.slice(0, 16)}`,
      ),
    check: (cbor, facts) =>
      checkCancelListingTx(cbor, { ...withTitle(deps, facts, title, listing.titleId), lender: key.keyHash }),
    sign: (cbor) => deps.keys.signWithOneTimeKey(key.accountIndex, cbor, { actor: by }),
    witnessKey: `cancel:${listing.id}:witness:${title.ref.txHash.slice(0, 16)}`,
  });
  await deps.saga.db
    .update(listings)
    .set({ state: "cancelling", updatedAt: new Date(deps.saga.clock()) })
    .where(eq(listings.id, listing.id));
  return row;
}

/**
 * Follows every transaction the node signed and is still waiting for, on the chain itself, and
 * does what follows from a confirmed or a dead one. Safe to run at any time and any number of
 * times; it never signs anything except the Enforce that an officer already asked for.
 */
export async function tick(deps: ConsoleDeps): Promise<{ looked: number; changed: number }> {
  const { db, chain, log } = deps.saga;
  const moving = await db.select().from(chainTxs).where(inArray(chainTxs.status, MOVING));
  let changed = 0;

  for (const row of moving) {
    try {
      // The tip first: a transaction absent after this read, with the tip past its bound, is dead.
      const tip = await chain.tipSlot();
      const confirmations = await chain.confirmations(row.txHash);
      let status = row.status;
      if (confirmations !== null) status = confirmations >= CONFIRMATIONS_NEEDED ? "confirmed" : "submitted";
      else if (tip > row.ttlSlot + COMPENSATION_MARGIN_SLOTS) status = "expired";
      if (status === row.status && (confirmations ?? 0) === row.confirmations) continue;

      await db
        .update(chainTxs)
        .set({ status, confirmations: confirmations ?? 0, updatedAt: new Date(deps.saga.clock()) })
        .where(and(eq(chainTxs.id, row.id), eq(chainTxs.status, row.status)));
      changed += 1;
      if (status === "confirmed") await onConfirmed(deps, row);
      if (status === "expired") await onExpired(deps, row);
    } catch (error) {
      log.warn(
        {
          txKind: row.kind,
          reason:
            error instanceof ReleaseRefused ? error.code : error instanceof Error ? error.name : "error",
        },
        "a signed transaction could not be followed yet",
      );
    }
  }
  return { looked: moving.length, changed };
}

async function setListing(deps: ConsoleDeps, listingId: string | null, state: string): Promise<void> {
  if (listingId === null) return;
  await deps.saga.db
    .update(listings)
    .set({ state, updatedAt: new Date(deps.saga.clock()) })
    .where(eq(listings.id, listingId));
}

async function setLoan(
  deps: ConsoleDeps,
  loanId: string | null,
  status: "repaid" | "enforced",
): Promise<void> {
  if (loanId === null) return;
  await deps.saga.db
    .update(loans)
    .set({
      status,
      ...(status === "repaid" ? { outstanding: "0.00" } : {}),
      updatedAt: new Date(deps.saga.clock()),
    })
    .where(eq(loans.id, loanId));
  await deps.saga.audit({ actor: "system", action: `loan.${status}`, subject: loanId });
}

async function onConfirmed(deps: ConsoleDeps, row: TxRow): Promise<void> {
  switch (row.kind as TxKind) {
    case "list":
      return setListing(deps, row.listingId, "listed");
    case "cancel_listing":
      return setListing(deps, row.listingId, "cancelled");
    case "cancel_for_enforce": {
      await setListing(deps, row.listingId, "cancelled");
      // The officer asked for the title; the listing was in the way and is gone now.
      if (row.loanId === null) return;
      const [loan] = await deps.saga.db.select().from(loans).where(eq(loans.id, row.loanId));
      if (loan?.titleId && loan.status === "active")
        await startEnforce(deps, loan.id, loan.titleId, "system");
      return;
    }
    case "enforce":
      // The claim stays: the officer releases it after the goods are realised.
      return setLoan(deps, row.loanId, "enforced");
    case "release_pledge": {
      if (row.loanId === null) return;
      // The pledge is off the title on the chain: the loan is repaid, and its claim is given up,
      // through the guard, which reads for itself that the one-time key no longer holds the pledge.
      await setLoan(deps, row.loanId, "repaid");
      await releaseLoanClaim(deps, row.loanId);
      return;
    }
    case "confirm_release": {
      await setListing(deps, row.listingId, "released");
      if (row.loanId === null) return;
      // The lender was paid outside the chain and has said so: the loan is repaid, and its claim
      // is given up, through the guard, now that the title is no longer pledged to its key.
      await setLoan(deps, row.loanId, "repaid");
      await releaseLoanClaim(deps, row.loanId);
      return;
    }
    case "tusd_mint":
    case "tusd_burn":
      return;
  }
}

async function onExpired(deps: ConsoleDeps, row: TxRow): Promise<void> {
  // The transaction never landed: the listing is where it was before the bank signed.
  if (row.kind === "list") return setListing(deps, row.listingId, "awaiting_approval");
  if (row.kind === "cancel_listing" || row.kind === "cancel_for_enforce")
    return setListing(deps, row.listingId, "listed");
  if (row.kind === "confirm_release") return setListing(deps, row.listingId, "listed");
}

/** The newest transaction of a kind for a loan or a listing. */
export async function latestTx(
  deps: ConsoleDeps,
  where: { loanId?: string; listingId?: string },
  kinds: TxKind[],
): Promise<TxRow | null> {
  const rows = await deps.saga.db
    .select()
    .from(chainTxs)
    .where(
      and(
        inArray(chainTxs.kind, kinds),
        where.loanId ? eq(chainTxs.loanId, where.loanId) : eq(chainTxs.listingId, where.listingId ?? ""),
      ),
    );
  return rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null;
}
