/*
 * Uploading trade documents for an AI check (#41, DESIGN §8.2, §10).
 *
 *   GET  /v1/titles/{id}/documents                 the latest document of each type, for the holder
 *   POST /v1/titles/{id}/documents?type=invoice    the PDF itself as the body (application/pdf)
 *
 * Only the exporter whose organisation holds the title may upload. The file must be a PDF by its
 * own first bytes, whatever the request calls it, and at most 10 MiB. It is hashed, sealed with
 * AES-256-GCM under the document key and only then written: what is stored is ciphertext, and the
 * database holds the hash, the size and how the file was sealed, never the file.
 *
 * The body is the file and nothing else, so no part of the request has to be parsed to find it. The
 * bytes and anything read from them never go to a log, an audit row or an error.
 */
import { randomBytes, randomUUID } from "node:crypto";

import {
  DocumentType,
  hex,
  MAX_DOCUMENT_BYTES,
  SEAL_IV_BYTES,
  sealDocument,
  sha256,
  startsAsPdf,
  TitleId,
} from "@clearshade/shared";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";

import { audit } from "../../auth/audit.js";
import { principalId } from "../../auth/principal.js";
import { createLimiter, LIMITS } from "../../auth/rate-limit.js";
import { titleHeldBy } from "../../checks/holder.js";
import { documents } from "../../db/schema.js";
import { dependencyUnavailable, notFound, ProblemError, problemResponses } from "../../errors.js";

export const PDF_CONTENT_TYPE = "application/pdf";

const FILENAME_MAX = 200;

/**
 * A file name to keep beside the document, for people. It is never used as a path. Control
 * characters and path separators are dropped; an empty result becomes the type's own name.
 */
export function storedFilename(given: string | undefined, type: DocumentType): string {
  const cleaned = (given ?? "")
    .normalize("NFC")
    .replace(/[\p{C}/\\]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, FILENAME_MAX)
    .trim();
  return cleaned === "" || /^\.+$/.test(cleaned) ? `${type}.pdf` : cleaned;
}

const UploadQuery = z.strictObject({
  type: DocumentType.describe("Which of the four trade documents this is."),
  filename: z
    .string()
    .max(FILENAME_MAX)
    .optional()
    .describe("The file's name, to show to people. Left out, the type's name is used."),
});

const DOCUMENT_ORDER = DocumentType.options;

