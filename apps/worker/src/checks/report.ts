/**
 * Builds the report of a check, then canonicalises, hashes and signs it (issue #42, DESIGN §10.1 steps 4
 * and 6, §10.4).
 *
 * The same extraction, title data and clock give the same report, byte for byte: the rules are pure, the
 * documents and fields are written in a fixed order, the canonical form sorts every key, and Ed25519
 * signatures are deterministic.
 */
import {
  blake2b256,
  canonicalCheckReport,
  CheckExtraction,
  CheckReport,
  EXTRACTION_FIELDS,
  EXTRACTION_LIST_FIELDS,
  hex,
  utf8,
  verifyCheckReport,
  type DocumentReadStatus,
  type DocumentType,
  type GroundedDocument,
  type GroundedExtractionField,
  type SignedCheckReport,
} from "@clearshade/shared";

import type { CheckerKey } from "./checker-key.js";
import { readField } from "./field-read.js";
import { MAX_FIELD_TEXT, toWellFormed, utcDateOf } from "./normalise.js";
import { decideOutcome } from "./outcome.js";
import {
  createRuleContext,
  RULE_IDS,
  RULESET_VERSION,
  runRules,
  type RuleContext,
  type RuleResult,
  type TitleFacts,
} from "./rules/index.js";
import type { SanctionsList } from "./sanctions/match.js";
import { sanctionsOf, screenParties } from "./sanctions/r12.js";

export const REPORT_SCHEMA = "clearshade.check/v1";

/** The order documents are written in, whatever order they were read in. */
const DOCUMENT_ORDER: readonly DocumentType[] = ["invoice", "packing_list", "bill_of_lading", "lc_terms"];

export type CheckInput = {
  titleId: string;
  /** The grounded extraction from #41. */
  extraction: CheckExtraction;
  /** The carrier's issue data and the indexed datum of the title. */
  title: TitleFacts;
  /** The instant of the check. Its UTC date is the presentation date, and it is the report's `createdAt`. */
  now: Date;
  /** The sanctions snapshot to screen against, or null when none is configured (R12 then says so). */
  sanctions: SanctionsList | null;
};

type ReportField = CheckReport["documents"][number]["fields"][string];
type AnyFields = Readonly<Record<string, GroundedExtractionField | GroundedExtractionField[] | undefined>>;

/** Text as the report carries it: cut at `MAX_FIELD_TEXT` characters, and well-formed Unicode. */
function reportText(text: string | null): string | null {
  if (text === null) return null;
  return toWellFormed(text.length > MAX_FIELD_TEXT ? `${text.slice(0, MAX_FIELD_TEXT)}…` : text);
}

/**
 * One field as the report states it. `grounded` is true exactly when the rules were allowed to use the
 * value. A page that is not a page number is written as null, a string that is not well-formed Unicode
 * has the offending code units replaced, and an over-long string is cut: none of these can be grounded.
 */
function reportField(status: DocumentReadStatus, field: GroundedExtractionField): ReportField {
  const page = field.page !== null && Number.isSafeInteger(field.page) && field.page >= 1 ? field.page : null;
  return {
    value: reportText(field.value),
    quote: reportText(field.quote),
    page,
    grounded: readField(status, field).state === "grounded",
  };
}

function reportDocument(document: GroundedDocument): CheckReport["documents"][number] {
  const fields: Record<string, ReportField> = {};
  const source = document.fields as AnyFields | null;
  if (source !== null) {
    for (const name of EXTRACTION_FIELDS[document.type]) {
      const field = source[name];
      if (field !== undefined && !Array.isArray(field)) fields[name] = reportField(document.status, field);
    }
    for (const name of EXTRACTION_LIST_FIELDS[document.type]) {
      const entries = source[name];
      if (Array.isArray(entries))
        entries.forEach((entry, index) => {
          fields[`${name}[${index}]`] = reportField(document.status, entry);
        });
    }
  }
  return { type: document.type, sha256: document.sha256, fields };
}

/**
 * The report's `sanctions` member, from the same screening R12 ran. If the screening cannot be repeated
 * or R12 did not answer, the report says "not screened": it never says more than R12 did.
 */
function sanctionsMember(ctx: RuleContext, rules: readonly RuleResult[]): CheckReport["sanctions"] {
  const r12 = rules.find((rule) => rule.id === "R12");
  if (r12 === undefined) return { result: "not_screened", listsVersion: null };
  try {
    return sanctionsOf(screenParties(ctx), r12.result);
  } catch {
    return { result: "not_screened", listsVersion: null };
  }
}

/**
 * Runs the rules and builds the report in the exact §10.4 shape. The outcome comes from the rule results
 * and the documents' read statuses only. The `sanctions` member states what R12's screening found.
 * The result is validated with `CheckReport`. Throws on input that is not valid.
 */
export function buildReport(input: CheckInput): CheckReport {
  const extraction = CheckExtraction.parse(input.extraction);
  const presentationDate = utcDateOf(input.now);
  const createdAt = input.now.toISOString();

  const ctx = createRuleContext({
    extraction,
    presentationDate,
    title: input.title,
    sanctions: input.sanctions,
  });
  const rules = runRules(ctx);
  if (rules.length !== RULE_IDS.length || rules.some((rule, index) => rule.id !== RULE_IDS[index]))
    throw new Error("buildReport: the rule results are not the complete ruleset");

  const byType = new Map(extraction.documents.map((document) => [document.type, document]));
  const present = DOCUMENT_ORDER.flatMap((type) => byType.get(type) ?? []);
  // A document that was never uploaded needs a person as much as one that could not be read.
  const statuses = DOCUMENT_ORDER.map((type) => byType.get(type)?.status ?? "needs_human_review");

  return CheckReport.parse({
    schema: REPORT_SCHEMA,
    titleId: input.titleId,
    documents: present.map(reportDocument),
    rules,
    sanctions: sanctionsMember(ctx, rules),
    outcome: decideOutcome(rules, statuses),
    model: toWellFormed(extraction.model),
    rulesetVersion: RULESET_VERSION,
    createdAt,
  });
}

/** A signed report with the public key of the key that signed it, all in lower-case hex. */
export type SignedReport = SignedCheckReport & { publicKey: string };

/**
 * Canonicalises (RFC 8785), hashes (blake2b-256) and signs (Ed25519 over the 32-byte hash) a report.
 * The result is verified with the shared `verifyCheckReport` before it is returned, so nothing that a
 * bank node would refuse is ever stored.
 */
export function signReport(report: CheckReport, key: CheckerKey): SignedReport {
  const canonical = canonicalCheckReport(report);
  const reportHash = blake2b256(utf8(canonical));
  const signed: SignedCheckReport = {
    canonical,
    reportHash: hex(reportHash),
    signature: hex(key.sign(reportHash)),
  };
  const verdict = verifyCheckReport(signed, key.publicKey);
  if (!verdict.ok) throw new Error(`signReport: the signed report does not verify (${verdict.reason})`);
  return { ...signed, publicKey: key.publicKeyHex };
}
