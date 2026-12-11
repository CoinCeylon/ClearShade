/*
 * Acting on what reconciliation decided (#40): renew a claim, give one up through the release
 * guard, close a loan a sale repaid, burn the tokens the sale paid, and keep the alerts.
 *
 * Each action stands alone: one that fails is recorded and the others go on. Nothing here
 * decides anything about a chain: `decide.ts` did, from facts `snapshot.ts` read.
 */
import { and, eq, ne, notInArray, sql } from "drizzle-orm";

import { checkAndSign, PolicyRefused, releaseLoanClaim } from "../console/flow.js";
import type { Db } from "../db/client.js";
import { alerts, chainTxs, claims, listings, loans } from "../db/schema.js";
import { ReleaseRefused } from "../policy/release-guard.js";
import { checkTokenMoveTx } from "../policy/signing-policy.js";
import { failureReason } from "../saga/runner.js";
import type { Action, Decision, Finding } from "./decide.js";
import { keyAddressHex, type Gathered, type LoanContext, type ReconcileDeps } from "./snapshot.js";

export type Outcome = {
  renewed: number;
  released: number;
  repaid: number;
  burnt: number;
  /** What did not go through, as `action:reason` codes. */
  failed: string[];
  alerts: { raised: number; resolved: number; open: number };
};

/** A renewal that was due and did not happen. Critical: the claim runs out under a live need. */
const renewalFailed = (action: Extract<Action, { do: "renew" }>): Finding => ({
  type: "renewal_failed",
  severity: "critical",
  loanId: action.loanId,
  claimId: action.claimId,
  subject: action.loanId,
  dedupeKey: `renewal_failed:${action.loanId}`,
});

async function renew(
  deps: ReconcileDeps,
  action: Extract<Action, { do: "renew" }>,
  context: LoanContext,
): Promise<void> {
  const { db, audit, scrubber, clock } = deps.console.saga;
  const claim = context.claim;
  if (deps.renewClaim === undefined || claim === null) throw new Error("renewal_not_available");
  scrubber.addBytes(claim.claimSecret);
  scrubber.addBytes(claim.key);
  const tx = await deps.renewClaim({
    key: claim.key,
    claimSecret: claim.claimSecret,
    newExpiresAt: action.newExpiresAt,
  });
  await db
    .update(claims)
    .set({ expiresAt: action.newExpiresAt, lastRenewedAt: new Date(clock()) })
    .where(eq(claims.id, claim.id));
  await audit({
    actor: "system",
    action: "claim.renewed",
    subject: claim.id,
    detail: { loanId: action.loanId, midnightTx: tx.txId },
  });
}

/** The sale paid the bank: the loan is repaid. True when this call closed it. */
async function repay(deps: ReconcileDeps, context: LoanContext): Promise<boolean> {
  const { db, audit, clock } = deps.console.saga;
  const now = new Date(clock());
  const closed = await db
    .update(loans)
    .set({ status: "repaid", outstanding: "0.00", updatedAt: now })
    .where(and(eq(loans.id, context.loanId), eq(loans.status, "active")))
    .returning({ id: loans.id });
  if (closed.length === 0) return false;
  if (context.listingId !== null)
    await db
      .update(listings)
      .set({ state: "sold", updatedAt: now })
      .where(eq(listings.id, context.listingId));
  await audit({
    actor: "system",
    action: "loan.repaid",
    subject: context.loanId,
    detail: { by: "sale", ...(context.payment ? { paymentTx: context.payment.output.ref.txHash } : {}) },
  });
  return true;
}

/**
 * Burns the tokens a sale paid, where they are: at the loan's one-time key. The platform builds
 * the transaction and the signing policy checks it against what the chain shows at that key
 * before the key signs.
 */
