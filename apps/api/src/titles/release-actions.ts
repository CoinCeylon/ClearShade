/*
 * The release of a bank-confirmed sale (issue #43, item 11; DESIGN §5.4, §7.2).
 *
 * The buyer paid through its bank, outside the chain. Three parties then say so with one
 * ConfirmRelease, and the title moves to the buyer:
 *
 *   the buyer's bank   asks for the transaction with the hash of its payment reference, and signs
 *                      from its node with its key in the registry;
 *   the holder         says in its portal that the money has arrived ("funds received"). That is
 *                      the approval the platform's custody signs against, and nothing else is;
 *   the lender         of a pledged title signs from its node with the loan's one-time key, when
 *                      it has been paid its share. It is told that its signature is asked for.
 *
 * The two approvals may come in either order. The transaction waits, unsigned by custody, until
 * the holder has confirmed; a confirmation waits on the listing until a bank asks.
 *
 * What the platform holds of the payment is the hash the buyer's bank sent, which Cardano shows
 * anyway. It never has the reference itself, an amount, or the terms of a pledged title.
 */
import {
  buildConfirmRelease,
  CONFIRM_RELEASE_WINDOW_MS,
  findRegistryUtxo,
  findTitleUtxo,
} from "@clearshade/cardano";
import { eq } from "drizzle-orm";

import { listings } from "../db/schema.js";
import { appendEvent } from "../events/append.js";
import { ProblemError } from "../errors.js";
import {
  approveCustodySigner,
  finalise,
  findTransaction,
  type StoredSigner,
  type TransactionRow,
} from "../transactions/service.js";
import { refusal } from "./actions.js";
import { lenderOrganisationOf } from "./parties.js";
import type { ListingRow, SaleDeps } from "./sale-actions.js";

const problem = (slug: ConstructorParameters<typeof ProblemError>[0], detail: string) =>
  new ProblemError(slug, { detail });
