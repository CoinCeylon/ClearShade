/*
 * The on-chain actions on a title, as the platform starts them (issue #32): Issue, Transfer and
 * Pledge. Each one
 *
 *   1. reserves one fee output and one collateral output of the fee sponsor, under a database lock;
 *   2. builds the transaction with the builders of @clearshade/cardano, which read the title and
 *      the registry from the chain, evaluate the scripts and return it unsigned;
 *   3. records, for every key the platform holds, the custody intent of the approved request.
 *      The intent is worked out from the request and the chain, never from the built transaction;
 *      custody later signs the built transaction only if it is exactly what the intent allows;
 *   4. stores the transaction with who must sign it, in the same database transaction as the
 *      reservation, and then lets the transaction service collect the witnesses.
 *
 * The validity window is the platform's choice, not the builders' default: a transaction custody
 * signs must end before its intent does (15 minutes), so every action here is built to be valid
 * for 10 minutes. A window is never extended; an expired transaction is built again.
 *
 * This file loads Mesh (through the builders). The server imports it only when the chain, the
 * fee sponsor and custody are all configured.
 */
import {
  buildIssue,
  buildPledge,
  buildTransfer,
  ChainStateError,
  findRegistryUtxo,
  InvalidStateError,
  readTransaction,
  ScriptEvaluationError,
  slotToPosixMs,
  TITLE_LOVELACE,
  ValidityWindowError,
  type BuildContext,
  type BuiltTx,
  type ChainProvider,
  type DeployedContracts,
  type SlotConfig,
} from "@clearshade/cardano";
import {
  blCommitment,
  docCommitment,
  hex,
  normaliseBlNumber,
  type TitleIssueRequest,
} from "@clearshade/shared";
import { and, desc, eq, sql } from "drizzle-orm";

import {
  addressToHex,
  CustodyRefusal,
  type ChainReader as CustodyChainReader,
  type Custody,
} from "../custody/index.js";
import { databaseErrorCode } from "../db/cli.js";
import type { Db, DbTransaction } from "../db/client.js";
import { aiChecks, financingRequests, organisations, titles, transactions } from "../db/schema.js";
import { ProblemError } from "../errors.js";
import { pickOutputs, SponsorError, type FeeSponsor } from "../sponsor/sponsor.js";
import { createLenderActions } from "./lender-actions.js";
import { createReleaseActions } from "./release-actions.js";
import { createSaleActions } from "./sale-actions.js";
import { createSurrenderActions } from "./surrender-actions.js";
import {
  createTransaction,
  finalise,
  lockSponsorPool,
  oneAtATime,
  reservedSponsorOutputs,
  type StoredSigner,
  type TransactionDeps,
  type TransactionRow,
} from "../transactions/service.js";

/** How long a transaction the platform builds stays valid: ten minutes, inside custody's 15-minute intent. */
export const PLATFORM_WINDOW_MS = 10 * 60_000;

/**
 * The window of every purpose the platform builds for. ConfirmRelease too: the builders would give
 * it two hours, but a bank's node signs nothing that stays valid for more than ten minutes, so a
 * release that outlives that is rebuilt rather than kept open.
 */
export const PLATFORM_WINDOWS = {
  issue: PLATFORM_WINDOW_MS,
  transfer: PLATFORM_WINDOW_MS,
  list: PLATFORM_WINDOW_MS,
  buy: PLATFORM_WINDOW_MS,
  cancelListing: PLATFORM_WINDOW_MS,
  enforce: PLATFORM_WINDOW_MS,
  releasePledge: PLATFORM_WINDOW_MS,
  confirmRelease: PLATFORM_WINDOW_MS,
  surrender: PLATFORM_WINDOW_MS,
} as const;
const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;

/** The chain as the actions use it: what the builders read, and the tip. */
export type TitleChain = ChainProvider;

