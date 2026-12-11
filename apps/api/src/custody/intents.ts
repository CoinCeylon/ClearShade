/*
 * Intents: what a custody key has agreed to sign (DESIGN §8.4).
 *
 * An intent is recorded when a user approves an action in the portal, or, for a pledge, when a
 * bank's node asks for the transaction of an open financing request. Recording works out
 * `expected`, the one transaction the action allows, from two things only: the approved request,
 * and the title as the chain has it now (found by its token). It never looks at a transaction
 * someone built. Signing later compares the built transaction with `expected` (policy.ts).
 *
 * An intent names one key, is used for one transaction, and expires after 15 minutes (a pledge's
 * transaction must end within 10).
 */
import {
  titleAssetName,
  type Pledge,
  type SaleTerms,
  type TitleAction,
  type TitleDatum,
  type TitleMint,
} from "@clearshade/cardano/codecs";
import { and, eq, gt, lte } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { aiChecks, custodyIntents, custodyKeys, financingRequests, memberships } from "../db/schema.js";
import { enterpriseScriptAddressHex } from "./address.js";
import type { KeyPurpose } from "./keystore.js";
import type { Expected } from "./policy.js";
import type { ChainReader, DatumCodec, OutRef } from "./ports.js";
import { CustodyRefusal } from "./refusal.js";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const WEEK_MS = 7 * 24 * HOUR_MS;

export type IntentAction = (typeof custodyIntents.$inferSelect)["action"];

/** How long an intent lives when nothing says otherwise. */
export const INTENT_TTL_MS = 15 * MINUTE_MS;
export const PLEDGE_VALIDITY_MS = 10 * MINUTE_MS;

/**
 * How long an intent lives, by action: the one place that says so. Custody never signs a
 * transaction that outlives its intent, so this is also the longest any transaction custody signs
 * may stay valid. It is not a setting and no caller can pass it.
 *
 *   - Fifteen minutes for what one party's custody key and the fee sponsor finish by themselves.
 *   - Ten minutes for a Pledge, so that a signed pledge cannot land after the bank gave up.
 *   - Two hours for a ConfirmRelease, the builder's own window: the buyer's bank, and for a pledged
 *     title the lender, each sign from their own node, and people decide before they do.
 */
export const INTENT_LIFETIME_MS: Readonly<Record<IntentAction, number>> = Object.freeze({
  issue: INTENT_TTL_MS,
  transfer: INTENT_TTL_MS,
  pledge: PLEDGE_VALIDITY_MS,
  list: INTENT_TTL_MS,
  cancel_listing: INTENT_TTL_MS,
  confirm_release: 2 * HOUR_MS,
  request_surrender: INTENT_TTL_MS,
  approve_surrender: INTENT_TTL_MS,
});
export type IntentRow = typeof custodyIntents.$inferSelect;

const HASH32 = /^[0-9a-f]{64}$/;
const HASH28 = /^[0-9a-f]{56}$/;

/** A request made by a user in the portal. */
export type UserIntentRequest = { organisationId: string; approvedByUserId: string } & (
  | {
      action: "issue";
      /** The output whose spending makes the title's name unique. */
      seed: OutRef;
      holder: string;
      blCommitment: string;
      docCommitment: string;
      /** The ADA the title output starts with. */
      lovelace: bigint;
    }
  | { action: "transfer"; titleId: string; newHolder: string }
  | { action: "list"; titleId: string; terms: SaleTerms }
  | { action: "cancel_listing"; titleId: string }
  | { action: "confirm_release"; titleId: string; paymentRef: string }
  | { action: "request_surrender"; titleId: string }
  | { action: "approve_surrender"; titleId: string }
);

export type PledgeIntentRequest = {
  financingRequestId: string;
  /** The organisation of the API key that asked for the transaction. */
  requestingBankOrgId: string;
  titleId: string;
  /** The pledge the bank's node asks for: its one-time key, its commitment, the report it relied on. */
  pledge: Pledge;
};

export type IntentContext = {
  db: Db;
  chain: ChainReader;
  datumCodec: DatumCodec;
  titlePolicyId: string;
  demoMode: boolean;
  now: Date;
};

export type RecordedIntent = {
  intentId: string;
  action: IntentAction;
  keyHash: string;
  titleId: string;
  expiresAt: Date;
};

type CurrentTitle = { ref: OutRef; lovelace: bigint; datum: TitleDatum };