const NOT_FOUND = () => problem("not-found", "No listing has this ID.");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function createReleaseActions(deps: SaleDeps) {
  const { db, chain, contracts, custody, now } = deps;
  const reader = { provider: chain, deployment: contracts };
  const windowMs = Math.min(deps.releaseWindowMs ?? CONFIRM_RELEASE_WINDOW_MS, CONFIRM_RELEASE_WINDOW_MS);

  async function find(id: string): Promise<ListingRow | undefined> {
    if (!UUID.test(id)) return undefined;
    const [row] = await db.select().from(listings).where(eq(listings.id, id));
    return row;
  }

  /** The listing as Cardano has it now: a bank-confirmed sale to this buyer, or the refusal. */
  async function listedOnChain(listing: ListingRow) {
    let current;
    try {
      current = await findTitleUtxo(reader, listing.titleId);
    } catch (error) {
      throw refusal(error);
    }
    const { status } = current.datum;
    if (
      status.kind !== "Listed" ||
      status.terms.settlement.kind !== "BankConfirmed" ||
      status.terms.buyer !== listing.buyerKeyHash ||
      status.terms.expiresAt !== listing.expiresAt
    )
      throw problem("conflict", "This listing is not on Cardano now.");
    return {
      holder: current.datum.holder,
      pledge: status.pledge,
      buyerBank: status.terms.settlement.buyerBank,
    };
  }

  /** The release under way for a listing: built or on its way, and not out of time. */
  async function liveRelease(listing: ListingRow): Promise<TransactionRow | undefined> {
    if (listing.releaseTransactionId === null) return undefined;
    const row = await findTransaction(db, listing.releaseTransactionId);
    if (row === undefined || !["built", "signed", "submitted", "confirmed"].includes(row.status))
      return undefined;
    if (row.status === "built" && row.validToSlot !== null && BigInt(await chain.tipSlot()) > row.validToSlot)
      return undefined;
    return row;
  }

  /** Records the holder's approval for custody, against exactly this payment reference. */
  async function holderIntent(listing: ListingRow, userId: string, paymentRef: string) {
    if (listing.sellerOrgId === null) throw NOT_FOUND();
    return custody.createIntent({
      organisationId: listing.sellerOrgId,
      approvedByUserId: userId,
      action: "confirm_release",
      titleId: listing.titleId,
      paymentRef,
    });
  }

  return {
    /**
     * "Funds received": the seller's member says the money has arrived. It is recorded on the
     * listing; if the buyer's bank has already asked for the release, custody signs it now.
     */
    async confirmFunds(input: {
      organisationId: string;
      userId: string;
      listingId: string;
      requestId?: string;
    }): Promise<{ fundsConfirmedAt: Date }> {
      const listing = await find(input.listingId);
      if (listing === undefined || listing.sellerOrgId !== input.organisationId) throw NOT_FOUND();
      if (listing.mode !== "bank_confirmed")
        throw problem("title-state", "Only a bank-confirmed sale is released by a confirmation.");
      if (listing.fundsConfirmedAt !== null) return { fundsConfirmedAt: listing.fundsConfirmedAt };
      const onChain = await listedOnChain(listing);

      const at = now();
      await db
        .update(listings)
        .set({ fundsConfirmedAt: at, fundsConfirmedByUser: input.userId, updatedAt: at })
        .where(eq(listings.id, listing.id));

      // A release that was waiting for this: custody may sign it from now on.
      const waiting = await liveRelease(listing);
      if (waiting?.status === "built" && listing.releasePaymentRef !== null)
        try {
          const intent = await holderIntent(listing, input.userId, listing.releasePaymentRef);
          if (
            intent.keyHash === onChain.holder &&
            (await approveCustodySigner(db, waiting.id, intent.keyHash, intent.intentId))
          )
            await finalise(deps.transactions, waiting.id, input.requestId);
        } catch (error) {
          throw refusal(error);
        }
      return { fundsConfirmedAt: at };
    },

    /** Item 11: the ConfirmRelease, for the buyer's bank's node to check and sign. */
    async release(input: {
      bankOrganisationId: string;
      listingId: string;
      /** blake2b-256 of the bank's payment reference. The reference itself stays with the bank. */
      paymentRef: string;
      requestId?: string;
    }): Promise<TransactionRow> {
      const listing = await find(input.listingId);
      // A sale another bank confirms, and no sale: one answer.
      if (listing === undefined || listing.buyerBankOrgId !== input.bankOrganisationId) throw NOT_FOUND();
      if (listing.mode !== "bank_confirmed")
        throw problem("title-state", "This sale is paid in tUSD-D, not confirmed by the banks.");
      if ((await liveRelease(listing)) !== undefined)
        throw problem("conflict", "A release of this listing is already under way.");

      const onChain = await listedOnChain(listing);
      let registry;
      try {
        registry = await findRegistryUtxo(reader);
      } catch (error) {
        throw refusal(error);
      }
      if (!registry.datum.banks.includes(onChain.buyerBank))
        throw problem("title-state", "The buyer's bank is no longer a bank in the registry.");

      const sellerOrg = listing.sellerOrgId;
      const custodyKey = sellerOrg === null ? undefined : await custody.keyHash(sellerOrg, "holder");
      const lenderOrg =
        onChain.pledge === null
          ? undefined
          : await lenderOrganisationOf(db, listing.titleId, onChain.pledge.lender);

      const { row } = await deps.reserveAndBuild(async (context) => {
        // Built first: it ends within the release window, and before the listing does.
        const built = await buildConfirmRelease(
          { ...context, validityWindows: { ...context.validityWindows, confirmRelease: windowMs } },
          { titleId: listing.titleId, paymentRef: input.paymentRef },
        );
        let holder: StoredSigner;
        if (onChain.holder !== custodyKey)
          // The holder keeps its own key: its wallet signs.
          holder = {
            keyHash: onChain.holder,
            role: "holder",
            source: "external",
            ...(sellerOrg === null ? {} : { organisationId: sellerOrg }),
          };
        else if (listing.fundsConfirmedByUser === null)
          // Not confirmed yet: custody has nothing to sign against, and the transaction waits.
          holder = { keyHash: onChain.holder, role: "holder", source: "custody" };
        else {
          const intent = await holderIntent(listing, listing.fundsConfirmedByUser, input.paymentRef);
          holder = { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId };
        }
        const signers: StoredSigner[] = [
          {
            keyHash: onChain.buyerBank,
            role: "bank",
            source: "external",
            organisationId: input.bankOrganisationId,
          },
          holder,
          ...(onChain.pledge === null
            ? []
            : [
                {
                  keyHash: onChain.pledge.lender,
                  role: "lender" as const,
                  source: "external" as const,
                  ...(lenderOrg === undefined ? {} : { organisationId: lenderOrg }),
                },
              ]),
        ];
        return { built, signers, createdByOrg: input.bankOrganisationId, result: null };
      });

      await db.transaction(async (tx) => {
        await tx
          .update(listings)
          .set({ releaseTransactionId: row.id, releasePaymentRef: input.paymentRef, updatedAt: now() })
          .where(eq(listings.id, listing.id));
        // The lender is asked for its signature. It is told which listing, and nothing about the payment.
        if (lenderOrg !== undefined)
          await appendEvent(tx, {
            audienceOrgId: lenderOrg,
            type: "release.signature_requested",
            titleId: listing.titleId,
            subjectId: listing.id,
            data: { listingId: listing.id, transactionId: row.id },
          });
      });
      return finalise(deps.transactions, row.id, input.requestId);
    },

    /** The release under way for a listing, for the two banks that sign it. */
    async findRelease(input: {
      bankOrganisationId: string;
      listingId: string;
    }): Promise<TransactionRow | undefined> {
      const listing = await find(input.listingId);
      if (
        listing === undefined ||
        (listing.buyerBankOrgId !== input.bankOrganisationId &&
          listing.lenderOrgId !== input.bankOrganisationId) ||
        listing.releaseTransactionId === null
      )
        return undefined;
      return findTransaction(db, listing.releaseTransactionId);
    },
  };
}
