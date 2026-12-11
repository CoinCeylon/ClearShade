/*
 * Titles (issue #32; DESIGN §8.2).
 *
 *   POST /v1/titles                           the carrier issues a title (multipart: `data` and `document`)
 *   GET  /v1/titles                           the caller's organisation's titles, cursor-paged, by status
 *   GET  /v1/titles/{id}                      one title, to its parties only
 *   POST /v1/titles/{id}/transfer             the holder endorses it to a new holder
 *   POST /v1/titles/{id}/pledge-transactions  a bank's node asks for the Pledge transaction
 *
 * Who is a party to a title: the carrier that issued it, the organisation that holds it, and a
 * bank the exporter sent a financing request for it. To anyone else a title does not exist (404).
 * The bill-number salt goes to the carrier and the holder only; a bank gets it once, in the
 * financing request the exporter addressed to it, and never from here.
 *
 * Every POST follows the Idempotency-Key contract: a repeat returns the stored answer and builds
 * nothing. The on-chain work is in titles/actions.ts; without a chain provider, a fee sponsor and
 * custody configured, these POSTs answer 503.
 */
import { randomBytes, randomUUID } from "node:crypto";

import multipart from "@fastify/multipart";
import {
  hex,
  KeyHash,
  Hex32,
  MAX_DOCUMENT_BYTES,
  SEAL_IV_BYTES,
  sealDocument,
  sha256,
  startsAsPdf,
  TitleId,
  TitleIssueRequest,
} from "@clearshade/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { and, desc, eq, inArray, lt, or, sql } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { holderKeysOf, organisationOfHolderKey } from "../../titles/parties.js";
import {
  documents,
  financingRequests,
  organisations,
  surrenderRequests,
  titleEvents,
  titles,
  transactions,
} from "../../db/schema.js";
import {
  dependencyUnavailable,
  notFound,
  ProblemError,
  problemResponses,
  validationError,
} from "../../errors.js";
import { presentTransaction } from "../../transactions/service.js";
import { PendingTransaction } from "./transactions.js";

const PAGE_DEFAULT = 50;
const PAGE_MAX = 200;

/** A title's status as the portals show it. `retired` is a surrendered title; `surrender_requested` an active one whose holder asked. */
export const TITLE_VIEW_STATUSES = [
  "issuing",
  "active",
  "pledged",
  "listed",
  "surrender_requested",
  "retired",
] as const;

const Party = z.looseObject({ name: z.string(), address: z.string().optional() });

const TitleSummary = z.strictObject({
  id: TitleId,
  status: z.enum(TITLE_VIEW_STATUSES),
  pledged: z.boolean(),
  listed: z.boolean(),
  blNumber: z.string(),
  vessel: z.looseObject({ name: z.string() }),
  voyage: z.string(),
  holder: z.strictObject({
    organisationId: z.string(),
    name: z.string(),
    keyHash: KeyHash.optional(),
  }),
  issuedAt: z.iso.datetime(),
  issueTxHash: Hex32.nullable(),
  surrenderRequest: z
    .strictObject({ id: z.string(), requestedAt: z.iso.datetime(), approvedAt: z.iso.datetime().optional() })
    .optional(),
  /** With `holder=`: when the key came to hold the title. */
  acquiredAt: z.iso.datetime().optional(),
  /** The Surrender built once the carrier approved: the one a holder's own wallet signs. */
  surrenderTransactionId: z.uuid().optional(),
});

const TitlePage = z
  .strictObject({ items: z.array(TitleSummary), nextCursor: z.string().nullable() })
  .describe("The caller's organisation's titles, newest first.");

const TitleDetail = TitleSummary.extend({
  bl: z.strictObject({
    portOfLoading: z.string(),
    portOfDischarge: z.string(),
    shipper: Party,
    consignee: Party,
    notifyParty: Party.optional(),
    containers: z.array(z.string()),
    shippedOnBoardDate: z.string(),
  }),
  carrierCode: z.string(),
  docSalt: Hex32.optional().describe(
    "Travels with the bill: with it and the PDF anyone can check the document commitment.",
  ),
  blSalt: Hex32.optional().describe(
    "To the carrier and the holder only. Never to a bank: a bank gets it in a financing request.",
  ),
  documentSha256: Hex32.optional(),
  history: z.array(z.strictObject({ kind: z.string(), at: z.iso.datetime(), txHash: Hex32.optional() })),
  indexedAt: z.iso.datetime(),
  pendingTransactionId: z.string().optional(),
}).describe("One title, to one of its parties.");