async function burn(deps: ReconcileDeps, context: LoanContext): Promise<void> {
  const { console } = deps;
  const { key, payment } = context;
  const deposit = console.deposit;
  if (key === null || payment === null || deposit == null) throw new Error("nothing_to_burn");
  const earlier = await console.saga.db
    .select({ id: chainTxs.id })
    .from(chainTxs)
    .where(and(eq(chainTxs.loanId, context.loanId), eq(chainTxs.kind, "tusd_burn")));
  const attempt = earlier.length + 1;
  await checkAndSign(console, {
    kind: "tusd_burn",
    loanId: context.loanId,
    listingId: context.listingId,
    build: () =>
      console.platform.requestTusdBurnTransaction(
        { holder: key.keyHash },
        `burn:${context.loanId}:${attempt}`,
      ),
    check: (cbor, facts) =>
      checkTokenMoveTx(cbor, {
        ...facts,
        unit: deposit.unit,
        quantity: -payment.quantity,
        requiredSigners: [key.keyHash],
        address: keyAddressHex(key.keyHash),
      }),
    sign: (cbor) => console.keys.signWithOneTimeKey(key.accountIndex, cbor),
    witnessKey: `burn:${context.loanId}:${attempt}:witness`,
    extraReferences: [deposit.scriptRef],
  });
}

const reasonOf = (error: unknown): string =>
  error instanceof ReleaseRefused
    ? error.code
    : error instanceof PolicyRefused
      ? `policy:${error.reasons.join("+")}`
      : error instanceof Error && /^[a-z_]{1,40}$/.test(error.message)
        ? error.message
        : failureReason(error);

/**
 * Writes the findings as alerts: one live row per condition, however many runs see it, and a
 * row whose condition is gone is resolved. Alerts about a loan that could not be read this time
 * are left as they are.
 */
export async function recordFindings(
  db: Db,
  findings: readonly Finding[],
  unread: ReadonlySet<string>,
  now: Date,
): Promise<Outcome["alerts"]> {
  let raised = 0;
  for (const finding of findings) {
    const [row] = await db
      .insert(alerts)
      .values({
        type: finding.type,
        severity: finding.severity,
        subject: finding.subject,
        loanId: finding.loanId,
        claimId: finding.claimId,
        dedupeKey: finding.dedupeKey,
        firstSeen: now,
        lastSeen: now,
      })
      .onConflictDoUpdate({
        target: alerts.dedupeKey,
        targetWhere: sql`status <> 'resolved'`,
        set: { lastSeen: now, severity: finding.severity },
      })
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    if (row?.inserted) raised += 1;
  }
  const keys = findings.map((finding) => finding.dedupeKey);
  const resolved = await db
    .update(alerts)
    .set({ status: "resolved", resolvedAt: now })
    .where(
      and(
        ne(alerts.status, "resolved"),
        keys.length > 0 ? notInArray(alerts.dedupeKey, keys) : undefined,
        unread.size > 0 ? notInArray(alerts.subject, [...unread]) : undefined,
      ),
    )
    .returning({ id: alerts.id });
  const open = await db.$count(alerts, ne(alerts.status, "resolved"));
  return { raised, resolved: resolved.length, open };
}

export async function apply(deps: ReconcileDeps, gathered: Gathered, decision: Decision): Promise<Outcome> {
  const { db, log, clock } = deps.console.saga;
  const outcome: Outcome = {
    renewed: 0,
    released: 0,
    repaid: 0,
    burnt: 0,
    failed: [],
    alerts: { raised: 0, resolved: 0, open: 0 },
  };
  const findings = [...decision.findings];

  for (const action of decision.actions) {
    const context = gathered.context.get(action.loanId);
    try {
      if (context === undefined) throw new Error("loan_not_read");
      switch (action.do) {
        case "renew":
          await renew(deps, action, context);
          outcome.renewed += 1;
          break;
        case "release":
          // The guard reads the chain again and refuses while the title is pledged to the key.
          if ((await releaseLoanClaim(deps.console, action.loanId, action.reason)) !== null)
            outcome.released += 1;
          break;
        case "repay":
          if (await repay(deps, context)) outcome.repaid += 1;
          // The title is no longer pledged to the key, so the guard lets the claim go.
          if ((await releaseLoanClaim(deps.console, action.loanId, "loan_closed")) !== null)
            outcome.released += 1;
          break;
        case "burn":
          await burn(deps, context);
          outcome.burnt += 1;
          break;
      }
    } catch (error) {
      const reason = reasonOf(error);
      outcome.failed.push(`${action.do}:${reason}`);
      if (action.do === "renew") findings.push(renewalFailed(action));
      log.warn(
        { loanId: action.loanId, action: action.do, reason },
        "a reconciliation action did not go through",
      );
    }
  }

  outcome.alerts = await recordFindings(db, findings, gathered.unread, new Date(clock()));
  return outcome;
}
