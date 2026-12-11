/*
 * Financing requests (issue #43, items 1 to 3; DESIGN §7.1, §8.2).
 *
 *   POST /v1/financing-requests               the exporter asks one member bank for finance
 *   GET  /v1/financing-requests               the exporter's own requests, or the bank's
 *   GET  /v1/financing-requests/{id}          the exporter that asked, and the bank that was asked
 *   POST /v1/financing-requests/{id}/decline  the bank that was asked declines, with a code
 *
 * What goes where:
 *
 *   - No amount, tenor, rate or client, anywhere: the request body refuses such a field, and the
 *     table has no column for one. The loan's terms exist only in the bank's node.
 *   - The bill number and its salt go to the bank the exporter chose and to nobody else. They reach
 *     that bank twice: in `financing_request.received`, which `appendEvent` accepts only for the
 *     bank the request is addressed to, and in this bank's own read of the request. Each read is a
 *     row in `audit_log`. They are in no log line, no audit detail and no error.
 *   - Any other bank, and any other exporter, gets the 404 of a request that does not exist.
 *   - A bank declines with a code. The platform is never told why in words.
 */
import {
  FINANCING_INSTRUMENTS,
  FinancingDeclineReason,
  FinancingRequestCreate,
  FinancingRequestDecline,
  FinancingRequestShared,
  InvoiceFinancingRequestShared,
  normaliseCarrierCode,
  SharedReport,
  TitleId,
} from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, desc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { titleHeldBy } from "../../checks/holder.js";
import type { Db, DbTransaction } from "../../db/client.js";
import { aiChecks, apiKeys, documents, financingRequests, organisations, titles } from "../../db/schema.js";
import { conflict, notFound, problemResponses, unauthenticated, validationError } from "../../errors.js";
import { appendEvent, FINANCING_REQUEST_RECEIVED } from "../../events/append.js";
import { declineRequest } from "../../financing/status.js";

const STATUSES = ["open", "accepted", "declined", "withdrawn", "pledged", "closed"] as const;
/** While a request is in one of these, the bank it is addressed to may read what was shared with it. */
const SHARED_WHILE = ["open", "accepted", "pledged"] as const;

const Created = z
  .strictObject({ id: z.uuid(), status: z.literal("open") })
  .describe("The request is open, and the bank has been told. Read it with GET /v1/financing-requests/{id}.");

const TitleShare = z.strictObject({
  request: FinancingRequestShared,
  /** The carrier's registry code, upper case. */
  carrierCode: z.string(),
  report: SharedReport,
});
const InvoiceShare = z.strictObject({ request: InvoiceFinancingRequestShared });

const View = z
  .strictObject({
    id: z.uuid(),
    instrument: z.enum(FINANCING_INSTRUMENTS),
    status: z.enum(STATUSES),
    reasonCode: FinancingDeclineReason.nullable().describe(
      "Why the bank declined, as a code. Null unless declined.",
    ),
    titleId: TitleId.nullable(),
    checkId: z.uuid().nullable(),
    createdAt: z.iso.datetime(),
    bankOrganisationId: z
      .uuid()
      .optional()
      .describe("The bank that was asked. Present for the exporter that chose it, and for nobody else."),
    shared: z
      .union([TitleShare, InvoiceShare])
      .optional()
      .describe(
        "For the bank the request is addressed to, while the request is open, accepted or pledged: the bill number, and for a title its salt, the holder's key hash and the signed report. No amount.",
      ),
  })
  .describe(
    "A financing request, as its exporter or the bank it is addressed to may see it. Anyone else gets 404.",
  );

const LIST_LIMIT = 100;

