/*
 * The AI document check, as the API sees it (#41, #42, #60; DESIGN §8.2, §10).
 *
 *   POST /v1/titles/{id}/checks   starts a check on the latest document of each type; 202
 *   GET  /v1/checks               the caller's checks, newest first, without the report
 *   GET  /v1/checks/{id}          the check: status, and once it is done the signed report
 *   GET  /v1/checker-key          the checker's public key, for display
 *
 * The API makes a check and hands its ID to the worker. It never reads a document, never calls a
 * model, never decides an outcome and never signs: it has no checker secret, and its database role
 * cannot write an extraction or a report (0005_ai_check_storage.sql).
 *
 * A report quotes trade documents. It goes to the exporter that ran the check and to a bank that
 * exporter sent a financing request to, and to nobody else: for everyone else the check does not
 * exist (404, never 403).
 */
import {
  AI_CHECK_JOB,
  checkerKeyDocument,
  CheckerKeyDocument,
  checkRecordOfRow,
  CheckResponse,
  checkResponseFor,
  DocumentType,
  TitleId,
  type CheckViewer,
} from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { titleHeldBy } from "../../checks/holder.js";
import { financingRequestsFromDatabase } from "../../checks/ports.js";
import { databaseErrorCode } from "../../db/cli.js";
import {
  AI_CHECK_STATUSES,
  aiCheckDocuments,
  aiChecks,
  documents,
  financingRequests as financingRequestRows,
  titles,
} from "../../db/schema.js";
import {
  dependencyUnavailable,
  notFound,
  ProblemError,
  problemResponses,
  unauthenticated,
} from "../../errors.js";

const DOCUMENT_TYPES = DocumentType.options;

const DOCUMENT_NAMES: Record<DocumentType, string> = {
  invoice: "commercial invoice",
  packing_list: "packing list",
  bill_of_lading: "bill of lading",
  lc_terms: "letter-of-credit terms",
};

const CHECK_LIST_LIMIT = 100;
const OUTCOMES = ["pass", "fail", "needs_review"] as const;

const CheckSummary = z
  .strictObject({
    id: z.uuid(),
    titleId: TitleId,
    blNumber: z
      .string()
      .optional()
      .describe("For the exporter that ran the check. A bank's list does not carry it."),
    status: z.enum(AI_CHECK_STATUSES),
    outcome: z.enum(OUTCOMES).optional(),
    createdAt: z.iso.datetime(),
  })
  .describe("A check without its report. The report is on GET /v1/checks/{id}.");

const CheckList = z
  .strictObject({ items: z.array(CheckSummary) })
  .describe("The caller's checks, newest first, at most 100.");

const CheckListQuery = z.strictObject({
  titleId: TitleId.optional().describe("Only checks of this title."),
});

const Started = z
  .strictObject({ checkId: z.uuid() })
  .describe("The check is queued. Read it with GET /v1/checks/{checkId}.");

const Check = CheckResponse.describe(
  "The check. `report`, `reportHash`, `signature`, `publicKey`, `rulesetVersion` and `model` are present once `status` is `completed`. `extraction` is NOT covered by the signature: it says how each document read, shows text that addressed its reader, and text that cannot be seen on the page.",
);

const CheckerKey = CheckerKeyDocument.describe(
  "The checker's public key, for display. A verifier pins the key in its own configuration and does not take it from here.",
);

