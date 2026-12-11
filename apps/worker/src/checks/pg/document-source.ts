/**
 * The uploaded documents of a check, read back for the job (issue #41): the `documents` row, the sealed
 * file, and the document key that opens it.
 *
 * A file opens only as the document its row says it is: the seal is bound to the document's ID, title,
 * type and hash (`openDocument` of @clearshade/shared, which the API seals with). The bytes go to the
 * job and nowhere else; an error from here names a step, never a file's content or a key.
 */
import { DocumentType, openDocument, SealError } from "@clearshade/shared";
import { z } from "zod";

import type { DocumentSource } from "../ai-check.job.js";
import type { SealingKey } from "./sealed-cache.js";
import type { SqlClient } from "./sql.js";

/** The sealed files, by storage key: the folder the API writes to (`DOCUMENT_STORE_DIR`). */
export interface SealedFiles {
  read(storageKey: string): Promise<Uint8Array>;
}

/** A stored document cannot be given to the job. */
export class StoredDocumentError extends Error {
  override readonly name = "StoredDocumentError";
  constructor(readonly code: "no-such-document" | "bad-row" | "no-file" | "does-not-open") {
    super(`stored document: ${code}`);
  }
}

const Row = z.object({
  id: z.uuid(),
  titleId: z.string().regex(/^[0-9a-f]{64}$/),
  type: DocumentType,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  storageKey: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
  encryption: z.unknown(),
});

export class StoredDocumentSource implements DocumentSource {
  constructor(
    private readonly db: SqlClient,
    private readonly files: SealedFiles,
    private readonly key: SealingKey,
  ) {}

  async read(documentId: string): Promise<Uint8Array> {
    const { rows } = await this.db.query(
      `select id, title_id as "titleId", type, sha256, storage_key as "storageKey", encryption
       from documents where id = $1`,
      [documentId],
    );
    if (rows[0] === undefined) throw new StoredDocumentError("no-such-document");
    const row = Row.safeParse(rows[0]);
    if (!row.success) throw new StoredDocumentError("bad-row");
    const { id, titleId, type, sha256, storageKey, encryption } = row.data;

    let sealed: Uint8Array;
    try {
      sealed = await this.files.read(storageKey);
    } catch {
      throw new StoredDocumentError("no-file");
    }
    try {
      return await openDocument(this.key, { documentId: id, titleId, type, sha256 }, sealed, encryption);
    } catch (error) {
      if (error instanceof SealError) throw new StoredDocumentError("does-not-open");
      throw error;
    }
  }
}
