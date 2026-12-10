/**
 * The rule contract (issue #42). A rule is a pure function of its context: no I/O, no clock, no model.
 * The presentation date and the title's data come in through the context.
 */
import type {
  DocumentReadStatus,
  DocumentType,
  ExtractionFieldName,
  ExtractionListName,
} from "@clearshade/shared";

import type { SanctionsList } from "../sanctions/match.js";

export const RULE_IDS = [
  "R01",
  "R02",
  "R03",
  "R04",
  "R05",
  "R06",
  "R07",
  "R08",
  "R09",
  "R10",
  "R11",
  "R12",
] as const;
export type RuleId = (typeof RULE_IDS)[number];

export type Verdict = "pass" | "fail" | "needs_review";
export type RuleResult = { id: RuleId; result: Verdict; detail: string };
export type Rule = (ctx: RuleContext) => RuleResult;

/** What a rule learns about one field. Only a grounded field carries a value. */
export type FieldRead =
  /** The value is in the quote and the quote is on that page of a document that was read. */
  | { state: "grounded"; value: string; quote: string; page: number }
  /** The document was read and does not state this field. */
  | { state: "absent" }
  /** Stated or unknown, but not verified against the document's own text. No rule may use it. */
  | { state: "ungrounded" };
export type GroundedRead = Extract<FieldRead, { state: "grounded" }>;

/** The carrier's issue data for the title and its indexed on-chain datum (DESIGN §5.4). */
export type TitleFacts = {
  vessel: string;
  voyage: string;
  /** The document salt the carrier chose at issue: 32 bytes, lower-case hex. */
  docSalt: string;
  /** `doc_commitment` of the title's datum: 32 bytes, lower-case hex. */
  docCommitment: string;
};

export type RuleContext = {
  /** The value only if it is grounded, otherwise undefined. */
  get<T extends DocumentType>(type: T, name: ExtractionFieldName<T>): string | undefined;
  /** The same, telling a field the document does not state from one that is not grounded. */
  read<T extends DocumentType>(type: T, name: ExtractionFieldName<T>): FieldRead;
  /** A repeated field. Undefined if the document is missing or was not read. */
  list<T extends DocumentType>(type: T, name: ExtractionListName<T>): readonly FieldRead[] | undefined;
  /** The uploaded file of that type: its hash and how it read. */
  document(type: DocumentType): { sha256: string; status: DocumentReadStatus } | undefined;
  /** The UTC date of the check, `YYYY-MM-DD`. */
  readonly presentationDate: string;
  readonly title: TitleFacts;
  /** The sanctions snapshot R12 screens against, or null when none is configured. */
  readonly sanctions: SanctionsList | null;
};
