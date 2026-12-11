/*
 * Surrender: the holder gives the title back to the carrier at the port, and the carrier burns it
 * (issue #43; DESIGN §5.4). Two steps, two approvals, one transaction:
 *
 *   requestSurrender   the holder asks. A row in `surrender_requests`, an event to the carrier.
 *                      Nothing is built and nothing is signed, so nothing can run out of time while
 *                      the carrier decides.
 *   approveSurrender   the carrier's member approves. Only now is the Surrender built, and only now
 *                      are the two custody intents opened: the carrier's, for the member who
 *                      approves, and the holder's, for the member who asked. Both keys sign at once.
 *                      A holder that keeps its own key is not in custody: the answer names the
 *                      transaction, and its wallet signs it.
 *   surrenderForWallet the Surrender for the holder's own wallet: the one built at the approval
 *                      while it can still be signed, and a new one after that. A transaction's
 *                      validity is never extended; the carrier's approval of the request stands.
 *
 * A custody intent is approved by a member, here as everywhere: an API key cannot approve.
 */
import { buildSurrender, findTitleUtxo } from "@clearshade/cardano";
import { and, eq } from "drizzle-orm";

import { surrenderRequests, titles } from "../db/schema.js";
import { appendEvent } from "../events/append.js";
import { ProblemError } from "../errors.js";
import {
  finalise,
  findTransaction,
  type StoredSigner,
  type TransactionRow,
} from "../transactions/service.js";
import { refusal } from "./actions.js";
import { holderKeysOf, organisationOfHolderKey } from "./parties.js";
import type { SaleDeps } from "./sale-actions.js";

const problem = (slug: ConstructorParameters<typeof ProblemError>[0], detail: string) =>
  new ProblemError(slug, { detail });
const NO_TITLE = () => problem("not-found", "No title has this ID.");

type SurrenderRequestRow = typeof surrenderRequests.$inferSelect;

