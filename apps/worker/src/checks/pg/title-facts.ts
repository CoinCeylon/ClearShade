/**
 * What rule R11 compares the uploaded bill of lading with (issue #42): the carrier's issue data of the
 * title and the document commitment of its datum, from the platform's `titles` table.
 *
 *   vessel, voyage    `bl_details`, as the carrier gave them when the title was issued
 *   docSalt           `doc_salt`, chosen by the carrier at issue
 *   docCommitment     `datum.docCommitment`: the title's datum as the indexer last read it from the
 *                     chain (#33). Never the platform's own record of what it meant to commit to.
 *
 * A title whose datum the indexer has not read, or cannot read, has no commitment to compare with.
 * Then there are no facts, and the check is not decided on a guess: this throws, the job is run again
 * later (the indexer may have caught up), and after the last attempt the check is `failed` with a code.
 *
 * The salt goes to the rule and nowhere else: it is not logged and is not put in an error.
 */
import type { TitleFacts } from "../rules/index.js";
import type { SqlClient } from "./sql.js";

export type TitleFactsProblem = "no-such-title" | "not-indexed" | "datum-unreadable";

/** The title has no facts to check against. The message is a code. */
export class TitleFactsUnavailable extends Error {
  override readonly name = "TitleFactsUnavailable";
  constructor(readonly code: TitleFactsProblem) {
    super(`title facts: ${code}`);
  }
}

const HEX_32 = /^[0-9a-f]{64}$/;

type Row = { status: string; datum: unknown; blDetails: unknown; docSalt: string };

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** A member of an object that came out of a JSON column, or undefined. */
function member(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[name]
    : undefined;
}

/**
 * The issue data's vessel name: `vessel.name`, as `TitleIssueRequest` of @clearshade/shared has it.
 * A vessel given as plain text is taken too. Nothing else is looked for.
 */
function vesselOf(blDetails: unknown): string {
  const vessel = member(blDetails, "vessel");
  return typeof vessel === "string" ? vessel.trim() : text(member(vessel, "name"));
}

/**
 * Reads a title's facts. A vessel or voyage the issue data does not state is given as empty text,
 * and R11 then says it could not decide that part; a title without a readable datum throws.
 */
export function titleFactsFromDatabase(db: SqlClient): (titleId: string) => Promise<TitleFacts> {
  return async (titleId) => {
    const { rows } = await db.query<Row>(
      `select status, datum, bl_details as "blDetails", doc_salt as "docSalt" from titles where title_id = $1`,
      [titleId],
    );
    const row = rows[0];
    if (row === undefined) throw new TitleFactsUnavailable("no-such-title");
    // `issuing`: the mint has not been seen yet. `surrendered`: the token is burned and has no datum.
    if (row.datum === null || row.datum === undefined)
      throw new TitleFactsUnavailable(row.status === "invalid_datum" ? "datum-unreadable" : "not-indexed");
    const docCommitment = member(row.datum, "docCommitment");
    if (row.status === "invalid_datum" || typeof docCommitment !== "string" || !HEX_32.test(docCommitment))
      throw new TitleFactsUnavailable("datum-unreadable");
    if (!HEX_32.test(row.docSalt)) throw new TitleFactsUnavailable("datum-unreadable");
    return {
      vessel: vesselOf(row.blDetails),
      voyage: text(member(row.blDetails, "voyage")),
      docSalt: row.docSalt,
      docCommitment,
    };
  };
}
