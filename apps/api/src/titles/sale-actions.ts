/*
 * Selling a title (issue #43, items 5, 6 and 10; DESIGN §5.4, §7.2).
 *
 *   proposeListing   the holder offers a title to one buyer. An unpledged title is listed at once:
 *                    the List is built and the holder's custody key signs it. A pledged title is
 *                    only proposed: nothing is built until its lender has said what it wants.
 *   approveListing   the lender's node approves, with its share of the price (atomic swap) or the
 *                    hash of terms it agreed with the buyer's bank (bank-confirmed). Then the List
 *                    is built; the holder's custody key and the lender's one-time key sign it.
 *   buy              the buyer's own wallet pays. The Buy is built from the wallet's own outputs,
 *                    the fee sponsor has no part in it, and nobody but the buyer signs.
 *   cancelListing    the holder (custody, or its own wallet), the lender's node (its one-time key),
 *                    or anyone signed in once the listing has expired on the chain's clock, when
 *                    only the fee sponsor signs. Everyone else is refused.
 *
 * What the platform never does here:
 *   - set a lender's share itself, or list a pledged title for nothing: `lenderWaivesProceeds`
 *     reaches the builder only when the lender's node sent it;
 *   - keep the Mode A terms of a pledged title: it gets their hash from the lender and nothing else;
 *   - name the lender to the buyer: the lender's organisation is on the listing's row for the
 *     approval, and in no answer, event or error that goes to anyone else;
 *   - believe the buyer's wallet about anything but which addresses to read: its outputs are read
 *     from the chain, and its key must be the one the listing names.
 */
import {
  buildBuy,
  buildCancelListing,
  buildList,
  findTitleUtxo,
  ListingNotExpiredError,
  paymentKeyHash,
  type BuildContext,
  type BuiltTx,
  type SaleTerms,
} from "@clearshade/cardano";
import { termsHash, type ModeATerms } from "@clearshade/shared";
import { eq } from "drizzle-orm";

import type { DbTransaction } from "../db/client.js";
import { listings, organisations, titles } from "../db/schema.js";
import { appendEvent } from "../events/append.js";
import { ProblemError } from "../errors.js";
import {
  createTransaction,
  finalise,
  findTransaction,
  type StoredSigner,
  type TransactionDeps,
  type TransactionRow,
} from "../transactions/service.js";
import { PLATFORM_WINDOWS, refusal, type TitleActionDeps } from "./actions.js";
import { holderKeysOf, lenderOrganisationOf, linkedWalletOf, organisationOfHolderKey } from "./parties.js";
import { registryBanks } from "./registry.js";

const DAY_MS = 24 * 60 * 60_000;
/** A listing may run for 30 days at most. */
export const MAX_LISTING_MS = 30 * DAY_MS;

type ReserveAndBuild = <T>(
  work: (
    context: BuildContext,
    tx: DbTransaction,
  ) => Promise<{ built: BuiltTx; signers: StoredSigner[]; createdByOrg: string | null; result: T }>,
) => Promise<{ row: TransactionRow; result: T }>;

export type SaleDeps = TitleActionDeps & {
  transactions: TransactionDeps;
  exclusive: <T>(work: () => Promise<T>) => Promise<T>;
  reserveAndBuild: ReserveAndBuild;
  holderKeyOf: (organisationId: string) => Promise<string>;
};

export type ListingRow = typeof listings.$inferSelect;

const problem = (slug: ConstructorParameters<typeof ProblemError>[0], detail: string) =>
  new ProblemError(slug, { detail });
const invalid = (path: string, message: string) =>
  new ProblemError("validation-error", { errors: [{ path, message }] });
const NOT_FOUND = () => problem("not-found", "No listing has this ID.");

export type ListingProposal = {
  userId: string;
  organisationId: string;
  titleId: string;
  buyer: { organisationId: string } | { keyHash: string };
  /** POSIX milliseconds. */
  expiresAt: number;
  settlement:
    | { kind: "atomic_swap"; price: bigint }
    | {
        kind: "bank_confirmed";
        /** The buyer's bank, as a member bank of the platform: the documented way. */
        buyerBankOrganisationId?: string;
        /** Or its key in the registry. With both, they must be the same bank. */
        buyerBankKeyHash?: string;
        /** An unpledged title only: the terms the platform hashes. */
        terms?: ModeATerms;
      };
  requestId?: string;
};

export type Approval =
  | { kind: "atomic_swap"; lenderAmount: bigint; lenderWaivesProceeds?: true }
  | { kind: "bank_confirmed"; termsHash: string };