export type TitleActionDeps = {
  db: Db;
  chain: TitleChain;
  contracts: DeployedContracts;
  slotConfig: SlotConfig;
  sponsor: FeeSponsor;
  custody: Custody;
  demoMode: boolean;
  /**
   * How long a ConfirmRelease stays valid: the builder's two hours unless set shorter. Custody
   * refuses one that outlives its two-hour intent, whatever is set here.
   */
  releaseWindowMs?: number;
  now: () => Date;
  random: (size: number) => Uint8Array;
};

type Mesh = Awaited<ReturnType<TitleChain["fetchAddressUTxOs"]>>[number];

/** Custody's two reads of the chain, over the provider the builders use. */
export function custodyReaderOver(chain: TitleChain, contracts: DeployedContracts): CustodyChainReader {
  const forCustody = (utxo: Mesh) => ({
    address: addressToHex(utxo.output.address),
    lovelace: BigInt(utxo.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0"),
    assets: utxo.output.amount
      .filter((held) => held.unit !== "lovelace")
      .map((held) => ({
        policyId: held.unit.slice(0, 56),
        assetName: held.unit.slice(56),
        quantity: BigInt(held.quantity),
      })),
    inlineDatum: utxo.output.plutusData ?? null,
  });
  return {
    output: async (ref) => {
      const [utxo] = await chain.fetchUTxOs(ref.txHash, ref.outputIndex);
      return utxo === undefined ? null : forCustody(utxo);
    },
    titleUtxo: async (titleId) => {
      const unit = `${contracts.title.policyId}${titleId}`;
      // Asked by the token; that the answer really holds it is checked here, and its address by custody.
      const holding = (await chain.fetchAddressUTxOs(contracts.title.address, unit)).filter((utxo) =>
        utxo.output.amount.some((held) => held.unit === unit),
      );
      const [utxo] = holding;
      if (utxo === undefined || holding.length > 1) return null;
      return { ...forCustody(utxo), ref: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex } };
    },
  };
}

const problem = (slug: ConstructorParameters<typeof ProblemError>[0], detail: string) =>
  new ProblemError(slug, { detail });

/**
 * What a builder or custody refused, as the problem the caller is told. The words are the
 * builder's own, which speak of the title's state and never of a bill, a salt or a bank.
 */
export function refusal(error: unknown): unknown {
  if (error instanceof InvalidStateError) {
    if (error.code === "not-in-registry")
      return problem("carrier-not-in-registry", "The carrier's key is not a carrier in the registry.");
    if (error.code === "bad-funds")
      return problem("sponsor-pool-exhausted", "No fee sponsor output is free.");
    return problem("title-state", error.message);
  }
  if (error instanceof ChainStateError)
    return problem("title-state", "The title is not on the chain as a title.");
  if (error instanceof ScriptEvaluationError)
    return problem("script-evaluation-failed", error.evaluatorMessage.slice(0, 1000));
  if (error instanceof ValidityWindowError) return problem("title-state", error.message);
  if (error instanceof SponsorError && error.code === "pool-exhausted")
    return problem("sponsor-pool-exhausted", "No fee sponsor output is free. Try again shortly.");
  // Two requests for one bill at the same moment: the second finds the first's row.
  if (databaseErrorCode(error) === "23505")
    return problem("conflict", "A title exists for this bill of lading.");
  if (error instanceof CustodyRefusal) {
    const notYours = ["not-the-holder", "not-the-carrier", "approver-not-a-member", "title-not-found"];
    if (notYours.includes(error.code)) return problem("not-found", "No title has this ID.");
    if (error.code.startsWith("financing-request"))
      return problem("forbidden", "No open financing request allows this.");
    return problem("title-state", `Custody refused the request: ${error.code}.`);
  }
  return error;
}

export type IssueInput = {
  /** The carrier's person who issues. */
  userId: string;
  organisationId: string;
  request: TitleIssueRequest;
  /** The bill of lading PDF's SHA-256, 32 bytes. */
  documentSha256: Uint8Array;
  /** Stores the sealed PDF once the title row exists. Throws if it cannot. */
  storeDocument(titleId: string): Promise<void>;
  requestId?: string;
};

export type Started = { transactionId: string; txHash: string };