export function createSurrenderActions(deps: SaleDeps) {
  const { db, chain, contracts, custody, now } = deps;
  const reader = { provider: chain, deployment: contracts };

  /** The title as Cardano has it now: Active, or the refusal. */
  async function activeOnChain(titleId: string) {
    let current;
    try {
      current = await findTitleUtxo(reader, titleId);
    } catch (error) {
      throw refusal(error);
    }
    if (current.datum.status.kind !== "Active")
      throw problem("title-state", "Only a title that is neither pledged nor listed can be surrendered.");
    return current.datum;
  }

  /** Whether a transaction can still be signed or is on its way. */
  async function live(transactionId: string | null): Promise<TransactionRow | undefined> {
    if (transactionId === null) return undefined;
    const row = await findTransaction(db, transactionId);
    if (row === undefined || !["built", "signed", "submitted", "confirmed"].includes(row.status))
      return undefined;
    if (row.status === "built" && row.validToSlot !== null && BigInt(await chain.tipSlot()) > row.validToSlot)
      return undefined;
    return row;
  }

  /**
   * Builds the Surrender for an approved request, with the carrier's custody intent for the member
   * who approved it and the holder's for the member who asked, or the holder's own wallet.
   */
  async function build(
    request: SurrenderRequestRow,
    carrierOrgId: string,
    approvedByUserId: string,
    requestId?: string,
  ): Promise<{ row: TransactionRow; holderSigns: "custody" | "wallet" }> {
    const datum = await activeOnChain(request.titleId);
    // The request is the holder's: a title that has changed hands since is not surrendered on it.
    if (!(await holderKeysOf(db, request.requestedByOrg)).includes(datum.holder))
      throw problem("conflict", "The title is no longer held by the organisation that asked.");
    const inCustody = datum.holder === (await custody.keyHash(request.requestedByOrg, "holder"));

    const { row } = await deps.reserveAndBuild(async (context) => {
      const built = await buildSurrender(context, { titleId: request.titleId });
      const carrier = await custody.createIntent({
        organisationId: carrierOrgId,
        approvedByUserId,
        action: "approve_surrender",
        titleId: request.titleId,
      });
      let holder: StoredSigner;
      if (inCustody) {
        // Opened now, not when the holder asked: it cannot have run out while the carrier decided.
        const intent = await custody.createIntent({
          organisationId: request.requestedByOrg,
          approvedByUserId: request.requestedByUser,
          action: "request_surrender",
          titleId: request.titleId,
        });
        holder = { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId };
      } else
        holder = {
          keyHash: datum.holder,
          role: "holder",
          source: "external",
          organisationId: request.requestedByOrg,
        };
      return {
        built,
        signers: [
          holder,
          { keyHash: carrier.keyHash, role: "carrier", source: "custody", intentId: carrier.intentId },
        ],
        createdByOrg: carrierOrgId,
        result: null,
      };
    });
    await db
      .update(surrenderRequests)
      .set({ transactionId: row.id, updatedAt: now() })
      .where(eq(surrenderRequests.id, request.id));
    return {
      row: await finalise(deps.transactions, row.id, requestId),
      holderSigns: inCustody ? "custody" : "wallet",
    };
  }

  return {
    /** The holder asks the carrier to take the title back. Nothing is built. */
    async requestSurrender(input: {
      userId: string;
      organisationId: string;
      titleId: string;
    }): Promise<{ requestId: string; requestedAt: Date }> {
      const [title] = await db.select().from(titles).where(eq(titles.titleId, input.titleId));
      if (
        title === undefined ||
        !(await holderKeysOf(db, input.organisationId)).includes(title.holderKeyHash)
      )
        throw NO_TITLE();
      const datum = await activeOnChain(input.titleId);
      if (!(await holderKeysOf(db, input.organisationId)).includes(datum.holder)) throw NO_TITLE();
      const [open] = await db
        .select({ id: surrenderRequests.id })
        .from(surrenderRequests)
        .where(and(eq(surrenderRequests.titleId, input.titleId), eq(surrenderRequests.status, "requested")));
      if (open !== undefined) throw problem("conflict", "The carrier has already been asked.");

      const at = now();
      return db.transaction(async (tx) => {
        const [row] = await tx
          .insert(surrenderRequests)
          .values({
            titleId: input.titleId,
            requestedByOrg: input.organisationId,
            requestedByUser: input.userId,
            createdAt: at,
            updatedAt: at,
          })
          .returning();
        if (row === undefined) throw new Error("the surrender request was not stored");
        // The carrier is told which title and which request. The bill's number is its own already.
        await appendEvent(tx, {
          audienceOrgId: title.carrierOrgId,
          type: "surrender.requested",
          titleId: input.titleId,
          subjectId: row.id,
          data: { requestId: row.id },
        });
        return { requestId: row.id, requestedAt: at };
      });
    },

    /** The carrier's member approves: the Surrender is built and the custody keys sign. */
    async approveSurrender(input: {
      userId: string;
      organisationId: string;
      titleId: string;
      surrenderRequestId: string;
      requestId?: string;
    }): Promise<{ row: TransactionRow; holderSigns: "custody" | "wallet" }> {
      const [title] = await db.select().from(titles).where(eq(titles.titleId, input.titleId));
      // Another carrier's title, and no title: one answer.
      if (title === undefined || title.carrierOrgId !== input.organisationId) throw NO_TITLE();
      const [request] = await db
        .select()
        .from(surrenderRequests)
        .where(
          and(
            eq(surrenderRequests.id, input.surrenderRequestId),
            eq(surrenderRequests.titleId, input.titleId),
          ),
        );
      if (request === undefined) throw problem("not-found", "No surrender request has this ID.");
      if (request.status !== "requested")
        throw problem("conflict", "This surrender request is not waiting for an approval.");

      const result = await build(request, input.organisationId, input.userId, input.requestId);
      const at = now();
      await db.transaction(async (tx) => {
        await tx
          .update(surrenderRequests)
          .set({ status: "approved", approvedByUser: input.userId, approvedAt: at, updatedAt: at })
          .where(eq(surrenderRequests.id, request.id));
        await appendEvent(tx, {
          audienceOrgId: request.requestedByOrg,
          type: "surrender.approved",
          titleId: input.titleId,
          subjectId: request.id,
          data: { requestId: request.id, transactionId: result.row.id },
        });
      });
      return result;
    },

    /**
     * The Surrender for the holder's own wallet, once the carrier has approved: the one under way,
     * or a new one when that can no longer be signed.
     */
    async surrenderForWallet(input: {
      organisationId: string;
      titleId: string;
      requestId?: string;
    }): Promise<TransactionRow> {
      const [title] = await db.select().from(titles).where(eq(titles.titleId, input.titleId));
      const [request] = await db
        .select()
        .from(surrenderRequests)
        .where(
          and(
            eq(surrenderRequests.titleId, input.titleId),
            eq(surrenderRequests.requestedByOrg, input.organisationId),
            eq(surrenderRequests.status, "approved"),
          ),
        );
      if (
        title === undefined ||
        (await organisationOfHolderKey(db, title.holderKeyHash)) !== input.organisationId
      )
        throw NO_TITLE();
      if (request === undefined || request.approvedByUser === null)
        throw problem("conflict", "The carrier has not approved a surrender of this title.");
      const current = await live(request.transactionId);
      if (current !== undefined) return current;
      // Out of time: rebuilt on the approval the carrier's member gave to this request.
      return (await build(request, title.carrierOrgId, request.approvedByUser, input.requestId)).row;
    },
  };
}
