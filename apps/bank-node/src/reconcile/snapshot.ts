/*
 * What reconciliation looks at (#40, step 1): for every loan of this bank that could still need
 * something, what the bank's database, the Midnight registry and Cardano each say about it.
 *
 * Every chain fact is read from the chain itself. The claim's time is Midnight's latest block
 * time and the pledge's time is the time of Cardano's tip; the node's own time is used only to
 * tell how long a case has been waiting.
 */
import { slotToPosixMs } from "@clearshade/cardano/codecs";
import { and, eq, inArray, ne } from "drizzle-orm";

import type { ChainUtxo, TitleUtxo } from "../chain/reader.js";
import type { ConsoleDeps } from "../console/context.js";
import { chainTxs, claims, listings, loans, oneTimeKeys, sagas } from "../db/schema.js";
import type { SagaData } from "../saga/types.js";
import type { Snapshot, Subject } from "./decide.js";

/** Moves the expiry of the claim under `key`, and resolves when the transaction is final. */
export type RenewClaim = (input: {
  key: Uint8Array;
  claimSecret: Uint8Array;
  newExpiresAt: bigint;
}) => Promise<{ txId: string; txHash: string }>;

/** What the job needs beyond the console's own dependencies. */
export type ReconcileDeps = {
  console: ConsoleDeps;
  /**
   * Moves a claim's expiry in the registry: the registry client's `renewClaim` (#27). On a node
   * it is always there; it throws while the Midnight wallet is still syncing. Left out (a test,
   * a tool that only reads), a renewal that is due raises an alert instead of going unnoticed.
   */
  renewClaim?: RenewClaim;
  /**
   * Every title on Cardano that is pledged to one of these key hashes, found by the title
   * policy's tokens. Left out, pledges that no loan of the bank uses are not looked for.
   */
  titlesPledgedTo?: (keyHashes: readonly string[]) => Promise<{ titleId: string; keyHash: string }[]>;
};

/** The payment of a sale, as the chain shows it at the loan's one-time key. */
export type Payment = { output: ChainUtxo; quantity: bigint; spent: boolean };

/** What `apply.ts` needs to act on one loan, beside the decision. */
export type LoanContext = {
  loanId: string;
  titleId: string | null;
  claim: typeof claims.$inferSelect | null;
  key: { accountIndex: number; keyHash: string } | null;
  listingId: string | null;
  payment: Payment | null;
};

export type Gathered = {
  snapshot: Snapshot;
  context: Map<string, LoanContext>;
  /** Loans whose chain facts could not be read this time: nothing is decided about them. */
  unread: Set<string>;
};

/** The enterprise address, in hexadecimal, of a key on a test network. */
export const keyAddressHex = (keyHash: string): string => `60${keyHash}`;

/** How many outputs of a purchase are looked at for the payment. A Buy has four or five. */
const OUTPUTS_READ = 8;

const OPEN = ["approved", "active", "enforced", "repaid", "refused", "declined"] as const;

/**
 * Whether a title that left the pledge was bought, and what the purchase paid the loan's key.
 * The title is Active, held by the listing's buyer, and the transaction that made that output
 * also made one at the key's own address holding the token: the validator let the Buy through
 * only with the lender paid in the same transaction, and this reads the result.
 */
async function paymentOf(
  deps: ConsoleDeps,
  title: TitleUtxo,
  keyHash: string,
  buyer: string,
): Promise<Payment | null> {
  const unit = deps.deposit?.unit;
  if (unit === undefined || title.datum.status.kind !== "Active" || title.datum.holder !== buyer) return null;
  const refs = Array.from({ length: OUTPUTS_READ }, (_, outputIndex) => ({
    txHash: title.ref.txHash,
    outputIndex,
  }));
  const address = keyAddressHex(keyHash);
  for (const output of await deps.saga.chain.outputs(refs)) {
    const quantity = output.assets.get(unit) ?? 0n;
    if (output.address === address && quantity > 0n) return { output, quantity, spent: output.spent };
  }
  return null;
}