export type PledgeInput = {
  bankOrganisationId: string;
  titleId: string;
  financingRequestId?: string;
  lender: string;
  claimCommitment: string;
  reportHash: string;
  enforceableAfter: number;
  requestId?: string;
};

export type TitleActions = ReturnType<typeof createTitleActions>;

export function createTitleActions(deps: TitleActionDeps) {
  const { db, chain, contracts, custody, sponsor, now } = deps;

  // Building and signing each hold one database connection while custody uses another. One at a
  // time in this process, so that a burst of requests cannot take every connection and wait for more.
  const exclusive = oneAtATime();
  const transactionDeps: TransactionDeps = {
    db,
    chain,
    custody,
    sponsor,
    titleAddress: contracts.title.address,
    readTransaction,
    now,
    exclusive,
  };

  /**
   * Reserves the sponsor's outputs, builds, and stores, all under the sponsor lock: two requests
   * at once never get the same output.
   */
  async function reserveAndBuild<T>(
    work: (
      context: BuildContext,
      tx: DbTransaction,
    ) => Promise<{
      built: BuiltTx;
      signers: StoredSigner[];
      createdByOrg: string | null;
      result: T;
    }>,
  ): Promise<{ row: TransactionRow; result: T }> {
    try {
      return await exclusive(() =>
        db.transaction(async (tx) => {
          await lockSponsorPool(tx);
          const reserved = await reservedSponsorOutputs(tx);
          const reservation = pickOutputs(await chain.fetchAddressUTxOs(sponsor.address), reserved);
          const context: BuildContext = {
            network: contracts.network,
            deployment: contracts,
            provider: chain,
            slotConfig: deps.slotConfig,
            sponsor: {
              address: sponsor.address,
              keyHash: sponsor.keyHash,
              utxos: [reservation.fee],
              collateral: reservation.collateral,
            },
            validityWindows: PLATFORM_WINDOWS,
            demoMode: deps.demoMode,
          };
          const { built, signers, createdByOrg, result } = await work(context, tx);
          const row = await createTransaction(tx, built, {
            signers: [...signers, { keyHash: sponsor.keyHash, role: "feeSponsor", source: "sponsor" }],
            sponsorInputs: reservation.refs,
            createdByOrg,
            now: now(),
          });
          return { row, result };
        }),
      );
    } catch (error) {
      throw refusal(error);
    }
  }

  const organisation = async (id: string) =>
    (await db.select().from(organisations).where(eq(organisations.id, id)))[0];

  /** The key an organisation holds titles with. Made on first use: an organisation gets its key when it gets its first title. */
  async function holderKeyOf(organisationId: string): Promise<string> {
    const found = await custody.keyHash(organisationId, "holder");
    if (found !== undefined) return found;
    return (await custody.generateKey({ organisationId, purpose: "holder" })).keyHash;
  }

  const saleDeps = { ...deps, transactions: transactionDeps, exclusive, reserveAndBuild, holderKeyOf };
  const sale = createSaleActions(saleDeps);
  const lender = createLenderActions(saleDeps);
  const release = createReleaseActions(saleDeps);
  const surrender = createSurrenderActions(saleDeps);

  return {
    ...sale,
    ...lender,
    ...release,
    ...surrender,
    transactions: transactionDeps,

    /** When a slot begins, as a date; undefined for a slot the network's clock cannot place. */
    slotToDate: (slot: bigint): Date | undefined => {
      try {
        return new Date(Number(slotToPosixMs(Number(slot), deps.slotConfig)));
      } catch {
        return undefined;
      }
    },

    /** Issue: the carrier mints a title for a bill of lading into the title script's address. */
    async issue(input: IssueInput): Promise<Started & { titleId: string }> {
      const { request } = input;
      const carrierOrg = await organisation(input.organisationId);
      const holderOrg = await organisation(request.holderOrganisationId);
      if (holderOrg === undefined || holderOrg.kind !== "exporter")
        throw new ProblemError("validation-error", {
          errors: [{ path: "holderOrganisationId", message: "not an exporter on the platform" }],
        });
      const carrierKey = await custody.keyHash(input.organisationId, "carrier_member");
      if (carrierOrg === undefined || carrierKey === undefined)
        throw problem("carrier-not-in-registry", "The carrier has no key in the registry.");
      // The registry, read from the chain: the carrier's key must be in it, and its code is the bill's.
      let registry;
      try {
        registry = await findRegistryUtxo({ provider: chain, deployment: contracts });
      } catch (error) {
        throw refusal(error);
      }
      const entry = registry.datum.carriers.find((carrier) => carrier.keyHash === carrierKey);
      if (entry === undefined)
        throw problem("carrier-not-in-registry", "The carrier's key is not a carrier in the registry.");

      const blNumberNormalised = normaliseBlNumber(request.blNumber);
      // A row left by an Issue that failed or expired is not a title: the bill can be issued again.
      const abandoned = sql`${titles.status} = 'issuing' and not exists (
        select 1 from ${transactions} where ${transactions.titleId} = ${titles.titleId}
          and ${transactions.status} in ('built', 'signed', 'submitted', 'confirmed'))`;
      const sameBill = and(
        eq(titles.carrierCode, entry.code),
        eq(titles.blNumberNormalised, blNumberNormalised),
      );
      await db.delete(titles).where(and(sameBill, abandoned));
      const [taken] = await db.select({ titleId: titles.titleId }).from(titles).where(sameBill);
      if (taken !== undefined) throw problem("conflict", "A title exists for this bill of lading.");

      const holderKey = await holderKeyOf(request.holderOrganisationId);
      const blSalt = deps.random(32);
      const docSalt = deps.random(32);
      const commitments = {
        blCommitment: hex(blCommitment(blSalt, request.blNumber)),
        docCommitment: hex(docCommitment(docSalt, input.documentSha256)),
      };

      const { row, result } = await reserveAndBuild(async (context, tx) => {
        const built = await buildIssue(context, { carrier: carrierKey, holder: holderKey, ...commitments });
        const [seed] = context.sponsor.utxos;
        if (seed === undefined) throw new SponsorError("pool-exhausted", "no fee sponsor output is free");
        // The carrier's own action: recorded from the request, with the seed that names the title.
        const intent = await custody.createIntent({
          organisationId: input.organisationId,
          approvedByUserId: input.userId,
          action: "issue",
          seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
          holder: holderKey,
          ...commitments,
          lovelace: TITLE_LOVELACE,
        });
        const { holderOrganisationId: _holder, ...bill } = request;
        void _holder;
        // The same seed names the same title: an earlier Issue from it that failed left a row to replace.
        await tx.delete(titles).where(and(eq(titles.titleId, built.titleId), abandoned));
        await tx.insert(titles).values({
          titleId: built.titleId,
          carrierOrgId: input.organisationId,
          carrierKeyHash: carrierKey,
          holderKeyHash: holderKey,
          status: "issuing",
          blNumber: request.blNumber,
          carrierCode: entry.code,
          blNumberNormalised,
          blDetails: bill,
          blSalt: hex(blSalt),
          docSalt: hex(docSalt),
          docSha256: hex(input.documentSha256),
          createdAt: now(),
          updatedAt: now(),
        });
        return {
          built,
          signers: [{ keyHash: carrierKey, role: "carrier", source: "custody", intentId: intent.intentId }],
          createdByOrg: input.organisationId,
          result: built.titleId,
        };
      });

      try {
        await input.storeDocument(result);
      } catch (error) {
        // No document, no title: the built transaction is closed and what it reserved is free again.
        await db
          .update(transactions)
          .set({ status: "failed", error: "document-store-failed", updatedAt: now() })
          .where(and(eq(transactions.id, row.id), eq(transactions.status, "built")));
        throw error;
      }
      await finalise(transactionDeps, row.id, input.requestId);
      return { titleId: result, transactionId: row.id, txHash: row.txHash ?? "" };
    },

    /** Transfer: the holder endorses an Active title to a new holder. */
    async transfer(input: {
      userId: string;
      organisationId: string;
      titleId: string;
      newHolder: { keyHash: string } | { organisationId: string };
      requestId?: string;
    }): Promise<Started> {
      let newHolder: string;
      if ("keyHash" in input.newHolder) newHolder = input.newHolder.keyHash;
      else {
        const to = await organisation(input.newHolder.organisationId);
        if (to === undefined || (to.kind !== "exporter" && to.kind !== "importer"))
          throw new ProblemError("validation-error", {
            errors: [
              { path: "newHolderOrganisationId", message: "not an organisation that can hold a title" },
            ],
          });
        newHolder = await holderKeyOf(to.id);
      }
      const { row } = await reserveAndBuild(async (context) => {
        const built = await buildTransfer(context, { titleId: input.titleId, newHolder });
        const intent = await custody.createIntent({
          organisationId: input.organisationId,
          approvedByUserId: input.userId,
          action: "transfer",
          titleId: input.titleId,
          newHolder,
        });
        return {
          built,
          signers: [
            { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId },
          ],
          createdByOrg: input.organisationId,
          result: null,
        };
      });
      await finalise(transactionDeps, row.id, input.requestId);
      return { transactionId: row.id, txHash: row.txHash ?? "" };
    },

    /**
     * Pledge: a bank's node asks for the transaction that locks a title to its one-time key. Only
     * for an open financing request for this title addressed to that bank. The holder's key signs
     * through a custody intent bound to that request; the lender's witness comes from the node.
     */
    async pledge(input: PledgeInput): Promise<TransactionRow> {
      const open = await db
        .select({ id: financingRequests.id, reportHash: aiChecks.reportHash })
        .from(financingRequests)
        .innerJoin(aiChecks, eq(aiChecks.id, financingRequests.checkId))
        .where(
          and(
            eq(financingRequests.titleId, input.titleId),
            eq(financingRequests.bankOrgId, input.bankOrganisationId),
            eq(financingRequests.status, "open"),
            ...(input.financingRequestId === undefined
              ? []
              : [eq(financingRequests.id, input.financingRequestId)]),
          ),
        )
        .orderBy(desc(financingRequests.createdAt));
      const [request] = open;
      // No request, another bank's request, a closed one: the same answer, and it is the route that records it.
      if (request === undefined) throw problem("forbidden", "No open financing request allows this.");

      const errors: { path: string; message: string }[] = [];
      if (request.reportHash !== input.reportHash)
        errors.push({ path: "reportHash", message: "not the report shared with this request" });
      const unit = deps.demoMode ? HOUR_MS : WEEK_MS;
      const ahead = input.enforceableAfter - now().getTime();
      if (input.enforceableAfter % unit !== 0 || ahead <= 0 || ahead >= 365 * DAY_MS)
        errors.push({
          path: "enforceableAfter",
          message: `a whole ${deps.demoMode ? "hour" : "week"}, in the future and less than 365 days ahead`,
        });
      if (errors.length > 0) throw new ProblemError("validation-error", { errors });

      const pledge = {
        lender: input.lender,
        claimCommitment: input.claimCommitment,
        reportHash: input.reportHash,
        enforceableAfter: BigInt(input.enforceableAfter),
      };
      const { row } = await reserveAndBuild(async (context) => {
        // Built first: it ends ten minutes after the chain's tip, which is never later than now.
        const built = await buildPledge(context, { titleId: input.titleId, pledge });
        const intent = await custody.createPledgeIntent({
          financingRequestId: request.id,
          requestingBankOrgId: input.bankOrganisationId,
          titleId: input.titleId,
          pledge,
        });
        return {
          built,
          signers: [
            { keyHash: intent.keyHash, role: "holder", source: "custody", intentId: intent.intentId },
            // The one-time key of this loan: its witness comes from the bank's node, and from nobody else.
            {
              keyHash: input.lender,
              role: "lender",
              source: "external",
              organisationId: input.bankOrganisationId,
            },
          ],
          createdByOrg: input.bankOrganisationId,
          result: null,
        };
      });
      return row;
    },
  };
}