/** The title as the chain has it now: the output that holds its token, which must be where titles live. */
async function currentTitle(context: IntentContext, titleId: string): Promise<CurrentTitle> {
  if (!HASH32.test(titleId)) throw new CustodyRefusal("invalid-request");
  const utxo = await context.chain.titleUtxo(titleId);
  if (utxo === null) throw new CustodyRefusal("title-not-found");
  const onlyTheToken =
    utxo.assets.length === 1 &&
    utxo.assets.every(
      (a) => a.policyId === context.titlePolicyId && a.assetName === titleId && a.quantity === 1n,
    );
  if (utxo.address !== enterpriseScriptAddressHex(context.titlePolicyId) || !onlyTheToken)
    throw new CustodyRefusal("title-not-at-title-address");
  if (utxo.inlineDatum === null) throw new CustodyRefusal("title-datum-invalid");
  try {
    return {
      ref: utxo.ref,
      lovelace: utxo.lovelace,
      datum: context.datumCodec.decodeTitleDatum(utxo.inlineDatum),
    };
  } catch {
    throw new CustodyRefusal("title-datum-invalid");
  }
}

async function keyOf(
  db: Db,
  organisationId: string,
  purpose: KeyPurpose,
): Promise<{ id: string; keyHash: string }> {
  const [key] = await db
    .select({ id: custodyKeys.id, keyHash: custodyKeys.keyHash, disabledAt: custodyKeys.disabledAt })
    .from(custodyKeys)
    .where(and(eq(custodyKeys.organisationId, organisationId), eq(custodyKeys.purpose, purpose)));
  if (key === undefined || key.disabledAt !== null) throw new CustodyRefusal("no-custody-key");
  return key;
}

type Plan = {
  titleId: string;
  spends: OutRef[];
  /** The title's datum after the action, or null when the title is burned. */
  datum: TitleDatum | null;
  lovelace: bigint;
  mint: -1n | 0n | 1n;
  signers: string[];
  spend: TitleAction | null;
  mintRedeemer: TitleMint | null;
  /** The latest the transaction may be valid, when the action has a limit of its own. */
  deadlineMs?: bigint;
};

function toExpected(context: IntentContext, plan: Plan, maxValidToMs: bigint): Expected {
  const { datumCodec, titlePolicyId } = context;
  return {
    spends: plan.spends,
    titleOutput:
      plan.datum === null
        ? null
        : {
            address: enterpriseScriptAddressHex(titlePolicyId),
            policyId: titlePolicyId,
            assetName: plan.titleId,
            minLovelace: plan.lovelace.toString(),
            // Encoding refuses a datum the validator could never hold (a hash of the wrong length).
            datumCbor: datumCodec.encodeTitleDatum(plan.datum),
          },
    mint:
      plan.mint === 0n
        ? []
        : [{ policyId: titlePolicyId, assetName: plan.titleId, quantity: plan.mint.toString() }],
    maxValidToMs: maxValidToMs.toString(),
    requiredSigners: [...new Set(plan.signers)],
    redeemers: {
      spend: plan.spend === null ? null : datumCodec.encodeTitleAction(plan.spend),
      mint: plan.mintRedeemer === null ? null : datumCodec.encodeTitleMint(plan.mintRedeemer),
    },
  };
}

/** Turns a codec's refusal of a malformed value into a refusal of the request. */
function wellFormed<T>(build: () => T): T {
  try {
    return build();
  } catch (error) {
    if (error instanceof CustodyRefusal) throw error;
    throw new CustodyRefusal("invalid-request");
  }
}