const ListedRequest = z
  .strictObject({
    id: z.uuid(),
    instrument: z.enum(FINANCING_INSTRUMENTS),
    status: z.enum(STATUSES),
    reasonCode: FinancingDeclineReason.optional().describe("Present only when the request was declined."),
    titleId: TitleId.optional().describe("Present for a request against a title. Absent for an invoice."),
    blNumber: z
      .string()
      .optional()
      .describe("For the exporter. A bank's list does not carry it: the bank reads it from the request."),
    bank: z
      .strictObject({ id: z.uuid(), name: z.string() })
      .optional()
      .describe("The bank that was asked. Present for the exporter, and for nobody else."),
    createdAt: z.iso.datetime(),
  })
  .describe("One financing request, without the salt, the report or any amount.");

const RequestList = z
  .strictObject({ items: z.array(ListedRequest) })
  .describe("The caller's financing requests, newest first, at most 100. No salt and no amount.");

const Declined = z
  .strictObject({ id: z.uuid(), status: z.literal("declined"), reasonCode: FinancingDeclineReason })
  .describe("The request is declined.");

const absent = () => notFound("No financing request has this ID.");

/** A member bank that can be asked: a bank organisation with a bank-node API key that works. */
async function isLendingBank(db: Db, organisationId: string, now: Date): Promise<boolean> {
  const [bank] = await db
    .select({ id: organisations.id })
    .from(organisations)
    .innerJoin(apiKeys, eq(apiKeys.organisationId, organisations.id))
    .where(
      and(
        eq(organisations.id, organisationId),
        eq(organisations.kind, "bank"),
        eq(apiKeys.role, "bank_node"),
        isNull(apiKeys.revokedAt),
        or(isNull(apiKeys.expiresAt), gt(apiKeys.expiresAt, now)),
      ),
    )
    .limit(1);
  return bank !== undefined;
}

/** One answer for an organisation that does not exist, is not a bank, or has no node to hear the request. */
const notABank = () =>
  validationError([
    { path: "bankOrganisationId", message: "Not a member bank that takes financing requests." },
  ]);

/** What a title request shares with its bank, from the title's and the check's own rows. */
async function titleShare(
  db: Db | DbTransaction,
  request: { id: string; titleId: string; checkId: string; createdAt: Date },
): Promise<z.infer<typeof TitleShare> | undefined> {
  const [row] = await db
    .select({
      blNumber: titles.blNumber,
      blSalt: titles.blSalt,
      carrierCode: titles.carrierCode,
      holderKeyHash: titles.holderKeyHash,
      reportHash: aiChecks.reportHash,
      reportCanonical: aiChecks.reportCanonical,
      signature: aiChecks.signature,
    })
    .from(titles)
    .innerJoin(aiChecks, and(eq(aiChecks.id, request.checkId), eq(aiChecks.titleId, titles.titleId)))
    .where(eq(titles.titleId, request.titleId));
  if (row === undefined || row.reportHash === null || row.reportCanonical === null || row.signature === null)
    return undefined;
  // Checked against the shared schemas before it leaves: what the bank's node parses.
  return TitleShare.parse({
    request: {
      id: request.id,
      titleId: request.titleId,
      checkId: request.checkId,
      reportHash: row.reportHash,
      blNumber: row.blNumber,
      blSalt: row.blSalt,
      holderKeyHash: row.holderKeyHash,
      createdAt: request.createdAt.toISOString(),
    },
    carrierCode: row.carrierCode,
    report: { canonical: row.reportCanonical, signature: row.signature },
  });
}

/** What an invoice request shares with its bank: the bill, and which uploaded file the invoice is. */
async function invoiceShare(
  db: Db | DbTransaction,
  request: {
    id: string;
    invoiceDocumentId: string;
    carrierCode: string;
    blNumber: string;
    createdAt: Date;
  },
): Promise<z.infer<typeof InvoiceShare> | undefined> {
  const [document] = await db
    .select({ sha256: documents.sha256 })
    .from(documents)
    .where(eq(documents.id, request.invoiceDocumentId));
  if (document === undefined) return undefined;
  return InvoiceShare.parse({
    request: {
      id: request.id,
      instrument: "invoice",
      carrierCode: request.carrierCode,
      blNumber: request.blNumber,
      invoice: { documentId: request.invoiceDocumentId, sha256: document.sha256 },
      createdAt: request.createdAt.toISOString(),
    },
  });
}