const Issued = z
  .strictObject({ titleId: TitleId, transactionId: z.uuid(), txHash: Hex32 })
  .describe(
    "The title's transaction was built and signed; the worker submits it. Follow it at /v1/transactions/{transactionId}.",
  );

const Started = z
  .strictObject({ transactionId: z.uuid(), txHash: Hex32 })
  .describe("The transaction was built and signed; the worker submits it.");

const TransferBody = z
  .union([
    z.strictObject({ newHolder: KeyHash.describe("The new holder's key hash.") }),
    z.strictObject({
      newHolderOrganisationId: z.uuid().describe("An organisation on the platform: its holder key is used."),
    }),
  ])
  .describe("Who the title goes to.");

const PledgeBody = z.strictObject({
  lender: KeyHash.describe("The one-time key hash that will hold the pledge. Never the bank's known key."),
  claimCommitment: Hex32,
  reportHash: Hex32.describe("The hash of the check report shared with the financing request."),
  enforceableAfter: z
    .number()
    .int()
    .positive()
    .describe("POSIX milliseconds: a whole week (a whole hour in demo mode)."),
  financingRequestId: z
    .uuid()
    .optional()
    .describe("Which request, when the bank has more than one open for this title."),
});

const ListQuery = z.strictObject({
  holder: KeyHash.optional().describe(
    "Only the caller's organisation's titles that this key holds: its custody key, or the wallet it linked.",
  ),
  status: z.enum(["active", "pledged", "listed", "surrender_requested", "retired"]).optional(),
  cursor: z.string().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(PAGE_DEFAULT),
});

const IdParams = z.strictObject({ id: TitleId });

type TitleRow = typeof titles.$inferSelect;

/**
 * A title whose output on Cardano the indexer could not read (`invalid_datum`) is kept out of every
 * list: nothing can be done with it, and the portals have no word for it. Its one address answers
 * 422 `title-state`. The operator learns of it from the indexer's alert, not from here.
 */
const READABLE = sql`${titles.status} <> 'invalid_datum'`;