export function createSaleActions(deps: SaleDeps) {
  const { db, chain, contracts, custody, now } = deps;
  const reader = { provider: chain, deployment: contracts };

  /** The title as the chain has it now, or the problem to tell the caller. */
  async function onChain(titleId: string) {
    try {
      return await findTitleUtxo(reader, titleId);
    } catch (error) {
      throw refusal(error);
    }
  }

  /**
   * The buyer's bank of a bank-confirmed sale: its key in the registry and, where the platform
   * knows it, its organisation. The key comes from the organisation's row; that it is a bank in the
   * registry now comes from the registry, and from nowhere else.
   */
  async function buyerBankOf(named: {
    buyerBankOrganisationId?: string;
    buyerBankKeyHash?: string;
  }): Promise<{ keyHash: string; organisationId: string | null }> {
    let keyHash = named.buyerBankKeyHash;
    let organisationId: string | null = null;
    if (named.buyerBankOrganisationId !== undefined) {
      const [bank] = await db
        .select({ kind: organisations.kind, registryKeyHash: organisations.registryKeyHash })
        .from(organisations)
        .where(eq(organisations.id, named.buyerBankOrganisationId));
      if (bank === undefined || bank.kind !== "bank")
        throw invalid("buyerBankOrganisationId", "not a member bank on the platform");
      if (bank.registryKeyHash === null)
        throw invalid(
          "buyerBankOrganisationId",
          "this bank has no key in the Cardano registry on record, so it cannot confirm a payment",
        );
      if (keyHash !== undefined && keyHash !== bank.registryKeyHash)
        throw invalid("buyerBankKeyHash", "not the key on record for the bank named");
      keyHash = bank.registryKeyHash;
      organisationId = named.buyerBankOrganisationId;
    } else if (keyHash !== undefined) {
      // Named by its key alone: the organisation, if the platform knows whose key it is.
      const [bank] = await db
        .select({ id: organisations.id })
        .from(organisations)
        .where(eq(organisations.registryKeyHash, keyHash));
      organisationId = bank?.id ?? null;
    }
    if (keyHash === undefined) throw invalid("buyerBankOrganisationId", "name the buyer's bank");
    let banks: string[];
    try {
      banks = await registryBanks(db, chain, contracts);
    } catch (error) {
      throw refusal(error);
    }
    if (!banks.includes(keyHash))
      throw invalid(
        named.buyerBankOrganisationId === undefined ? "buyerBankKeyHash" : "buyerBankOrganisationId",
        "this bank's key is not a bank in the Cardano registry now",
      );
    return { keyHash, organisationId };
  }

  /** Builds the List for a listing row, with the holder signing through custody. */
  async function buildListFor(
    listing: ListingRow,
    terms: SaleTerms,
    lender: { keyHash: string; organisationId: string } | null,
    lenderWaivesProceeds: boolean,
    requestId?: string,
  ): Promise<TransactionRow> {
    const sellerOrg = listing.sellerOrgId;
    const approvedBy = listing.createdByUser;
    if (sellerOrg === null || approvedBy === null) throw NOT_FOUND();
    const { row } = await deps.reserveAndBuild(async (context) => {
      const built = await buildList(context, {
        titleId: listing.titleId,
        terms,
        // Only ever what the lender's node sent. The platform has no say in it.
        ...(lenderWaivesProceeds ? { lenderWaivesProceeds: true } : {}),
      });
      // The holder's approval is the proposal its user made; the intent is worked out from these terms.
      const intent = await custody.createIntent({
        organisationId: sellerOrg,
        approvedByUserId: approvedBy,
        action: "list",
        titleId: listing.titleId,
        terms,
      });
      const signers: StoredSigner[] = [
        { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId },
        ...(lender === null
          ? []
          : [
              {
                keyHash: lender.keyHash,
                role: "lender" as const,
                source: "external" as const,
                organisationId: lender.organisationId,
              },
            ]),
      ];
      return { built, signers, createdByOrg: lender?.organisationId ?? sellerOrg, result: null };
    });
    await db
      .update(listings)
      .set({ transactionId: row.id, status: "listed", updatedAt: now() })
      .where(eq(listings.id, listing.id));
    return finalise(deps.transactions, row.id, requestId);
  }

  /** A listing by its ID. */
  async function findListing(id: string): Promise<ListingRow | undefined> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return undefined;
    const [row] = await db.select().from(listings).where(eq(listings.id, id));
    return row;
  }

  return {
    findListing,

    /** The key hashes that are banks in the Cardano registry now. */
    registryBankKeys: (): Promise<string[]> => registryBanks(db, chain, contracts),

    /** Item 5: the holder offers a title to one buyer. */
    async proposeListing(
      input: ListingProposal,
    ): Promise<{ listingId: string; status: string; transactionId?: string }> {
      const [title] = await db.select().from(titles).where(eq(titles.titleId, input.titleId));
      if (
        title === undefined ||
        !(await holderKeysOf(db, input.organisationId)).includes(title.holderKeyHash)
      )
        throw problem("not-found", "No title has this ID.");
      const ahead = input.expiresAt - now().getTime();
      if (ahead <= 0 || ahead > MAX_LISTING_MS)
        throw invalid("expiresAt", "in the future, and no more than 30 days away");

      // The chain decides what the title is now, not the platform's row.
      const current = await onChain(input.titleId);
      const { status } = current.datum;
      if (status.kind === "Listed")
        throw problem("title-state", "The title is already listed: cancel that listing first.");
      const pledged = status.kind === "Pledged";

      let buyerKey: string;
      let buyerOrg: string | null;
      if ("keyHash" in input.buyer) {
        buyerKey = input.buyer.keyHash;
        buyerOrg = (await organisationOfHolderKey(db, buyerKey)) ?? null;
      } else {
        const [buyer] = await db
          .select()
          .from(organisations)
          .where(eq(organisations.id, input.buyer.organisationId));
        if (buyer === undefined || (buyer.kind !== "importer" && buyer.kind !== "exporter"))
          throw invalid("buyerOrganisationId", "not an organisation that can hold a title");
        buyerOrg = buyer.id;
        const wallet = await linkedWalletOf(db, buyer.id);
        if (wallet !== undefined) buyerKey = wallet.keyHash;
        // An atomic swap is paid by the buyer's own wallet: without one linked there is no key to offer it to.
        else if (input.settlement.kind === "atomic_swap")
          throw invalid("buyerOrganisationId", "this organisation has not linked a wallet to pay with");
        else buyerKey = await deps.holderKeyOf(buyer.id);
      }
      if (buyerKey === current.datum.holder) throw invalid("buyer", "the buyer already holds the title");

      let lenderOrg: string | null = null;
      if (pledged) {
        lenderOrg = (await lenderOrganisationOf(db, input.titleId, status.pledge.lender)) ?? null;
        // A pledge the platform did not build: it cannot ask anyone to approve.
        if (lenderOrg === null)
          throw problem("title-state", "The title is pledged, and its lender is not known to the platform.");
      }

      let ownTerms: { terms: ModeATerms; salt: string; hash: string } | undefined;
      let buyerBank: { keyHash: string; organisationId: string | null } | undefined;
      if (input.settlement.kind === "bank_confirmed") {
        const { settlement } = input;
        buyerBank = await buyerBankOf(settlement);
        // The terms of a pledged title are the lender's to hash. The platform takes none of them.
        if (pledged && settlement.terms !== undefined)
          throw invalid("terms", "never sent for a pledged title: its lender approves with their hash");
        if (!pledged) {
          if (settlement.terms === undefined)
            throw invalid("terms", "required for a title that is not pledged");
          if (settlement.terms.lender_amount !== 0)
            throw invalid("terms.lender_amount", "0 for a title that is not pledged: there is no lender");
          const salt = deps.random(32);
          ownTerms = {
            terms: settlement.terms,
            salt: Buffer.from(salt).toString("hex"),
            hash: Buffer.from(termsHash(salt, settlement.terms)).toString("hex"),
          };
        }
      }

      const base = {
        titleId: input.titleId,
        buyerKeyHash: buyerKey,
        expiresAt: BigInt(input.expiresAt),
        sellerOrgId: input.organisationId,
        createdByUser: input.userId,
        buyerOrgId: buyerOrg,
        lenderOrgId: lenderOrg,
        pledged,
        createdAt: now(),
        updatedAt: now(),
      };
      const [listing] = await db
        .insert(listings)
        .values(
          input.settlement.kind === "atomic_swap"
            ? {
                ...base,
                mode: "atomic_swap",
                price: input.settlement.price,
                // Unpledged: nobody else has a share. Pledged: unknown until the lender says.
                lenderAmount: pledged ? null : 0n,
                status: pledged ? "awaiting_lender" : "listed",
              }
            : {
                ...base,
                mode: "bank_confirmed",
                buyerBankKeyHash: buyerBank?.keyHash ?? "",
                buyerBankOrgId: buyerBank?.organisationId ?? null,
                ...(ownTerms === undefined
                  ? { status: "awaiting_lender" }
                  : {
                      // Unpledged only (and a constraint refuses anything else): the operator sees these.
                      modeATerms: ownTerms.terms,
                      termsSalt: ownTerms.salt,
                      termsHash: ownTerms.hash,
                      status: "listed",
                    }),
              },
        )
        .returning();
      if (listing === undefined) throw new Error("the listing was not stored");

      if (pledged && lenderOrg !== null) {
        await db.transaction((tx) =>
          appendEvent(tx, {
            audienceOrgId: lenderOrg,
            type: "listing.approval_requested",
            titleId: input.titleId,
            subjectId: listing.id,
            data: { listingId: listing.id },
          }),
        );
        return { listingId: listing.id, status: "awaiting_lender" };
      }
      try {
        const row = await buildListFor(
          listing,
          {
            buyer: buyerKey,
            expiresAt: BigInt(input.expiresAt),
            settlement:
              input.settlement.kind === "atomic_swap"
                ? { kind: "AtomicSwap", price: input.settlement.price, lenderAmount: 0n }
                : {
                    kind: "BankConfirmed",
                    buyerBank: buyerBank?.keyHash ?? "",
                    termsHash: ownTerms?.hash ?? "",
                  },
          },
          null,
          false,
          input.requestId,
        );
        return { listingId: listing.id, status: "pending", transactionId: row.id };
      } catch (error) {
        // Nothing was built: the proposal is closed, so that it does not stand as an offer.
        await db
          .update(listings)
          .set({ status: "withdrawn", updatedAt: now() })
          .where(eq(listings.id, listing.id));
        throw error;
      }
    },

    /** Item 6: the lender's node approves the sale of a title pledged to it. */
    async approveListing(input: {
      bankOrganisationId: string;
      listingId: string;
      approval: Approval;
      requestId?: string;
    }): Promise<TransactionRow> {
      const listing = await findListing(input.listingId);
      // Another bank's listing, and no listing: one answer.
      if (listing === undefined || listing.lenderOrgId !== input.bankOrganisationId) throw NOT_FOUND();
      const earlier =
        listing.transactionId === null ? undefined : await findTransaction(db, listing.transactionId);
      const open =
        listing.status === "awaiting_lender" ||
        // Its List ran out of time or was refused before it landed: the lender may approve again.
        (listing.status === "listed" && (earlier?.status === "expired" || earlier?.status === "failed"));
      if (!open) throw problem("conflict", "The listing is not waiting for its lender.");
      if (listing.expiresAt <= BigInt(now().getTime())) throw problem("conflict", "The listing has expired.");

      const current = await onChain(listing.titleId);
      const { status } = current.datum;
      if (status.kind !== "Pledged") throw problem("title-state", "The title is not pledged now.");
      const { approval } = input;
      if (
        (listing.mode === "atomic_swap") !== (approval.kind === "atomic_swap") ||
        (approval.kind === "atomic_swap" &&
          (approval.lenderAmount < 0n || approval.lenderAmount > (listing.price ?? 0n)))
      )
        throw invalid(
          approval.kind === "atomic_swap" ? "lenderAmount" : "termsHash",
          "not an approval of this listing",
        );

      const terms: SaleTerms =
        approval.kind === "atomic_swap"
          ? {
              buyer: listing.buyerKeyHash,
              expiresAt: listing.expiresAt,
              settlement: {
                kind: "AtomicSwap",
                price: listing.price ?? 0n,
                lenderAmount: approval.lenderAmount,
              },
            }
          : {
              buyer: listing.buyerKeyHash,
              expiresAt: listing.expiresAt,
              settlement: {
                kind: "BankConfirmed",
                buyerBank: listing.buyerBankKeyHash ?? "",
                termsHash: approval.termsHash,
              },
            };
      // What the lender approved is on the row before anything is built from it.
      await db
        .update(listings)
        .set(
          approval.kind === "atomic_swap"
            ? { lenderAmount: approval.lenderAmount, updatedAt: now() }
            : { termsHash: approval.termsHash, updatedAt: now() },
        )
        .where(eq(listings.id, listing.id));
      return buildListFor(
        listing,
        terms,
        // The one-time key of the loan signs, from the lender's node and from nobody else.
        { keyHash: status.pledge.lender, organisationId: input.bankOrganisationId },
        approval.kind === "atomic_swap" && approval.lenderWaivesProceeds === true,
        input.requestId,
      );
    },

    /** Item 10: the Buy for the buyer's own wallet. */
    async buy(input: {
      organisationId: string;
      listingId: string;
      changeAddress: string;
      usedAddresses?: string[];
    }): Promise<TransactionRow> {
      const listing = await findListing(input.listingId);
      const own = await holderKeysOf(db, input.organisationId);
      // A listing offered to someone else does not exist for this caller.
      if (
        listing === undefined ||
        (listing.buyerOrgId !== input.organisationId && !own.includes(listing.buyerKeyHash))
      )
        throw NOT_FOUND();
      if (listing.mode !== "atomic_swap")
        throw problem("title-state", "This sale is settled by the banks, not by a payment here.");
      // The wallet that pays is the key the listing names: whatever address the caller sends must be that key's.
      const payerKey = paymentKeyHash(input.changeAddress);
      if (payerKey !== listing.buyerKeyHash)
        throw invalid("changeAddress", "not an address of the key this title is offered to");

      const current = await onChain(listing.titleId);
      const { status } = current.datum;
      if (
        status.kind !== "Listed" ||
        status.terms.settlement.kind !== "AtomicSwap" ||
        status.terms.buyer !== payerKey
      )
        throw problem("title-state", "The title is not offered to this key for a payment in tUSD-D now.");
      const { price } = status.terms.settlement;

      // The wallet's outputs, read from the chain: nothing the caller says about them is used.
      const addresses = [...new Set([input.changeAddress, ...(input.usedAddresses ?? [])])].filter(
        (address) => paymentKeyHash(address) === payerKey,
      );
      const seen = new Set<string>();
      const outputs: Awaited<ReturnType<typeof chain.fetchAddressUTxOs>> = [];
      for (const address of addresses.slice(0, 20))
        for (const utxo of await chain.fetchAddressUTxOs(address)) {
          const ref = `${utxo.input.txHash}#${utxo.input.outputIndex}`;
          if (seen.has(ref) || utxo.output.address !== address) continue;
          seen.add(ref);
          outputs.push(utxo);
        }
      const lovelaceOf = (utxo: (typeof outputs)[number]) =>
        BigInt(utxo.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0");
      const adaOnly = outputs
        .filter(
          (utxo) =>
            utxo.output.amount.every((held) => held.unit === "lovelace") && lovelaceOf(utxo) >= 5_000_000n,
        )
        .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : 1));
      const [collateral] = adaOnly;
      const tusd = `${contracts.deposit.policyId}${contracts.deposit.assetName}`;
      const held = outputs.reduce(
        (sum, utxo) => sum + BigInt(utxo.output.amount.find((item) => item.unit === tusd)?.quantity ?? "0"),
        0n,
      );
      // The price is public on Cardano; saying how much is missing tells the buyer nothing new.
      if (held < price)
        throw problem(
          "insufficient-funds",
          `The wallet holds ${held} tUSD-D base units; the price is ${price}.`,
        );
      if (collateral === undefined)
        throw problem(
          "insufficient-funds",
          "The wallet has no ADA-only output of at least 5 ADA to put up as collateral.",
        );
      const spendable = outputs.filter((utxo) => utxo !== collateral);

      try {
        return await deps.exclusive(() =>
          db.transaction(async (tx) => {
            const built = await buildBuy(
              {
                network: contracts.network,
                deployment: contracts,
                provider: chain,
                slotConfig: deps.slotConfig,
                // The fee sponsor has no part in a Buy: nothing of it is offered to the builder.
                sponsor: {
                  address: deps.sponsor.address,
                  keyHash: deps.sponsor.keyHash,
                  utxos: [],
                  collateral,
                },
                validityWindows: PLATFORM_WINDOWS,
                demoMode: deps.demoMode,
              },
              {
                titleId: listing.titleId,
                payer: { address: input.changeAddress, utxos: spendable, collateral },
              },
            );
            const row = await createTransaction(tx, built, {
              // The buyer alone signs, from its own wallet.
              signers: [
                {
                  keyHash: payerKey,
                  role: "buyer",
                  source: "external",
                  organisationId: input.organisationId,
                },
              ],
              sponsorInputs: [],
              createdByOrg: input.organisationId,
              now: now(),
            });
            await tx
              .update(listings)
              .set({ buyTransactionId: row.id, updatedAt: now() })
              .where(eq(listings.id, listing.id));
            return row;
          }),
        );
      } catch (error) {
        throw refusal(error);
      }
    },

    /**
     * Item 7: cancel a listing. A proposal that never reached Cardano is closed without a
     * transaction, by its seller only. A listing on Cardano is cancelled by a CancelListing.
     */
    async cancelListing(input: {
      organisationId: string;
      /** The person who asks, when a person does: the holder's approval of the custody signature. */
      userId?: string;
      listingId: string;
      requestId?: string;
    }): Promise<{ listing: ListingRow; row?: TransactionRow }> {
      const listing = await findListing(input.listingId);
      if (listing === undefined) throw NOT_FOUND();
      const isSeller = listing.sellerOrgId === input.organisationId;
      const isLender = listing.lenderOrgId === input.organisationId;
      const forbidden = () =>
        problem("forbidden", "Only the holder or the lender may cancel this listing now.");

      const earlier =
        listing.transactionId === null ? undefined : await findTransaction(db, listing.transactionId);
      if (listing.status === "withdrawn") throw problem("conflict", "The listing is closed.");
      const neverBuilt =
        listing.status === "awaiting_lender" ||
        earlier === undefined ||
        earlier.status === "failed" ||
        earlier.status === "expired";
      if (neverBuilt) {
        // Nothing is on Cardano: the seller takes its proposal back. Nobody else has anything to cancel.
        if (!isSeller) throw isLender ? problem("conflict", "The listing is not on Cardano.") : forbidden();
        const [closed] = await db
          .update(listings)
          .set({ status: "withdrawn", updatedAt: now() })
          .where(eq(listings.id, listing.id))
          .returning();
        return { listing: closed ?? listing };
      }

      const current = await onChain(listing.titleId);
      const { status } = current.datum;
      // The listing on Cardano must be this one: the same buyer, the same end.
      if (
        status.kind !== "Listed" ||
        status.terms.buyer !== listing.buyerKeyHash ||
        status.terms.expiresAt !== listing.expiresAt
      )
        throw problem("conflict", "This listing is not on Cardano now.");

      const { userId } = input;
      const ownKeys = isSeller ? await holderKeysOf(db, input.organisationId) : [];
      const asHolder = isSeller && ownKeys.includes(current.datum.holder);
      const inCustody =
        asHolder && current.datum.holder === (await custody.keyHash(input.organisationId, "holder"));
      // A custody signature needs a person's approval; a key cannot give it.
      const holderCanSign = asHolder && (!inCustody || userId !== undefined);
      const asLender = isLender && status.pledge !== null;
      const expired = listing.expiresAt < BigInt(now().getTime());
      if (!expired && !holderCanSign && !asLender) throw forbidden();

      const build = (by: "holder" | "lender" | "expiry") =>
        deps.reserveAndBuild(async (context) => {
          const built = await buildCancelListing(context, { titleId: listing.titleId, by });
          let signers: StoredSigner[] = [];
          if (by === "lender" && status.pledge !== null)
            signers = [
              {
                keyHash: status.pledge.lender,
                role: "lender",
                source: "external",
                organisationId: input.organisationId,
              },
            ];
          else if (by === "holder" && inCustody && userId !== undefined) {
            const intent = await custody.createIntent({
              organisationId: input.organisationId,
              approvedByUserId: userId,
              action: "cancel_listing",
              titleId: listing.titleId,
            });
            signers = [
              { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId },
            ];
          } else if (by === "holder")
            // The holder's own wallet signs.
            signers = [
              {
                keyHash: current.datum.holder,
                role: "holder",
                source: "external",
                organisationId: input.organisationId,
              },
            ];
          return { built, signers, createdByOrg: input.organisationId, result: null };
        });

      let built: { row: TransactionRow } | undefined;
      if (expired)
        try {
          // After the end anyone may cancel, and only the fee sponsor signs.
          built = await build("expiry");
        } catch (error) {
          // The platform's clock is past the end and the chain's is not yet: the parties may still sign.
          if (!(error instanceof ListingNotExpiredError)) throw error;
          if (!holderCanSign && !asLender)
            throw problem("conflict", "The listing has not expired on Cardano yet.");
        }
      built ??= await build(holderCanSign ? "holder" : "lender");
      await db
        .update(listings)
        .set({ cancelTransactionId: built.row.id, updatedAt: now() })
        .where(eq(listings.id, listing.id));
      return { listing, row: await finalise(deps.transactions, built.row.id, input.requestId) };
    },
  };
}