export const financingRequestRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;

  app.post(
    "/financing-requests",
    {
      config: { permission: "financing:request", idempotent: true },
      schema: {
        tags: ["Financing"],
        summary: "Ask one member bank for finance, against a title or against an invoice.",
        description:
          "No amount, tenor or rate: those are agreed with the bank and exist only in its node. With `consent: true` the exporter agrees that this bank, and no other, is sent the bill number and, for a title, its salt and the signed AI report.",
        security: [{ session: [] }],
        body: FinancingRequestCreate,
        response: { 201: Created, ...problemResponses(400, 401, 403, 404, 409) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const body = request.body;
      const now = app.now();
      const exporterOrgId = principal.organisationId;

      // The form's own checks, before anything is written.
      let form:
        | { instrument: "title"; titleId: string; checkId: string }
        | { instrument: "invoice"; invoiceDocumentId: string; carrierCode: string; blNumber: string };
      if (body.instrument === "title") {
        const held = await titleHeldBy(db, body.titleId, exporterOrgId);
        if (held === undefined) {
          await audit(request, "access.denied", { type: "title", id: body.titleId }, "denied", {
            permission: "financing:request",
            reason: "not-holder",
          });
          throw notFound("No title has this ID.");
        }
        // As the indexer last read it from the chain. The bank's node reads the chain itself
        // before it lends; this keeps a request from going out for a title that cannot be pledged.
        const [title] = await db
          .select({ status: titles.status })
          .from(titles)
          .where(eq(titles.titleId, body.titleId));
        if (title?.status !== "active")
          throw conflict("The title is not active: only an active title can be financed.");
        const [check] = await db
          .select({ status: aiChecks.status })
          .from(aiChecks)
          .where(
            and(
              eq(aiChecks.id, body.checkId),
              eq(aiChecks.titleId, body.titleId),
              eq(aiChecks.organisationId, exporterOrgId),
            ),
          );
        // A check of another title or another organisation is no check of this one.
        if (check === undefined)
          throw validationError([{ path: "checkId", message: "No check of this title has this ID." }]);
        if (check.status !== "completed")
          throw conflict("The check is not completed: a request needs a check with a signed report.");
        form = { instrument: "title", titleId: body.titleId, checkId: body.checkId };
      } else {
        const [invoice] = await db
          .select({ id: documents.id })
          .from(documents)
          .where(
            and(
              eq(documents.id, body.invoiceDocumentId),
              eq(documents.organisationId, exporterOrgId),
              eq(documents.type, "invoice"),
            ),
          );
        if (invoice === undefined)
          throw validationError([
            { path: "invoiceDocumentId", message: "No invoice uploaded by your organisation has this ID." },
          ]);
        form = {
          instrument: "invoice",
          invoiceDocumentId: body.invoiceDocumentId,
          carrierCode: normaliseCarrierCode(body.carrierCode),
          blNumber: body.blNumber,
        };
      }
      if (!(await isLendingBank(db, body.bankOrganisationId, now))) throw notABank();

      const id = await db.transaction(async (tx) => {
        // One open request to one bank for one title (or one invoice): the bank's node opens a
        // case per request, and a second one would be a second case for the same thing.
        const [open] = await tx
          .select({ id: financingRequests.id })
          .from(financingRequests)
          .where(
            and(
              eq(financingRequests.exporterOrgId, exporterOrgId),
              eq(financingRequests.bankOrgId, body.bankOrganisationId),
              inArray(financingRequests.status, ["open", "accepted"]),
              form.instrument === "title"
                ? eq(financingRequests.titleId, form.titleId)
                : eq(financingRequests.invoiceDocumentId, form.invoiceDocumentId),
            ),
          )
          .limit(1);
        if (open !== undefined)
          throw conflict("An open request to this bank exists already. Wait for its answer.");

        const [made] = await tx
          .insert(financingRequests)
          .values({
            instrument: form.instrument,
            exporterOrgId,
            bankOrgId: body.bankOrganisationId,
            ...(form.instrument === "title"
              ? { titleId: form.titleId, checkId: form.checkId }
              : {
                  invoiceDocumentId: form.invoiceDocumentId,
                  carrierCode: form.carrierCode,
                  blNumber: form.blNumber,
                }),
            status: "open",
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: financingRequests.id });
        if (made === undefined) throw new Error("the financing request was not stored");

        const share =
          form.instrument === "title"
            ? await titleShare(tx, { id: made.id, ...form, createdAt: now })
            : await invoiceShare(tx, { id: made.id, ...form, createdAt: now });
        if (share === undefined) throw new Error("the financing request has nothing to share");
        // The hand-over itself: `appendEvent` takes it only for the bank the request is addressed to.
        await appendEvent(tx, {
          audienceOrgId: body.bankOrganisationId,
          type: FINANCING_REQUEST_RECEIVED,
          titleId: form.instrument === "title" ? form.titleId : null,
          subjectId: made.id,
          // Exactly what the bank's node reads: the request and, for a title, its signed report.
          data:
            "report" in share ? { request: share.request, report: share.report } : { request: share.request },
        });
        return made.id;
      });

      await audit(request, "financing_request.create", { type: "financing_request", id }, "success", {
        instrument: form.instrument,
        bankOrganisationId: body.bankOrganisationId,
        ...(form.instrument === "title" ? { titleId: form.titleId } : {}),
      });
      void reply.code(201).header("cache-control", "no-store");
      return { id, status: "open" as const };
    },
  );

  app.get(
    "/financing-requests",
    {
      config: { permission: "financing:read" },
      schema: {
        tags: ["Financing"],
        summary: "The caller's financing requests, newest first.",
        description:
          "An exporter sees the requests it made, each with the bank's name and the bill number. A bank sees the requests addressed to it, and not the bill number: that is on GET /v1/financing-requests/{id}, which is audited. No salt, no report and no amount.",
        security: [{ session: [] }, { apiKey: [] }],
        response: { 200: RequestList, ...problemResponses(401, 403) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind === "public") throw unauthenticated();
      const asBank = principal.kind === "api_key";
      const rows = await db
        .select({
          id: financingRequests.id,
          instrument: financingRequests.instrument,
          status: financingRequests.status,
          declineReason: financingRequests.declineReason,
          titleId: financingRequests.titleId,
          invoiceBlNumber: financingRequests.blNumber,
          bankOrgId: financingRequests.bankOrgId,
          createdAt: financingRequests.createdAt,
          titleBlNumber: titles.blNumber,
          bankName: organisations.name,
        })
        .from(financingRequests)
        .innerJoin(organisations, eq(organisations.id, financingRequests.bankOrgId))
        .leftJoin(titles, eq(titles.titleId, financingRequests.titleId))
        .where(
          asBank
            ? eq(financingRequests.bankOrgId, principal.organisationId)
            : eq(financingRequests.exporterOrgId, principal.organisationId),
        )
        .orderBy(desc(financingRequests.createdAt), desc(financingRequests.id))
        .limit(LIST_LIMIT);
      void reply.header("cache-control", "no-store");
      return {
        items: rows.map((row) => {
          const reason = FinancingDeclineReason.nullable().parse(row.declineReason);
          const bill = row.titleBlNumber ?? row.invoiceBlNumber;
          return {
            id: row.id,
            instrument: row.instrument === "invoice" ? ("invoice" as const) : ("title" as const),
            status: z.enum(STATUSES).parse(row.status),
            ...(reason === null ? {} : { reasonCode: reason }),
            ...(row.titleId === null ? {} : { titleId: row.titleId }),
            // The bill number is the exporter's own. A bank reads it from the one request, which is audited.
            ...(asBank || bill === null ? {} : { blNumber: bill }),
            ...(asBank ? {} : { bank: { id: row.bankOrgId, name: row.bankName } }),
            createdAt: row.createdAt.toISOString(),
          };
        }),
      };
    },
  );

  app.get(
    "/financing-requests/:id",
    {
      config: { permission: "financing:read" },
      schema: {
        tags: ["Financing"],
        summary: "A financing request: its status, and for the bank it is addressed to, what was shared.",
        description:
          "For the exporter that made the request and the bank it is addressed to. For anyone else the request does not exist. Every read by the bank is recorded in the audit log.",
        security: [{ session: [] }, { apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        response: { 200: View, ...problemResponses(400, 401, 403, 404) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind === "public") throw absent();
      const [row] = await db
        .select()
        .from(financingRequests)
        .where(eq(financingRequests.id, request.params.id));
      const asExporter =
        principal.kind === "user" &&
        principal.role === "exporter" &&
        row?.exporterOrgId === principal.organisationId;
      const asBank =
        principal.kind === "api_key" &&
        principal.role === "bank_node" &&
        row?.bankOrgId === principal.organisationId;
      if (row === undefined || (!asExporter && !asBank)) {
        // A bank asking for another bank's request is worth a line; a request that does not exist is not.
        if (row !== undefined)
          await audit(request, "access.denied", { type: "financing_request", id: row.id }, "denied", {
            permission: "financing:read",
            reason: "not-addressed",
          });
        throw absent();
      }

      const common = {
        id: row.id,
        instrument: row.instrument === "invoice" ? ("invoice" as const) : ("title" as const),
        status: row.status,
        reasonCode: FinancingDeclineReason.nullable().parse(row.declineReason),
        titleId: row.titleId,
        checkId: row.checkId,
        createdAt: row.createdAt.toISOString(),
      };
      void reply.header("cache-control", "no-store");
      if (asExporter) return { ...common, bankOrganisationId: row.bankOrgId };

      // The bank: what the exporter agreed to share, for as long as the request is alive.
      if (!(SHARED_WHILE as readonly string[]).includes(row.status)) return common;
      const shared =
        row.titleId !== null && row.checkId !== null
          ? await titleShare(db, {
              id: row.id,
              titleId: row.titleId,
              checkId: row.checkId,
              createdAt: row.createdAt,
            })
          : row.invoiceDocumentId !== null && row.carrierCode !== null && row.blNumber !== null
            ? await invoiceShare(db, {
                id: row.id,
                invoiceDocumentId: row.invoiceDocumentId,
                carrierCode: row.carrierCode,
                blNumber: row.blNumber,
                createdAt: row.createdAt,
              })
            : undefined;
      if (shared === undefined) throw new Error("the financing request has nothing to share");
      // Which request was read, by which key. Never what was in it.
      await audit(request, "financing_request.shared", { type: "financing_request", id: row.id }, "success", {
        instrument: common.instrument,
        ...(row.titleId === null ? {} : { titleId: row.titleId }),
      });
      return { ...common, shared };
    },
  );

  app.post(
    "/financing-requests/:id/decline",
    {
      config: { permission: "financing:decline", idempotent: true },
      schema: {
        tags: ["Financing"],
        summary: "The bank a request is addressed to declines it, with a reason code and no words.",
        security: [{ apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        body: FinancingRequestDecline,
        response: { 200: Declined, ...problemResponses(400, 401, 403, 404, 409) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "api_key") throw absent();
      const { reasonCode } = request.body;
      const outcome = await db.transaction((tx) =>
        declineRequest(tx, {
          requestId: request.params.id,
          bankOrgId: principal.organisationId,
          reasonCode,
          now: app.now(),
        }),
      );
      if (outcome === "not-found") throw absent();
      if (outcome === "not-open")
        throw conflict("The request is no longer open, or was declined with another reason.");
      if (outcome === "declined")
        await audit(
          request,
          "financing_request.decline",
          { type: "financing_request", id: request.params.id },
          "success",
          {
            reasonCode,
          },
        );
      void reply.header("cache-control", "no-store");
      return { id: request.params.id, status: "declined" as const, reasonCode };
    },
  );
  done();
};