const ListedDocument = z
  .strictObject({
    id: z.uuid(),
    type: DocumentType,
    fileName: z.string(),
    sizeBytes: z.number().int().positive(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    uploadedAt: z.iso.datetime(),
  })
  .describe("The latest upload of one type. The file itself stays encrypted and is not returned.");

const DocumentList = z
  .strictObject({ items: z.array(ListedDocument) })
  .describe("The latest document of each type this exporter uploaded for the title, in type order.");

const Uploaded = z
  .strictObject({
    documentId: z.uuid(),
    sha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .describe("SHA-256 of the file as received."),
  })
  .describe("Stored. A later upload of the same type replaces this one for new checks.");

const notPdf = () =>
  new ProblemError("unsupported-media-type", { detail: "The file is not a PDF: it does not begin %PDF-." });

export const documentRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const uploads = createLimiter(app, "upload", LIMITS.uploadsPerCaller);

  app.get(
    "/titles/:id/documents",
    {
      config: { permission: "document:read" },
      schema: {
        tags: ["Checks"],
        summary: "The latest document of each type uploaded for a title. The holder only.",
        description:
          "One row per type, the newest upload of that type. A title this organisation does not hold does not exist. The file stays encrypted: this returns its name, size and hash.",
        security: [{ session: [] }],
        params: z.strictObject({ id: TitleId }),
        response: { 200: DocumentList, ...problemResponses(400, 401, 403, 404) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const titleId = request.params.id;
      const title = await titleHeldBy(db, titleId, principal.organisationId);
      if (title === undefined) {
        await audit(request, "access.denied", { type: "title", id: titleId }, "denied", {
          permission: "document:read",
          reason: "not-holder",
        });
        throw notFound("No title has this ID.");
      }
      const uploaded = await db
        .select({
          id: documents.id,
          type: documents.type,
          filename: documents.filename,
          sizeBytes: documents.sizeBytes,
          sha256: documents.sha256,
          createdAt: documents.createdAt,
        })
        .from(documents)
        .where(and(eq(documents.titleId, titleId), eq(documents.organisationId, principal.organisationId)))
        .orderBy(desc(documents.createdAt), desc(documents.id));
      const items = DOCUMENT_ORDER.flatMap((type) => {
        const row = uploaded.find((document) => document.type === type);
        return row === undefined
          ? []
          : [
              {
                id: row.id,
                type,
                fileName: row.filename,
                sizeBytes: row.sizeBytes,
                sha256: row.sha256,
                uploadedAt: row.createdAt.toISOString(),
              },
            ];
      });
      void reply.header("cache-control", "no-store");
      return { items };
    },
  );

  // The body of an upload is the file: kept as the bytes that came, never parsed here.
  app.addContentTypeParser(PDF_CONTENT_TYPE, { parseAs: "buffer" }, (_request, body, next) => {
    next(null, body);
  });

  app.post(
    "/titles/:id/documents",
    {
      config: { permission: "document:upload" },
      bodyLimit: MAX_DOCUMENT_BYTES,
      // After the caller is known (plugins/auth.ts) and before a byte of the body is read.
      preParsing: async (request) => {
        const caller = principalId(request.principal);
        if (caller !== undefined) await uploads.count(request, caller);
      },
      schema: {
        tags: ["Checks"],
        summary: "Upload a trade document of a title: the PDF as the request body. It is stored encrypted.",
        description:
          "Send the file itself with `Content-Type: application/pdf`, at most 10 MiB. Only the exporter that holds the title may upload. Anything that is not a PDF by its own first bytes is refused with 415.",
        security: [{ session: [] }],
        consumes: [PDF_CONTENT_TYPE],
        params: z.strictObject({ id: TitleId }),
        querystring: UploadQuery,
        response: { 201: Uploaded, ...problemResponses(400, 401, 403, 404, 413, 415, 429, 503) },
      },
    },
    async (request, reply) => {
      const principal = request.principal;
      // The role check let an exporter through; anything else here is a mistake in the matrix.
      if (principal.kind !== "user") throw notFound("No title has this ID.");
      const { documentFiles } = app.deps;
      const key = app.config.DOCUMENT_ENCRYPTION_KEY;
      if (documentFiles === undefined || key === undefined)
        throw dependencyUnavailable("Document storage is not configured.");

      const titleId = request.params.id;
      const title = await titleHeldBy(db, titleId, principal.organisationId);
      if (title === undefined) {
        // A title that is not the caller's looks exactly like one that does not exist.
        await audit(request, "access.denied", { type: "title", id: titleId }, "denied", {
          permission: "document:upload",
          reason: "not-holder",
        });
        throw notFound("No title has this ID.");
      }

      // Any other content type was refused before this point (415), and JSON never is a Buffer.
      const body: unknown = request.body;
      if (!Buffer.isBuffer(body)) throw notPdf();
      const bytes = new Uint8Array(body);
      if (!startsAsPdf(bytes)) throw notPdf();

      const type = request.query.type;
      const documentId = randomUUID();
      const digest = hex(sha256(bytes));
      const iv = Uint8Array.from((app.deps.random ?? randomBytes)(SEAL_IV_BYTES));
      const sealed = await sealDocument(
        { bytes: key, version: app.config.DOCUMENT_ENCRYPTION_KEY_VERSION },
        { documentId, titleId, type, sha256: digest },
        bytes,
        iv,
      );

      await documentFiles.write(documentId, sealed.ciphertext);
      try {
        await db.insert(documents).values({
          id: documentId,
          titleId,
          organisationId: principal.organisationId,
          type,
          filename: storedFilename(request.query.filename, type),
          sha256: digest,
          sizeBytes: bytes.length,
          storageKey: documentId,
          encryption: sealed.encryption,
          createdAt: app.now(),
        });
      } catch (error) {
        // No row, so no file: nothing may point at ciphertext nobody can find again.
        await documentFiles.remove(documentId).catch(() => undefined);
        throw error;
      }

      await audit(request, "document.upload", { type: "document", id: documentId }, "success", {
        titleId,
        documentType: type,
        sha256: digest,
        sizeBytes: bytes.length,
      });
      request.log.info(
        { documentId, titleId, documentType: type, sizeBytes: bytes.length },
        "document stored",
      );
      void reply.code(201).header("cache-control", "no-store");
      return { documentId, sha256: digest };
    },
  );
  done();
};
