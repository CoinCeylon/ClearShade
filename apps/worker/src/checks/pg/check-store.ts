/**
 * Checks in PostgreSQL: the `ai_checks` and `ai_check_documents` tables of the platform database
 * (issues #41 and #42), as the job needs them.
 *
 * Every change of status is one UPDATE that names the statuses it may leave, so two runs of the same
 * job cannot both make it. A row that is `completed` holds a signed report: the database refuses any
 * UPDATE of it (a trigger), and so does this code, before the database is asked.
 */
import {
  CheckExtraction,
  checkRecordOfRow,
  CompletedCheck,
  type CheckRecord,
  type StoredCheckRow,
} from "@clearshade/shared";
import { z } from "zod";

import {
  CheckAlreadyCompleted,
  CheckDocumentRef,
  CheckNotFound,
  CheckStatusConflict,
  type AiCheckStore,
  type CheckCompletedEvent,
} from "../store.js";
import type { SqlClient } from "./sql.js";

/**
 * One open database transaction. `query` runs a statement in it; `handle` is the transaction as the
 * event feed takes it (a Drizzle transaction: see transactions.ts).
 */
export type CheckTransaction<Handle> = { query: SqlClient["query"]; handle: Handle };

/** Runs `work` in one transaction: all of it is kept, or, if it throws, none. */
export type RunInTransaction<Handle> = <T>(work: (tx: CheckTransaction<Handle>) => Promise<T>) => Promise<T>;

/**
 * Appends `check.completed` to the event feed, inside the transaction that stores the report: the
 * exporter is told exactly when the report exists. The real one is `appendEvent` of the platform
 * (start.ts); it is given the transaction's handle and must write through it.
 */
export type AppendCheckEvent<Handle> = (handle: Handle, event: CheckCompletedEvent) => Promise<void>;

const ERROR_TYPE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/;

const COLUMNS = `id, title_id as "titleId", organisation_id as "organisationId", status, extraction, outcome,
  report_canonical as "reportCanonical", report_hash as "reportHash", signature,
  signer_public_key as "signerPublicKey", ruleset_version as "rulesetVersion", model_id as "modelId",
  created_at as "createdAt", completed_at as "completedAt"`;

export class PgCheckStore<Handle = unknown> implements AiCheckStore {
  readonly #pool: SqlClient;
  readonly #transaction: RunInTransaction<Handle>;
  readonly #appendEvent: AppendCheckEvent<Handle>;

  constructor(pool: SqlClient, transaction: RunInTransaction<Handle>, appendEvent: AppendCheckEvent<Handle>) {
    this.#pool = pool;
    this.#transaction = transaction;
    this.#appendEvent = appendEvent;
  }

  async get(id: string): Promise<CheckRecord | undefined> {
    const { rows } = await this.#pool.query<StoredCheckRow>(
      `select ${COLUMNS} from ai_checks where id = $1`,
      [id],
    );
    const row = rows[0];
    return row === undefined ? undefined : checkRecordOfRow(row);
  }

  async documentsOf(id: string): Promise<CheckDocumentRef[]> {
    if ((await this.#statusOf(this.#pool, id)) === undefined) throw new CheckNotFound(id);
    const { rows } = await this.#pool.query(
      `select document_id as "documentId", type, sha256 from ai_check_documents where check_id = $1 order by type`,
      [id],
    );
    return z.array(CheckDocumentRef).parse(rows);
  }

  markExtracting(id: string): Promise<void> {
    return this.#move(id, ["queued", "extracting"], "extracting", "status = 'extracting'", []);
  }

  async saveExtraction(
    id: string,
    extraction: CheckExtraction,
    status: "extracted" | "needs_review",
  ): Promise<void> {
    if (status !== "extracted" && status !== "needs_review")
      throw new CheckStatusConflict(id, "extracting", String(status));
    // What is not an extraction is refused here, before the database is asked.
    const checked = CheckExtraction.parse(extraction);
    await this.#move(id, ["extracting"], status, "status = $3, extraction = $4::jsonb", [
      status,
      JSON.stringify(checked),
    ]);
  }

  fail(id: string, errorType: string): Promise<void> {
    // A short code, never a message: what does not look like one is not stored.
    const type = ERROR_TYPE.test(errorType) ? errorType : "unknown-error";
    return this.#move(
      id,
      ["queued", "extracting", "extracted", "needs_review", "failed"],
      "failed",
      "status = 'failed', error_type = $3",
      [type],
    );
  }

  async complete(check: CompletedCheck, event: CheckCompletedEvent): Promise<void> {
    const parsed = CompletedCheck.safeParse(check);
    if (!parsed.success) throw new Error(`check ${String(check.id)}: not a completed check`);
    const done = parsed.data;
    await this.#transaction(async (tx) => {
      // The report is stored twice: as the exact text that was signed, and parsed, to query.
      const { rowCount } = await tx.query(
        `update ai_checks set status = 'completed', extraction = $2::jsonb, outcome = $3,
           report_canonical = $4::text, report_json = $4::text::jsonb, report_hash = $5, signature = $6,
           signer_public_key = $7, ruleset_version = $8, model_id = $9, completed_at = $10
         where id = $1 and status in ('extracted', 'needs_review')`,
        [
          done.id,
          JSON.stringify(done.extraction),
          done.outcome,
          done.reportCanonical,
          done.reportHash,
          done.signature,
          done.publicKey,
          done.rulesetVersion,
          done.model,
          done.completedAt,
        ],
      );
      if (rowCount !== 1) {
        const status = await this.#statusOf(tx, done.id);
        if (status === undefined) throw new CheckNotFound(done.id);
        if (status === "completed") throw new CheckAlreadyCompleted(done.id);
        throw new CheckStatusConflict(done.id, status, "completed");
      }
      await this.#appendEvent(tx.handle, event);
    });
  }

  async #statusOf(client: SqlClient, id: string): Promise<string | undefined> {
    const { rows } = await client.query<{ status: string }>("select status from ai_checks where id = $1", [
      id,
    ]);
    return rows[0]?.status;
  }

  /** One UPDATE from any of `from`. If no row took it, says why: no such check, or the wrong status. */
  async #move(
    id: string,
    from: readonly string[],
    wanted: string,
    assignments: string,
    values: unknown[],
  ): Promise<void> {
    const { rowCount } = await this.#pool.query(
      `update ai_checks set ${assignments} where id = $1 and status = any($2::text[])`,
      [id, [...from], ...values],
    );
    if (rowCount === 1) return;
    const status = await this.#statusOf(this.#pool, id);
    if (status === undefined) throw new CheckNotFound(id);
    throw new CheckStatusConflict(id, status, wanted);
  }
}