export const titleRoutes: FastifyPluginAsyncZod = async (app) => {
  const { db } = app.deps;
  await app.register(multipart, {
    limits: { fileSize: MAX_DOCUMENT_BYTES, files: 1, fields: 4, parts: 5, fieldSize: 64 * 1024 },
  });

  const actions = () => {
    const configured = app.deps.titleActions;
    if (configured === undefined)
      throw dependencyUnavailable("The chain provider, the fee sponsor or custody is not configured.");
    return configured;
  };

  /** How the caller's organisation stands to a title, or undefined when it is no party to it. */
  async function partyTo(
    title: TitleRow,
    organisationId: string,
  ): Promise<"carrier" | "holder" | "bank" | undefined> {
    if (title.carrierOrgId === organisationId) return "carrier";
    if ((await holderKeysOf(db, organisationId)).includes(title.holderKeyHash)) return "holder";
    const [request] = await db
      .select({ id: financingRequests.id })
      .from(financingRequests)
      .where(
        and(eq(financingRequests.titleId, title.titleId), eq(financingRequests.bankOrgId, organisationId)),
      )
      .limit(1);
    return request === undefined ? undefined : "bank";
  }

  async function summaries(rows: TitleRow[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((row) => row.titleId);
    const issued = await db
      .select({ titleId: titleEvents.titleId, txHash: titleEvents.txHash, blockTime: titleEvents.blockTime })
      .from(titleEvents)
      .where(and(inArray(titleEvents.titleId, ids), eq(titleEvents.kind, "issued")));
    const issueTxs = await db
      .select({ titleId: transactions.titleId, txHash: transactions.txHash })
      .from(transactions)
      .where(and(inArray(transactions.titleId, ids), eq(transactions.purpose, "issue")));
    const requests = await db
      .select()
      .from(surrenderRequests)
      .where(
        and(
          inArray(surrenderRequests.titleId, ids),
          inArray(surrenderRequests.status, ["requested", "approved"]),
        ),
      );
    const holders = new Map<string, { organisationId: string; name: string }>();
    for (const keyHash of new Set(rows.map((row) => row.holderKeyHash))) {
      const organisationId = await organisationOfHolderKey(db, keyHash);
      if (organisationId === undefined) continue;
      const [found] = await db
        .select({ name: organisations.name })
        .from(organisations)
        .where(eq(organisations.id, organisationId));
      holders.set(keyHash, { organisationId, name: found?.name ?? "" });
    }
    return rows.map((row) => {
      const datum = row.datum as { status?: { kind?: string; pledge?: unknown } } | null;
      const request = requests.find((candidate) => candidate.titleId === row.titleId);
      const event = issued.find((candidate) => candidate.titleId === row.titleId);
      const details = row.blDetails as { vessel?: { name?: string }; voyage?: string };
      const status: (typeof TITLE_VIEW_STATUSES)[number] =
        row.status === "surrendered"
          ? "retired"
          : row.status === "active" && request !== undefined
            ? "surrender_requested"
            : row.status === "invalid_datum"
              ? // Never reached: such a title is kept out of every answer (see UNREADABLE below).
                "issuing"
              : row.status;
      const holder = holders.get(row.holderKeyHash);
      return {
        id: row.titleId,
        status,
        pledged: row.status === "pledged" || (row.status === "listed" && datum?.status?.pledge != null),
        listed: row.status === "listed",
        blNumber: row.blNumber,
        vessel: { name: details.vessel?.name ?? "" },
        voyage: details.voyage ?? "",
        // The key is public on Cardano; the organisation behind it is told to the title's parties only.
        holder: {
          organisationId: holder?.organisationId ?? "",
          name: holder?.name ?? "",
          keyHash: row.holderKeyHash,
        },
        issuedAt: (event?.blockTime ?? row.createdAt).toISOString(),
        issueTxHash:
          event?.txHash ?? issueTxs.find((candidate) => candidate.titleId === row.titleId)?.txHash ?? null,
        ...(request === undefined
          ? {}
          : {
              surrenderRequest: {
                id: request.id,
                requestedAt: request.createdAt.toISOString(),
                ...(request.approvedAt === null ? {} : { approvedAt: request.approvedAt.toISOString() }),
              },
              ...(request.transactionId === null ? {} : { surrenderTransactionId: request.transactionId }),
            }),
      };
    });
  }

  app.post(
    "/titles",
    {
      config: { permission: "title:issue", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Issue a title for a bill of lading. Carrier only.",
        description:
          "`multipart/form-data` with two parts: `data`, the bill's details as JSON, and `document`, the bill of lading as a PDF of at most 10 MiB. The platform builds the Issue transaction, the carrier's custody key and the fee sponsor sign it, and the worker submits it.",
        security: [{ session: [] }],
        consumes: ["multipart/form-data"],
        response: { 202: Issued, ...problemResponses(400, 401, 403, 409, 413, 415, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      // A custody key signs for an approval a person gave. A system's key cannot stand in for one.
      if (principal.kind !== "user")
        throw new ProblemError("forbidden", { detail: "A signed-in carrier user issues a title." });
      const { documentFiles } = app.deps;
      const key = app.config.DOCUMENT_ENCRYPTION_KEY;
      if (documentFiles === undefined || key === undefined)
        throw dependencyUnavailable("Document storage is not configured.");
      const titleActions = actions();
      if (!request.isMultipart())
        throw new ProblemError("unsupported-media-type", { detail: "Send multipart/form-data." });

      let data: unknown;
      let pdf: Uint8Array | undefined;
      try {
        for await (const part of request.parts()) {
          if (part.type === "file") {
            if (part.fieldname !== "document")
              throw validationError([{ path: part.fieldname, message: "an unknown part" }]);
            const bytes = await part.toBuffer();
            if (part.file.truncated) throw new ProblemError("payload-too-large");
            pdf = new Uint8Array(bytes);
          } else if (part.fieldname === "data" && typeof part.value === "string") {
            try {
              data = JSON.parse(part.value) as unknown;
            } catch {
              throw validationError([{ path: "data", message: "not JSON" }]);
            }
          } else throw validationError([{ path: part.fieldname, message: "an unknown part" }]);
        }
      } catch (error) {
        if (error instanceof ProblemError) throw error;
        const code = (error as { code?: string }).code ?? "";
        if (code === "FST_REQ_FILE_TOO_LARGE") throw new ProblemError("payload-too-large");
        throw validationError([{ path: "body", message: "not a readable multipart body" }]);
      }
      const parsed = TitleIssueRequest.safeParse(data);
      if (!parsed.success)
        throw validationError(
          parsed.error.issues.map((issue) => ({
            path: `data.${issue.path.join(".")}`,
            message: issue.message,
          })),
        );
      if (pdf === undefined || !startsAsPdf(pdf))
        throw new ProblemError("unsupported-media-type", { detail: "The `document` part must be a PDF." });
      const bill = pdf;
      const digest = sha256(bill);

      const issued = await titleActions.issue({
        userId: principal.userId,
        organisationId: principal.organisationId,
        request: parsed.data,
        documentSha256: digest,
        requestId: request.id,
        // The bill itself: hashed, sealed, and only then written. What is stored is ciphertext.
        storeDocument: async (titleId) => {
          const documentId = randomUUID();
          const iv = Uint8Array.from((app.deps.random ?? randomBytes)(SEAL_IV_BYTES));
          const sealed = await sealDocument(
            { bytes: key, version: app.config.DOCUMENT_ENCRYPTION_KEY_VERSION },
            { documentId, titleId, type: "bill_of_lading", sha256: hex(digest) },
            bill,
            iv,
          );
          await documentFiles.write(documentId, sealed.ciphertext);
          try {
            await db.insert(documents).values({
              id: documentId,
              titleId,
              organisationId: principal.organisationId,
              type: "bill_of_lading",
              filename: "bill_of_lading.pdf",
              sha256: hex(digest),
              sizeBytes: bill.length,
              storageKey: documentId,
              encryption: sealed.encryption,
              createdAt: app.now(),
            });
          } catch (error) {
            await documentFiles.remove(documentId).catch(() => undefined);
            throw error;
          }
        },
      });
      await audit(request, "title.issue", { type: "title", id: issued.titleId }, "success", {
        transactionId: issued.transactionId,
      });
      return reply.code(202).send(issued);
    },
  );

  app.get(
    "/titles",
    {
      config: { permission: "title:read" },
      schema: {
        tags: ["Titles"],
        summary: "The titles the caller's organisation issued, holds, or was asked to finance.",
        security: [{ session: [] }, { apiKey: [] }],
        querystring: ListQuery,
        response: { 200: TitlePage, ...problemResponses(400, 401, 403) },
      },
    },
    async (request) => {
      const principal = request.principal;
      if (principal.kind === "public") throw notFound();
      const organisationId = principal.organisationId;
      const holderKeys = await holderKeysOf(db, organisationId);
      const { holder } = request.query;
      if (holder !== undefined) {
        // A key that is not this organisation's holds nothing of its titles: the answer is empty.
        if (!holderKeys.includes(holder)) return { items: [], nextCursor: null };
        const held = await db
          .select()
          .from(titles)
          .where(and(eq(titles.holderKeyHash, holder), READABLE, sql`${titles.status} <> 'issuing'`))
          .orderBy(desc(titles.createdAt), desc(titles.titleId))
          .limit(PAGE_MAX);
        const acquired =
          held.length === 0
            ? []
            : await db
                .select({
                  titleId: titleEvents.titleId,
                  kind: titleEvents.kind,
                  blockTime: titleEvents.blockTime,
                })
                .from(titleEvents)
                .where(
                  and(
                    inArray(
                      titleEvents.titleId,
                      held.map((row) => row.titleId),
                    ),
                    inArray(titleEvents.kind, ["sold", "transferred", "enforced"]),
                  ),
                )
                .orderBy(titleEvents.blockHeight, titleEvents.txIndex);
        const items = (await summaries(held)).map((item) => {
          const last = acquired.findLast((event) => event.titleId === item.id);
          return { ...item, acquiredAt: (last?.blockTime ?? new Date(item.issuedAt)).toISOString() };
        });
        return { items, nextCursor: null };
      }
      const mine = or(
        eq(titles.carrierOrgId, organisationId),
        ...(holderKeys.length === 0 ? [] : [inArray(titles.holderKeyHash, holderKeys)]),
        sql`exists (select 1 from ${financingRequests} where ${financingRequests.titleId} = ${titles.titleId} and ${financingRequests.bankOrgId} = ${organisationId})`,
      );
      const { status, cursor, limit } = request.query;
      const openRequest = sql`exists (select 1 from ${surrenderRequests} where ${surrenderRequests.titleId} = ${titles.titleId} and ${surrenderRequests.status} in ('requested', 'approved'))`;
      const byStatus =
        status === undefined
          ? undefined
          : status === "retired"
            ? eq(titles.status, "surrendered")
            : status === "surrender_requested"
              ? and(eq(titles.status, "active"), openRequest)
              : status === "active"
                ? and(eq(titles.status, "active"), sql`not ${openRequest}`)
                : eq(titles.status, status);
      let before: Date | undefined;
      if (cursor !== undefined) {
        const time = Number(Buffer.from(cursor, "base64url").toString("latin1"));
        if (!Number.isSafeInteger(time))
          throw validationError([{ path: "cursor", message: "not a cursor of this list" }]);
        before = new Date(time);
      }
      const rows = await db
        .select()
        .from(titles)
        .where(and(mine, READABLE, byStatus, before === undefined ? undefined : lt(titles.createdAt, before)))
        .orderBy(desc(titles.createdAt), desc(titles.titleId))
        .limit(limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      return {
        items: await summaries(page),
        nextCursor:
          rows.length > limit && last !== undefined
            ? Buffer.from(String(last.createdAt.getTime())).toString("base64url")
            : null,
      };
    },
  );

  app.get(
    "/titles/:id",
    {
      config: { permission: "title:read" },
      schema: {
        tags: ["Titles"],
        summary: "One title with its on-chain state and history. Parties only.",
        security: [{ session: [] }, { apiKey: [] }],
        params: IdParams,
        response: { 200: TitleDetail, ...problemResponses(400, 401, 403, 404) },
      },
    },
    async (request) => {
      const principal = request.principal;
      const [title] = await db.select().from(titles).where(eq(titles.titleId, request.params.id));
      const party =
        title === undefined || principal.kind === "public"
          ? undefined
          : await partyTo(title, principal.organisationId);
      // No such title, and a title of others: one answer.
      if (title === undefined || party === undefined) throw notFound("No title has this ID.");
      if (title.status === "invalid_datum")
        throw new ProblemError("title-state", {
          detail:
            "This title's output on Cardano cannot be read as a title. Nothing can be done with it here.",
        });
      const [summary] = await summaries([title]);
      if (summary === undefined) throw notFound("No title has this ID.");
      const events = await db
        .select({
          kind: titleEvents.kind,
          txHash: titleEvents.txHash,
          blockTime: titleEvents.blockTime,
          createdAt: titleEvents.createdAt,
        })
        .from(titleEvents)
        .where(eq(titleEvents.titleId, title.titleId))
        .orderBy(titleEvents.blockHeight, titleEvents.txIndex);
      const [pending] = await db
        .select({ id: transactions.id })
        .from(transactions)
        .where(
          and(
            eq(transactions.titleId, title.titleId),
            inArray(transactions.status, ["built", "signed", "submitted"]),
          ),
        )
        .orderBy(desc(transactions.createdAt))
        .limit(1);
      const bill = title.blDetails as Record<string, unknown>;
      const text = (value: unknown) => (typeof value === "string" ? value : "");
      const partyOf = (value: unknown) => {
        const parsed = Party.safeParse(value);
        return parsed.success ? parsed.data : { name: "" };
      };
      return {
        ...summary,
        bl: {
          portOfLoading: text(bill.portOfLoading),
          portOfDischarge: text(bill.portOfDischarge),
          shipper: partyOf(bill.shipper),
          consignee: partyOf(bill.consignee),
          ...(bill.notifyParty === undefined ? {} : { notifyParty: partyOf(bill.notifyParty) }),
          containers: Array.isArray(bill.containers)
            ? bill.containers.filter((item) => typeof item === "string")
            : [],
          shippedOnBoardDate: text(bill.shippedOnBoardDate),
        },
        carrierCode: title.carrierCode,
        docSalt: title.docSalt,
        // The salt that opens the bill-number commitment: the carrier and the holder have it; a bank does not get it here.
        ...(party === "carrier" || party === "holder" ? { blSalt: title.blSalt } : {}),
        documentSha256: title.docSha256,
        history: events.map((event) => ({
          kind: event.kind,
          at: (event.blockTime ?? event.createdAt).toISOString(),
          txHash: event.txHash,
        })),
        indexedAt: title.updatedAt.toISOString(),
        ...(pending === undefined ? {} : { pendingTransactionId: pending.id }),
      };
    },
  );

  app.post(
    "/titles/:id/transfer",
    {
      config: { permission: "title:transfer", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Endorse a title to a new holder. The holder only; the title must be Active.",
        security: [{ session: [] }],
        params: IdParams,
        body: TransferBody,
        response: { 202: Started, ...problemResponses(400, 401, 403, 404, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const titleActions = actions();
      const [title] = await db.select().from(titles).where(eq(titles.titleId, request.params.id));
      if (title === undefined || (await partyTo(title, principal.organisationId)) !== "holder") {
        await audit(request, "access.denied", { type: "title", id: request.params.id }, "denied", {
          permission: "title:transfer",
          reason: "not-holder",
        });
        throw notFound("No title has this ID.");
      }
      const body = request.body;
      const started = await titleActions.transfer({
        userId: principal.userId,
        organisationId: principal.organisationId,
        titleId: title.titleId,
        newHolder:
          "newHolder" in body
            ? { keyHash: body.newHolder }
            : { organisationId: body.newHolderOrganisationId },
        requestId: request.id,
      });
      await audit(request, "title.transfer", { type: "title", id: title.titleId }, "success", {
        transactionId: started.transactionId,
      });
      return reply.code(202).send(started);
    },
  );

  app.post(
    "/titles/:id/pledge-transactions",
    {
      config: { permission: "tx:build-pledge", idempotent: true },
      schema: {
        tags: ["Titles"],
        summary: "Build the Pledge transaction for a bank's node to check and sign. Bank nodes only.",
        description:
          "Allowed only for an open financing request for this title addressed to the caller's bank. The transaction is valid for ten minutes. The node checks it, signs with the loan's one-time key and sends the witness to POST /v1/transactions/{id}/witnesses. No amount is sent or stored.",
        security: [{ apiKey: [] }],
        params: IdParams,
        body: PledgeBody,
        response: { 201: PendingTransaction, ...problemResponses(400, 401, 403, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw new ProblemError("forbidden");
      const titleActions = actions();
      const target = { type: "title", id: request.params.id };
      let row;
      try {
        row = await titleActions.pledge({
          bankOrganisationId: principal.organisationId,
          titleId: request.params.id,
          ...request.body,
          requestId: request.id,
        });
      } catch (error) {
        const reason = error instanceof ProblemError ? error.slug : "error";
        // Every attempt is on record, and above all one for a request that is not this bank's.
        await audit(
          request,
          "pledge-transaction.request",
          target,
          error instanceof ProblemError ? "denied" : "error",
          { reason },
        );
        throw error;
      }
      await audit(request, "pledge-transaction.request", target, "success", { transactionId: row.id });
      return reply.code(201).send(presentTransaction(row, titleActions.slotToDate));
    },
  );
};
