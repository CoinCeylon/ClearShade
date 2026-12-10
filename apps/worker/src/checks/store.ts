/**
 * Where checks are kept (issue #42, step 5). The database table comes with #14 and #41; this is the
 * interface the rules-and-report step needs from it, with an in-memory implementation for tests.
 *
 * What the real table must hold for a completed check: the canonical text in a `text` column (a JSON
 * column may reorder keys and reformat numbers, and then the hash no longer matches), `report_hash`,
 * `signature` and the signer's public key in hex, `ruleset_version`, `model_id`, the outcome and status
 * `completed`.
 */
import { CompletedCheck, PendingCheck, type CheckRecord, type RuleResult } from "@clearshade/shared";

/** `check.completed`, addressed to the exporter organisation only (the `events` table of #33). */
export type CheckCompletedEvent = {
  audienceOrgId: string;
  type: "check.completed";
  titleId: string;
  /** The check's ID. */
  subjectId: string;
  data: { checkId: string; outcome: RuleResult };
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

/** For tests. Keeps its own copies, so a caller cannot change a stored check through a reference. */
export class InMemoryCheckStore implements CheckStore {
  readonly #checks = new Map<string, CheckRecord>();
  readonly #events: CheckCompletedEvent[] = [];

  /** Adds a check that is not completed, as the extraction job (#41) leaves it. */
  put(check: PendingCheck): void {
    if (this.#checks.has(check.id)) throw new Error(`check ${check.id} already exists`);
    this.#checks.set(check.id, structuredClone(PendingCheck.parse(check)));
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
    this.#events.push(structuredClone(event));
    return Promise.resolve();
  }

  /** The events appended so far, oldest first. */
  events(): CheckCompletedEvent[] {
    return structuredClone(this.#events);
  }
}
