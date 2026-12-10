/**
 * Shared by the rule files. A rule is a conjunction of parts, each `pass`, `fail` or `needs_review`:
 *  - `fail` if a part fails. A failure is always decided by grounded values alone;
 *  - otherwise `needs_review` if a part could not be decided, naming the fields that are missing;
 *  - otherwise `pass`.
 * So a field that is not grounded can never turn a rule into `pass` or `fail`.
 */
import type { DocumentType, ExtractionFieldName } from "@clearshade/shared";

import { show } from "../normalise.js";
import type { FieldRead, GroundedRead, RuleContext, RuleId, RuleResult, Verdict } from "./types.js";

export type Part = { result: Verdict; note: string };
export const pass = (note = ""): Part => ({ result: "pass", note });
export const fail = (note: string): Part => ({ result: "fail", note });
export const review = (note: string): Part => ({ result: "needs_review", note });

/** A document type with one of its own field names. */
export type FieldRef = {
  [T in DocumentType]: readonly [type: T, name: ExtractionFieldName<T>];
}[DocumentType];
export const field = <T extends DocumentType>(type: T, name: ExtractionFieldName<T>): FieldRef =>
  [type, name] as unknown as FieldRef;
export const nameOf = (ref: FieldRef): string => `${ref[0]}.${ref[1]}`;

export function readRef(ctx: RuleContext, ref: FieldRef): FieldRead {
  return (ctx.read as (type: DocumentType, name: string) => FieldRead)(ref[0], ref[1]);
}

/** A part that names the fields a rule needed and could not use. */
export function notGrounded(refs: readonly FieldRef[]): Part {
  const names = refs.map(nameOf);
  return review(
    `Not decided: ${names.join(", ")} ${names.length === 1 ? "is" : "are"} missing or not grounded in the document text`,
  );
}

/** A part for a grounded value that is not in the form the rule can compare. */
export function unreadable(ref: FieldRef, expected: string): Part {
  return review(`Not decided: ${nameOf(ref)} is not ${expected}`);
}

type GroundedAll<R extends readonly FieldRef[]> = { [I in keyof R]: GroundedRead };

/** All the fields grounded, or the part that names those that are not. */
export function readAll<const R extends readonly FieldRef[]>(
  ctx: RuleContext,
  refs: R,
): { ok: true; fields: GroundedAll<R> } | { ok: false; part: Part } {
  const reads = refs.map((ref) => readRef(ctx, ref));
  const missing = refs.filter((_, index) => reads[index]?.state !== "grounded");
  if (missing.length > 0) return { ok: false, part: notGrounded(missing) };
  return { ok: true, fields: reads as unknown as GroundedAll<R> };
}

/**
 * Compares two fields by a key. Not decided if either is not grounded or has no key; `pass` if the keys
 * match; otherwise `fail` with both values in the note.
 */
export function compareFields<K>(
  ctx: RuleContext,
  a: FieldRef,
  b: FieldRef,
  options: {
    key: (text: string) => K | undefined;
    same?: (a: K, b: K) => boolean;
    expected: string;
    labels: readonly [string, string];
  },
): Part {
  const both = readAll(ctx, [a, b]);
  if (!both.ok) return both.part;
  const [left, right] = both.fields;
  const leftKey = options.key(left.value);
  if (leftKey === undefined) return unreadable(a, options.expected);
  const rightKey = options.key(right.value);
  if (rightKey === undefined) return unreadable(b, options.expected);
  const same = options.same ? options.same(leftKey, rightKey) : leftKey === rightKey;
  return same
    ? pass()
    : fail(`${options.labels[0]} ${show(left.value)} is not the ${options.labels[1]} ${show(right.value)}`);
}

/** The rule's result from its parts. `passDetail` is the sentence for a pass. */
export function conclude(
  id: RuleId,
  parts: readonly Part[],
  passDetail: string,
  failPrefix = "",
): RuleResult {
  const failed = parts.filter((part) => part.result === "fail");
  if (failed.length > 0)
    return { id, result: "fail", detail: failPrefix + failed.map((part) => part.note).join("; ") };
  const undecided = parts.filter((part) => part.result === "needs_review");
  if (undecided.length > 0)
    return { id, result: "needs_review", detail: undecided.map((part) => part.note).join("; ") };
  return { id, result: "pass", detail: passDetail };
}