/** Records the intent of a user's approved action and returns its ID. Throws `CustodyRefusal`. */
export async function createIntent(
  context: IntentContext,
  request: UserIntentRequest,
): Promise<RecordedIntent> {
  const { db, now } = context;
  const [member] = await db
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(
      and(
        eq(memberships.userId, request.approvedByUserId),
        eq(memberships.organisationId, request.organisationId),
      ),
    );
  if (member === undefined) throw new CustodyRefusal("approver-not-a-member");

  const carrierActs = request.action === "issue" || request.action === "approve_surrender";
  const key = await keyOf(db, request.organisationId, carrierActs ? "carrier_member" : "holder");
  const nowMs = BigInt(now.getTime());

  let plan: Plan;
  if (request.action === "issue") {
    if (request.holder === key.keyHash || !HASH28.test(request.holder) || request.lovelace <= 0n)
      throw new CustodyRefusal("invalid-request");
    const titleId = wellFormed(() => titleAssetName(request.seed));
    plan = {
      titleId,
      spends: [request.seed],
      datum: {
        version: 1n,
        carrier: key.keyHash,
        blCommitment: request.blCommitment,
        docCommitment: request.docCommitment,
        holder: request.holder,
        status: { kind: "Active" },
      },
      lovelace: request.lovelace,
      mint: 1n,
      signers: [key.keyHash],
      spend: null,
      mintRedeemer: { kind: "Issue", seed: request.seed },
    };
  } else {
    const title = await currentTitle(context, request.titleId);
    const { datum } = title;
    const status = datum.status;
    const base = {
      titleId: request.titleId,
      spends: [title.ref],
      lovelace: title.lovelace,
      mint: 0n as const,
      mintRedeemer: null,
    };
    if (request.action === "approve_surrender") {
      if (datum.carrier !== key.keyHash) throw new CustodyRefusal("not-the-carrier");
    } else if (datum.holder !== key.keyHash) throw new CustodyRefusal("not-the-holder");

    switch (request.action) {
      case "transfer":
        if (status.kind !== "Active") throw new CustodyRefusal("wrong-title-status");
        if (request.newHolder === datum.holder) throw new CustodyRefusal("invalid-request");
        plan = {
          ...base,
          datum: { ...datum, holder: request.newHolder },
          signers: [datum.holder],
          spend: { kind: "Transfer", newHolder: request.newHolder },
        };
        break;
      case "list": {
        if (status.kind === "Listed") throw new CustodyRefusal("wrong-title-status");
        const pledge = status.kind === "Pledged" ? status.pledge : null;
        if (request.terms.buyer === datum.holder || request.terms.expiresAt <= nowMs)
          throw new CustodyRefusal("invalid-request");
        plan = {
          ...base,
          datum: { ...datum, status: { kind: "Listed", pledge, terms: request.terms } },
          signers: pledge === null ? [datum.holder] : [datum.holder, pledge.lender],
          spend: { kind: "List", terms: request.terms },
          deadlineMs: request.terms.expiresAt,
        };
        break;
      }
      case "cancel_listing":
        if (status.kind !== "Listed") throw new CustodyRefusal("wrong-title-status");
        plan = {
          ...base,
          datum: {
            ...datum,
            status: status.pledge === null ? { kind: "Active" } : { kind: "Pledged", pledge: status.pledge },
          },
          signers: [datum.holder],
          spend: { kind: "CancelListing" },
        };
        break;
      case "confirm_release": {
        if (status.kind !== "Listed" || status.terms.settlement.kind !== "BankConfirmed")
          throw new CustodyRefusal("wrong-title-status");
        const signers = [status.terms.settlement.buyerBank, datum.holder];
        if (status.pledge !== null) signers.push(status.pledge.lender);
        plan = {
          ...base,
          datum: { ...datum, holder: status.terms.buyer, status: { kind: "Active" } },
          signers,
          spend: { kind: "ConfirmRelease", paymentRef: request.paymentRef },
          deadlineMs: status.terms.expiresAt,
        };
        break;
      }
      case "request_surrender":
      case "approve_surrender":
        if (status.kind !== "Active") throw new CustodyRefusal("wrong-title-status");
        plan = {
          ...base,
          datum: null,
          mint: -1n,
          signers: [datum.holder, datum.carrier],
          spend: { kind: "Surrender" },
          mintRedeemer: { kind: "Retire" },
        };
        break;
    }
  }

  const expiresAt = new Date(now.getTime() + INTENT_LIFETIME_MS[request.action]);
  // The transaction may not outlive the intent, nor the action's own deadline.
  let maxValidToMs = BigInt(expiresAt.getTime());
  if (plan.deadlineMs !== undefined && plan.deadlineMs < maxValidToMs) maxValidToMs = plan.deadlineMs;
  const expected = wellFormed(() => toExpected(context, plan, maxValidToMs));

  const [row] = await db
    .insert(custodyIntents)
    .values({
      action: request.action,
      organisationId: request.organisationId,
      custodyKeyId: key.id,
      titleId: plan.titleId,
      approvedByUserId: request.approvedByUserId,
      expected,
      expiresAt,
      createdAt: now,
    })
    .returning({ id: custodyIntents.id });
  if (row === undefined) throw new Error("the intent was not stored");
  return { intentId: row.id, action: request.action, keyHash: key.keyHash, titleId: plan.titleId, expiresAt };
}

/**
 * Records the intent to sign a Pledge (threat T23). Custody loads the financing request itself and
 * refuses unless the request is open, is from the exporter that holds this title, is for this title,
 * and is addressed to the bank that is asking.
 */
