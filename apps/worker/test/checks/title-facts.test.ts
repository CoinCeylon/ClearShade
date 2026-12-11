import { describe, expect, it } from "vitest";

import type { SqlClient } from "../../src/checks/pg/sql.js";
import { titleFactsFromDatabase, TitleFactsUnavailable } from "../../src/checks/pg/title-facts.js";
import { r11 as rule11 } from "../../src/checks/rules/r11.js";
import { datumToJson } from "../../src/indexer/classify.js";
import { titleDatum } from "../platform/harness.js";
import { consistent, DOC_SALT, run, TITLE, TITLE_ID } from "./fixtures.js";

/*
 * A title's facts for rule R11, from a row of `titles`. The row is given by a few lines below; the
 * same against PostgreSQL, as the worker's own role, is in test/platform/ai-check.test.ts.
 */
type Row = { status: string; datum: unknown; blDetails: unknown; docSalt: string };

const COMMITMENT = "d1".repeat(32);
/** The datum as the indexer stores it (`datumToJson`), for a title as the platform's tests make one. */
const indexed = datumToJson(titleDatum());

const row = (over: Partial<Row> = {}): Row => ({
  status: "active",
  datum: indexed,
  blDetails: { vessel: { name: "Demo Voyager", imo: "9300001" }, voyage: "048W", portOfLoading: "LKCMB" },
  docSalt: DOC_SALT,
  ...over,
});

function database(rows: Row[]) {
  const asked: { text: string; values: unknown[] | undefined }[] = [];
  const db: SqlClient = {
    query: <R>(text: string, values?: unknown[]) => {
      asked.push({ text: text.replace(/\s+/g, " ").trim(), values });
      return Promise.resolve({ rows: rows as R[], rowCount: rows.length });
    },
  };
  return { facts: titleFactsFromDatabase(db), asked };
}

const problemOf = async (rows: Row[]) => {
  const error = await database(rows)
    .facts(TITLE_ID)
    .then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
  expect(error).toBeInstanceOf(TitleFactsUnavailable);
  const { code, message } = error as TitleFactsUnavailable;
  // The error is a code: nothing of the row, and never the salt.
  expect(message).toBe(`title facts: ${code}`);
  return code;
};

describe("a title's facts, from the indexed title", () => {
  it("are the carrier's vessel and voyage, the document salt, and the commitment of the datum the indexer read", async () => {
    const { facts, asked } = database([row()]);
    expect(await facts(TITLE_ID)).toEqual({
      vessel: "Demo Voyager",
      voyage: "048W",
      docSalt: DOC_SALT,
      docCommitment: COMMITMENT,
    });
    // One statement, by the title's ID, naming the columns it reads and no others.
    expect(asked).toEqual([
      {
        text: `select status, datum, bl_details as "blDetails", doc_salt as "docSalt" from titles where title_id = $1`,
        values: [TITLE_ID],
      },
    ]);
  });

  it("the datum is in the form the indexer stores: the commitment is found in it for every status a title can have", async () => {
    expect((indexed as { docCommitment: string }).docCommitment).toBe(COMMITMENT);
    for (const status of ["active", "pledged", "listed"])
      expect((await database([row({ status })]).facts(TITLE_ID)).docCommitment, status).toBe(COMMITMENT);
  });

  it("takes a vessel given as plain text, and trims what the carrier typed", async () => {
    const { facts } = database([row({ blDetails: { vessel: "  Demo Voyager ", voyage: " 048W\n" } })]);
    expect(await facts(TITLE_ID)).toMatchObject({ vessel: "Demo Voyager", voyage: "048W" });
  });

  it.each([
    ["no issue data", {}],
    ["issue data that is not an object", "Demo Voyager 048W"],
    ["a vessel with no name", { vessel: {}, voyage: 48 }],
    ["a list", [{ vessel: { name: "Demo Voyager" }, voyage: "048W" }]],
    ["nothing", null],
  ])(
    "with %s, the vessel and voyage are empty, and R11 does not decide on them",
    async (_name, blDetails) => {
      const facts = await database([row({ blDetails })]).facts(TITLE_ID);
      expect(facts).toMatchObject({ vessel: "", voyage: "", docCommitment: COMMITMENT });
      // The rule with these facts: the bill's vessel cannot be compared, so it is for a person.
      const r11 = run(rule11, consistent(), {
        title: { ...TITLE, vessel: facts.vessel, voyage: facts.voyage },
      });
      expect(r11.result).toBe("needs_review");
      expect(r11.detail).toContain("the carrier's issue data has no vessel");
    },
  );

  it("a title that is not in the table has no facts", async () => {
    expect(await problemOf([])).toBe("no-such-title");
  });

  it.each([
    ["issuing", "not-indexed"],
    ["surrendered", "not-indexed"],
    ["active", "not-indexed"],
    ["invalid_datum", "datum-unreadable"],
  ])("a title that is %s and has no datum has no facts: %s", async (status, code) => {
    expect(await problemOf([row({ status, datum: null })])).toBe(code);
  });

  it.each([
    ["a datum without a commitment", { status: "active", datum: { holder: "0e".repeat(28) } }],
    ["a commitment that is not 32 bytes", { status: "active", datum: { docCommitment: "d1".repeat(31) } }],
    ["a commitment in upper case", { status: "active", datum: { docCommitment: "D1".repeat(32) } }],
    ["a commitment that is not text", { status: "active", datum: { docCommitment: 1 } }],
    ["a datum that is a list", { status: "active", datum: [indexed] }],
    ["a datum the indexer marked unreadable", { status: "invalid_datum", datum: indexed }],
    ["a salt that is not 32 bytes", { status: "active", docSalt: "02".repeat(31) }],
  ] as const)("%s is not guessed at", async (_name, over) => {
    expect(await problemOf([row(over)])).toBe("datum-unreadable");
  });
});
