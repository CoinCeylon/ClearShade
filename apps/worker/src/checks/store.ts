/**
 * Where checks are kept (issue #42, step 5). The database table comes with #14 and #41; this is the
 * interface the rules-and-report step needs from it, with an in-memory implementation for tests.
 *
 * What the real table must hold for a completed check: the canonical text in a `text` column (a JSON
 * column may reorder keys and reformat numbers, and then the hash no longer matches), `report_hash`,
 * `signature` and the signer's public key in hex, `ruleset_version`, `model_id`, the outcome and status
 * `completed`.
 */
import {
  CheckExtraction,
  CompletedCheck,
  DocumentType,
  Hex32,
  PendingCheck,
  type CheckRecord,
  type RuleResult,
} from "@clearshade/shared";
import { z } from "zod";

/** `check.completed`, addressed to the exporter organisation only (the `events` table of #33). */
export type CheckCompletedEvent = {
  audienceOrgId: string;
  type: "check.completed";
  titleId: string;
  /** The check's ID. */
  subjectId: string;
  /** The feed's fixed form for this event (`CheckCompletedData` of the platform): these three and nothing else. */
  data: { checkId: string; titleId: string; outcome: RuleResult };
};

export class CheckNotFound extends Error {
  override readonly name = "CheckNotFound";
  constructor(id: string) {
    super(`no check ${id}`);
  }
}

/** A signed report is immutable: a check is completed once. A re-run is a new check. */
export class CheckAlreadyCompleted extends Error {
  override readonly name = "CheckAlreadyCompleted";
  constructor(id: string) {
    super(`check ${id} already has a signed report`);
  }
}

export interface CheckStore {
  get(id: string): Promise<CheckRecord | undefined>;
  /**
   * Stores the signed report, sets the status to `completed` and appends the event, all in one database
   * transaction: either all of it is written or none.
   * Throws `CheckNotFound`, or `CheckAlreadyCompleted` if the check already has a report.
   */
  complete(check: CompletedCheck, event: CheckCompletedEvent): Promise<void>;
}

/** One document a check was started on: a row of `documents`, the latest of its type at that moment. */
export const CheckDocumentRef = z.strictObject({
  documentId: z.uuid(),
  type: DocumentType,
  /** SHA-256 of the uploaded file, computed by the platform when it was stored. */
  sha256: Hex32,
});
export type CheckDocumentRef = z.infer<typeof CheckDocumentRef>;

/** The check is not in a status this step can leave. */
export class CheckStatusConflict extends Error {
  override readonly name = "CheckStatusConflict";
  constructor(id: string, status: string, wanted: string) {
    super(`check ${id} is ${status}: it cannot become ${wanted}`);
  }
}

/**
 * What the extraction job (issue #41, step 9) needs from the `ai_checks` table besides `CheckStore`.
 * The real table needs, for this: the document IDs the check was started on, a `jsonb` column
 * `extraction`, and a short text column for the error type of a failed check.
 */
export interface AiCheckStore extends CheckStore {
  /** The documents the check was started on. */
  documentsOf(id: string): Promise<CheckDocumentRef[]>;
  /** `queued` or `extracting` becomes `extracting`. Throws `CheckStatusConflict` from any other status. */
  markExtracting(id: string): Promise<void>;
  /** `extracting` becomes `extracted` or `needs_review`, with the grounded extraction. */
  saveExtraction(
    id: string,
    extraction: CheckExtraction,
    status: "extracted" | "needs_review",
  ): Promise<void>;
  /** Any status but `completed` becomes `failed`, with a short error type. Never a message. */
  fail(id: string, errorType: string): Promise<void>;
}

/** For tests. Keeps its own copies, so a caller cannot change a stored check through a reference. */
export class InMemoryCheckStore implements AiCheckStore {
  readonly #checks = new Map<string, CheckRecord>();
  readonly #documents = new Map<string, CheckDocumentRef[]>();
  readonly #failures = new Map<string, string>();
  readonly #statuses = new Map<string, string[]>();
  readonly #events: CheckCompletedEvent[] = [];

  /** Adds a check that is not completed, with the documents it was started on. */
  put(check: PendingCheck, documents: readonly CheckDocumentRef[] = []): void {
    if (this.#checks.has(check.id)) throw new Error(`check ${check.id} already exists`);
    this.#checks.set(check.id, structuredClone(PendingCheck.parse(check)));
    this.#documents.set(check.id, z.array(CheckDocumentRef).parse(structuredClone(documents)));
    this.#statuses.set(check.id, [check.status]);
  }

  #pending(id: string, from: readonly PendingCheck["status"][], wanted: string): PendingCheck {
    const check = this.#checks.get(id);
    if (check === undefined) throw new CheckNotFound(id);
    if (check.status === "completed" || !from.includes(check.status))
      throw new CheckStatusConflict(id, check.status, wanted);
    return check;
  }

  #set(check: PendingCheck): void {
    this.#checks.set(check.id, PendingCheck.parse(check));
    this.#statuses.get(check.id)?.push(check.status);
  }

  documentsOf(id: string): Promise<CheckDocumentRef[]> {
    const documents = this.#documents.get(id);
    return documents === undefined
      ? Promise.reject(new CheckNotFound(id))
      : Promise.resolve(structuredClone(documents));
  }

  // A refused change is a rejected promise, never a throw, as a database call would give.
  markExtracting(id: string): Promise<void> {
    return this.#change(() => {
      const check = this.#pending(id, ["queued", "extracting"], "extracting");
      this.#set({ ...check, status: "extracting" });
    });
  }

  saveExtraction(
    id: string,
    extraction: CheckExtraction,
    status: "extracted" | "needs_review",
  ): Promise<void> {
    return this.#change(() => {
      const check = this.#pending(id, ["extracting"], status);
      this.#set({ ...check, status, extraction: structuredClone(CheckExtraction.parse(extraction)) });
    });
  }

  fail(id: string, errorType: string): Promise<void> {
    return this.#change(() => {
      const check = this.#pending(
        id,
        ["queued", "extracting", "extracted", "needs_review", "failed"],
        "failed",
      );
      this.#set({ ...check, status: "failed" });
      this.#failures.set(id, errorType);
    });
  }

  #change(change: () => void): Promise<void> {
    try {
      change();
      return Promise.resolve();
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error("the change was refused"));
    }
  }

  /** The error type a failed check was given. */
  failureOf(id: string): string | undefined {
    return this.#failures.get(id);
  }

  /** Every status the check has had, oldest first. */
  statusesOf(id: string): string[] {
    return [...(this.#statuses.get(id) ?? [])];
  }

  get(id: string): Promise<CheckRecord | undefined> {
    const check = this.#checks.get(id);
    return Promise.resolve(check === undefined ? undefined : structuredClone(check));
  }

  complete(check: CompletedCheck, event: CheckCompletedEvent): Promise<void> {
    const stored = this.#checks.get(check.id);
    if (stored === undefined) return Promise.reject(new CheckNotFound(check.id));
    if (stored.status === "completed") return Promise.reject(new CheckAlreadyCompleted(check.id));
    const completed = CompletedCheck.safeParse(check);
    if (!completed.success) return Promise.reject(new Error(`check ${check.id}: not a completed check`));
    this.#checks.set(check.id, structuredClone(completed.data));
    this.#statuses.get(check.id)?.push("completed");
    this.#events.push(structuredClone(event));
    return Promise.resolve();
  }

  /** The events appended so far, oldest first. */
  events(): CheckCompletedEvent[] {
    return structuredClone(this.#events);
  }
}