export async function createPledgeIntent(
  context: IntentContext,
  request: PledgeIntentRequest,
): Promise<RecordedIntent> {
  const { db, now } = context;
  const [found] = await db
    .select({
      status: financingRequests.status,
      titleId: financingRequests.titleId,
      exporterOrgId: financingRequests.exporterOrgId,
      bankOrgId: financingRequests.bankOrgId,
      reportHash: aiChecks.reportHash,
    })
    .from(financingRequests)
    .innerJoin(aiChecks, eq(aiChecks.id, financingRequests.checkId))
    .where(eq(financingRequests.id, request.financingRequestId));
  if (found === undefined || found.status !== "open") throw new CustodyRefusal("financing-request-not-open");
  if (found.bankOrgId !== request.requestingBankOrgId)
    throw new CustodyRefusal("financing-request-other-bank");
  if (found.titleId !== request.titleId) throw new CustodyRefusal("financing-request-other-title");

  const title = await currentTitle(context, request.titleId);
  const { datum } = title;
  // The exporter of the request must hold the title: its custody key is the datum's holder.
  const [holderKey] = await db
    .select({ id: custodyKeys.id, keyHash: custodyKeys.keyHash, disabledAt: custodyKeys.disabledAt })
    .from(custodyKeys)
    .where(and(eq(custodyKeys.organisationId, found.exporterOrgId), eq(custodyKeys.purpose, "holder")));
  if (holderKey === undefined || holderKey.disabledAt !== null || holderKey.keyHash !== datum.holder)
    throw new CustodyRefusal("financing-request-other-exporter");
  if (datum.status.kind !== "Active") throw new CustodyRefusal("wrong-title-status");

  const { pledge } = request;
  if (found.reportHash === null || pledge.reportHash !== found.reportHash)
    throw new CustodyRefusal("report-hash-mismatch");
  // The lender's key is a one-time key of the bank: never the holder, never a key custody holds.
  const custodyHashes = await db.select({ keyHash: custodyKeys.keyHash }).from(custodyKeys);
  if (pledge.lender === datum.holder || custodyHashes.some((key) => key.keyHash === pledge.lender))
    throw new CustodyRefusal("lender-is-holder-or-custody-key");
  // In the future, and on a whole week (a whole hour in demo mode): the chain shows a rough tenor only.
  const unit = BigInt(context.demoMode ? HOUR_MS : WEEK_MS);
  if (
    typeof pledge.enforceableAfter !== "bigint" ||
    pledge.enforceableAfter <= BigInt(now.getTime()) ||
    pledge.enforceableAfter % unit !== 0n
  )
    throw new CustodyRefusal("enforceable-after-invalid");

  const plan: Plan = {
    titleId: request.titleId,
    spends: [title.ref],
    datum: { ...datum, status: { kind: "Pledged", pledge } },
    lovelace: title.lovelace,
    mint: 0n,
    signers: [datum.holder, pledge.lender],
    spend: { kind: "Pledge", pledge },
    mintRedeemer: null,
  };
  // A pledge's transaction ends within 10 minutes, so a signed pledge cannot land after the bank gave up.
  const expiresAt = new Date(now.getTime() + INTENT_LIFETIME_MS.pledge);
  const expected = wellFormed(() => toExpected(context, plan, BigInt(expiresAt.getTime())));

  const [row] = await db
    .insert(custodyIntents)
    .values({
      action: "pledge",
      organisationId: found.exporterOrgId,
      custodyKeyId: holderKey.id,
      titleId: request.titleId,
      financingRequestId: request.financingRequestId,
      requestingBankOrgId: request.requestingBankOrgId,
      expected,
      expiresAt,
      createdAt: now,
    })
    .returning({ id: custodyIntents.id });
  if (row === undefined) throw new Error("the intent was not stored");
  return {
    intentId: row.id,
    action: "pledge",
    keyHash: holderKey.keyHash,
    titleId: request.titleId,
    expiresAt,
  };
}

export async function findIntent(db: Db, intentId: string): Promise<IntentRow | undefined> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(intentId)) return undefined;
  const [row] = await db.select().from(custodyIntents).where(eq(custodyIntents.id, intentId));
  return row;
}

/**
 * Marks an approved intent as used for one transaction. True if this call did it. False if the
 * intent was no longer approved: someone else used it, or it expired or was revoked.
 */
export async function consumeIntent(db: Db, intentId: string, bodyHash: string, now: Date): Promise<boolean> {
  const rows = await db
    .update(custodyIntents)
    .set({ status: "consumed", consumedTxHash: bodyHash })
    .where(
      and(
        eq(custodyIntents.id, intentId),
        eq(custodyIntents.status, "approved"),
        gt(custodyIntents.expiresAt, now),
      ),
    )
    .returning({ id: custodyIntents.id });
  return rows.length === 1;
}

/** Withdraws an intent that has not been used. True if it was approved until now. */
export async function revokeIntent(db: Db, intentId: string): Promise<boolean> {
  const rows = await db
    .update(custodyIntents)
    .set({ status: "revoked" })
    .where(and(eq(custodyIntents.id, intentId), eq(custodyIntents.status, "approved")))
    .returning({ id: custodyIntents.id });
  return rows.length === 1;
}

/** Marks approved intents whose time has passed as expired. Returns how many. */
export async function expireIntents(db: Db, now: Date): Promise<number> {
  const rows = await db
    .update(custodyIntents)
    .set({ status: "expired" })
    .where(and(eq(custodyIntents.status, "approved"), lte(custodyIntents.expiresAt, now)))
    .returning({ id: custodyIntents.id });
  return rows.length;
}