export const checkRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const financingRequests = app.deps.financingRequests ?? financingRequestsFromDatabase(db);

  app.post(
    "/titles/:id/checks",
    {
      config: { permission: "check:run", idempotent: true },
      schema: {
        tags: ["Checks"],
        summary: "Start an AI document check on the latest uploaded document of each type.",
        description:
          "Needs an invoice, a packing list, a bill of lading and the letter-of-credit terms, uploaded by the exporter that holds the title. A check is never changed once it has a report: to check again, start a new one.",
        security: [{ session: [] }],
        params: z.strictObject({ id: TitleId }),
        response: { 202: Started, ...problemResponses(400, 401, 403, 404, 409, 422, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const { checkQueue } = app.deps;
      // Without a queue a check would stay `queued` for ever. Better to say so now.
      if (checkQueue === undefined) throw dependencyUnavailable("The check worker's queue is not connected.");

      const titleId = request.params.id;
      const title = await titleHeldBy(db, titleId, principal.organisationId);
      if (title === undefined) {
        await audit(request, "access.denied", { type: "title", id: titleId }, "denied", {
          permission: "check:run",
          reason: "not-holder",
        });
        throw notFound("No title has this ID.");
      }

      // The latest document of each type that this organisation uploaded for this title.
      const uploaded = await db
        .select({ id: documents.id, type: documents.type, sha256: documents.sha256 })
        .from(documents)
        .where(and(eq(documents.titleId, titleId), eq(documents.organisationId, principal.organisationId)))
        .orderBy(desc(documents.createdAt), desc(documents.id));
      const latest = DOCUMENT_TYPES.map((type) => uploaded.find((document) => document.type === type));
      const missing = DOCUMENT_TYPES.filter((_type, index) => latest[index] === undefined);
      if (missing.length > 0)
        throw new ProblemError("documents-missing", {
          detail: "A check needs all four documents. Upload the missing ones and start the check again.",
          errors: missing.map((type) => ({
            path: `documents.${type}`,
            message: `No ${DOCUMENT_NAMES[type]} has been uploaded for this title.`,
          })),
        });

      const checkId = await db.transaction(async (tx) => {
        // Written out, not through the table's insert: the API's role may set these columns and no
        // others, and an insert that names every column would be refused.
        const made = await tx.execute<{ id: string }>(
          sql`insert into ai_checks (title_id, requested_by, organisation_id, created_at)
              values (${titleId}, ${principal.userId}, ${principal.organisationId}, ${app.now().toISOString()})
              returning id`,
        );
        const id = made.rows[0]?.id;
        if (id === undefined) throw new Error("the check was not stored");
        await tx
          .insert(aiCheckDocuments)
          .values(
            latest.flatMap((document) =>
              document === undefined
                ? []
                : [{ checkId: id, documentId: document.id, type: document.type, sha256: document.sha256 }],
            ),
          );
        return id;
      });

      try {
        await checkQueue.enqueue(checkId);
      } catch (error) {
        // The check exists and nobody will run it: say so on the check, and to the caller.
        await db
          .update(aiChecks)
          .set({ status: "failed", errorType: "not-queued" })
          .where(and(eq(aiChecks.id, checkId), eq(aiChecks.status, "queued")));
        // The code or the class of the error only: a queue's error message can hold a connection string.
        const reason = databaseErrorCode(error) ?? (error instanceof Error ? error.name : "unknown");
        request.log.error({ checkId, job: AI_CHECK_JOB, reason }, "the check could not be queued");
        throw dependencyUnavailable("The check could not be handed to the check worker.");
      }

      await audit(request, "check.start", { type: "ai_check", id: checkId }, "success", { titleId });
      void reply.code(202).header("cache-control", "no-store");
      return { checkId };
    },
  );

  app.get(
    "/checks",
    {
      config: { permission: "check:read" },
      schema: {
        tags: ["Checks"],
        summary: "The caller's checks, newest first, without the report.",
        description:
          "An exporter sees the checks its organisation ran, with the bill number. A bank sees the checks a financing request to it names, and not the bill number: that stays on the request itself. Nobody else's checks are in the list.",
        security: [{ session: [] }, { apiKey: [] }],
        querystring: CheckListQuery,
        response: { 200: CheckList, ...problemResponses(400, 401, 403) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind === "public") throw unauthenticated();
      const tellBill = principal.kind === "user";
      const { titleId } = request.query;
      const rows =
        principal.kind === "api_key"
          ? await db
              .select({
                id: aiChecks.id,
                titleId: aiChecks.titleId,
                status: aiChecks.status,
                outcome: aiChecks.outcome,
                createdAt: aiChecks.createdAt,
              })
              .from(aiChecks)
              .innerJoin(financingRequestRows, eq(financingRequestRows.checkId, aiChecks.id))
              .where(
                and(
                  eq(financingRequestRows.bankOrgId, principal.organisationId),
                  titleId === undefined ? undefined : eq(aiChecks.titleId, titleId),
                ),
              )
              .orderBy(desc(aiChecks.createdAt), desc(aiChecks.id))
              .limit(CHECK_LIST_LIMIT)
          : await db
              .select({
                id: aiChecks.id,
                titleId: aiChecks.titleId,
                status: aiChecks.status,
                outcome: aiChecks.outcome,
                createdAt: aiChecks.createdAt,
                blNumber: titles.blNumber,
              })
              .from(aiChecks)
              .innerJoin(titles, eq(titles.titleId, aiChecks.titleId))
              .where(
                and(
                  eq(aiChecks.organisationId, principal.organisationId),
                  titleId === undefined ? undefined : eq(aiChecks.titleId, titleId),
                ),
              )
              .orderBy(desc(aiChecks.createdAt), desc(aiChecks.id))
              .limit(CHECK_LIST_LIMIT);
      const seen = new Set<string>();
      const items = [];
      for (const row of rows) {
        if (seen.has(row.id)) continue;
        seen.add(row.id);
        const status = z.enum(AI_CHECK_STATUSES).parse(row.status);
        const outcome = row.outcome === null ? undefined : z.enum(OUTCOMES).parse(row.outcome);
        const bill = "blNumber" in row && typeof row.blNumber === "string" ? row.blNumber : undefined;
        items.push({
          id: row.id,
          titleId: row.titleId,
          ...(tellBill && bill !== undefined ? { blNumber: bill } : {}),
          status,
          ...(outcome === undefined ? {} : { outcome }),
          createdAt: row.createdAt.toISOString(),
        });
      }
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  app.get(
    "/checks/:id",
    {
      config: { permission: "check:read" },
      schema: {
        tags: ["Checks"],
        summary: "A check: its status and, once it is completed, the signed report.",
        description:
          "For the exporter that ran the check, and for a bank that exporter sent a financing request referencing it. For anyone else the check does not exist. Verify `signature` over `reportHash` with a checker key you pinned yourself.",
        security: [{ session: [] }, { apiKey: [] }],
        params: z.strictObject({ id: z.uuid() }),
        response: { 200: Check, ...problemResponses(400, 401, 403, 404) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      const absent = () => notFound("No check has this ID.");
      const viewer: CheckViewer =
        principal.kind === "user" && principal.role === "exporter"
          ? { kind: "exporter", organisationId: principal.organisationId }
          : principal.kind === "api_key" && principal.role === "bank_node"
            ? { kind: "bank", organisationId: principal.organisationId }
            : { kind: "other" };
      if (viewer.kind === "other") throw absent();

      const [row] = await db.select().from(aiChecks).where(eq(aiChecks.id, request.params.id));
      if (row === undefined) throw absent();
      // A stored row that is not a check is a failure of ours: it throws, and is a 500.
      const record = checkRecordOfRow(row);
      const requests = viewer.kind === "bank" ? await financingRequests.referencing(record.id) : [];
      const body = checkResponseFor(viewer, record, requests);
      if (body === null) throw absent();
      void reply.header("cache-control", "no-store");
      return body;
    },
  );

  app.get(
    "/checker-key",
    {
      config: { permission: "public" },
      schema: {
        tags: ["Checks"],
        summary: "The AI checker's Ed25519 public key, for display.",
        security: [],
        response: { 200: CheckerKey, ...problemResponses(404) },
      },
    },
    () => {
      const publicKey = app.config.CHECKER_PUBLIC_KEY;
      if (publicKey === undefined) throw notFound("No checker key is configured.");
      return checkerKeyDocument(publicKey);
    },
  );
  done();
};