export async function gather(deps: ReconcileDeps): Promise<Gathered> {
  const { db, chain, midnight, cardano, clock, log } = deps.console.saga;

  // The two chains' own times first. Without them nothing can be judged, and the run fails.
  const nowMn = await midnight.reader.latestBlockTime();
  const maxClaimLife = await midnight.maxClaimLife();
  const tip = await chain.tipSlot();
  const nowMs = cardano === null ? clock() : Number(slotToPosixMs(tip, cardano.slotConfig));

  const loanRows = await db
    .select()
    .from(loans)
    .where(inArray(loans.status, [...OPEN]));
  const ids = loanRows.map((loan) => loan.id);
  const none = ids.length === 0;
  const claimRows = none ? [] : await db.select().from(claims).where(inArray(claims.loanId, ids));
  const keyRows = none
    ? []
    : await db
        .select()
        .from(oneTimeKeys)
        .where(and(inArray(oneTimeKeys.loanId, ids), eq(oneTimeKeys.usedFor, "pledge")));
  const sagaRows = none ? [] : await db.select().from(sagas).where(inArray(sagas.loanId, ids));
  const listingRows = none
    ? []
    : await db
        .select()
        .from(listings)
        .where(
          and(inArray(listings.loanId, ids), eq(listings.role, "lender"), eq(listings.mode, "atomic_swap")),
        );
  const burns = none
    ? []
    : await db
        .select({ loanId: chainTxs.loanId })
        .from(chainTxs)
        .where(
          and(inArray(chainTxs.loanId, ids), eq(chainTxs.kind, "tusd_burn"), ne(chainTxs.status, "expired")),
        );
  const burning = new Set(burns.map((row) => row.loanId));

  const subjects: Subject[] = [];
  const context = new Map<string, LoanContext>();
  const unread = new Set<string>();

  for (const loan of loanRows) {
    const claim = claimRows.find((row) => row.loanId === loan.id) ?? null;
    const closed = loan.status === "repaid" || loan.status === "refused" || loan.status === "declined";
    const key = keyRows.find((row) => row.loanId === loan.id) ?? null;
    const sales = listingRows.filter((row) => row.loanId === loan.id);
    // A closed loan whose claim is given up has nothing left on either chain, unless it was
    // repaid by a sale whose tokens are still to be burnt.
    const claimGone = claim === null || claim.status === "released";
    const burnOpen = loan.status === "repaid" && sales.length > 0 && !burning.has(loan.id);
    if (closed && claimGone && !burnOpen) continue;

    const saga = sagaRows.find((row) => row.loanId === loan.id) ?? null;
    try {
      const onChain =
        claim === null || claim.status === "released" ? null : await midnight.reader.readClaim(claim.key);
      const title = loan.titleId === null ? null : await chain.titleByToken(loan.titleId);
      const status = title?.datum.status;
      const pledge = status !== undefined && status.kind !== "Active" ? status.pledge : null;
      const pledgeHeld = key !== null && pledge !== null && pledge.lender === key.keyHash;

      let payment: Payment | null = null;
      let listingId: string | null = null;
      if (title !== null && key !== null && !pledgeHeld)
        for (const sale of sales) {
          payment = await paymentOf(deps.console, title, key.keyHash, sale.buyer);
          if (payment !== null) {
            listingId = sale.id;
            break;
          }
        }

      subjects.push({
        loan: {
          id: loan.id,
          status: loan.status,
          collateralMethod: loan.collateralMethod,
          enforceableAfter: loan.enforceableAfter,
        },
        claim:
          claim === null
            ? null
            : {
                id: claim.id,
                status: claim.status,
                onChain:
                  onChain === null
                    ? null
                    : { registeredAt: onChain.registeredAt, expiresAt: onChain.expiresAt },
              },
        pledgeHeld,
        soldAndPaid: payment !== null,
        burnDue: payment !== null && !payment.spent && !burning.has(loan.id),
        saga:
          saga === null
            ? null
            : {
                state: saga.state as NonNullable<Subject["saga"]>["state"],
                compensating:
                  saga.state === "running" && (saga.data as SagaData).compensatingFrom !== undefined,
                changedAtMs: saga.updatedAt.getTime(),
              },
      });
      context.set(loan.id, {
        loanId: loan.id,
        titleId: loan.titleId,
        claim,
        key: key === null ? null : { accountIndex: key.accountIndex, keyHash: key.keyHash },
        listingId,
        payment,
      });
    } catch (error) {
      // One loan that cannot be read does not stop the others; its alerts stay as they are.
      unread.add(loan.id);
      log.warn(
        { loanId: loan.id, reason: error instanceof Error ? error.name : "error" },
        "a loan could not be compared with the chains",
      );
    }
  }

  // Pledges on a key of this bank that no loan uses: a key that was never tied to a loan.
  let unknownPledges: { titleId: string; keyHash: string }[] = [];
  if (deps.titlesPledgedTo !== undefined) {
    const all = await db
      .select({ keyHash: oneTimeKeys.keyHash, loanId: oneTimeKeys.loanId })
      .from(oneTimeKeys)
      .where(eq(oneTimeKeys.usedFor, "pledge"));
    const known = new Set(loanRows.map((loan) => loan.titleId));
    const found = await deps.titlesPledgedTo(all.map((row) => row.keyHash));
    unknownPledges = found.filter((pledge) => {
      const owner = all.find((row) => row.keyHash === pledge.keyHash);
      return owner === undefined || owner.loanId === null || !known.has(pledge.titleId);
    });
  }

  return {
    snapshot: { nowMn, nowMs, localNowMs: clock(), maxClaimLife, subjects, unknownPledges },
    context,
    unread,
  };
}
