import { sql } from "@clearshade/api/db";
import { CompletedCheck, type PendingCheck } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { completeCheck } from "../../src/checks/complete-check.js";
import { checkCompletedAppender, type FeedEvent } from "../../src/checks/pg/check-event.js";
import { PgCheckStore, type AppendCheckEvent } from "../../src/checks/pg/check-store.js";
import type { SqlClient } from "../../src/checks/pg/sql.js";
import { drizzleTransactions, sqlChunks, type SqlTagLike } from "../../src/checks/pg/transactions.js";
import {
  CheckAlreadyCompleted,
  CheckStatusConflict,
  InMemoryCheckStore,
  type CheckCompletedEvent,
} from "../../src/checks/store.js";
import { consistent, NOW, SANCTIONS, TEST_KEY, TITLE, TITLE_ID } from "./fixtures.js";

/*
 * The transaction that stores a report and its event, and what is handed to the event feed, with no
 * database: a few lines below stand for Drizzle. The same against PostgreSQL, with the platform's own
 * `appendEvent`, is in apps/api/test/checks/worker-stores.test.ts and test/platform/ai-check.test.ts.
 */
const CHECK_ID = "5e7e0d1b-00c1-4000-8000-000000000001";
const ORG_ID = "5e7e0d1b-00e1-4000-8000-00000000000e";

/** A `sql` helper that keeps what it was given, so a test can see what is text and what is a value. */
const recordingSql: SqlTagLike = {
  raw: (text) => ({ raw: text }),
  param: (value) => ({ param: value }),
  join: (chunks) => chunks,
};

type Statement = { text: string; values: unknown[] };

/** What a statement built with `recordingSql` says: its text with `?` for each value, and the values. */
function statementOf(query: unknown): Statement {
  const chunks = query as ({ raw: string } | { param: unknown })[];
  return {
    text: chunks
      .map((chunk) => ("raw" in chunk ? chunk.raw : "?"))
      .join("")
      .replace(/\s+/g, " ")
      .trim(),
    values: chunks.flatMap((chunk) => ("param" in chunk ? [chunk.param] : [])),
  };
}

/** A stand-in for a Drizzle database: one transaction at a time, which keeps what ran in it and how it ended. */
function fakeDrizzle(
  answer: (statement: Statement) => { rows?: unknown[]; rowCount?: number | null } = () => ({}),
) {
  const transactions: { statements: Statement[]; ended: "committed" | "rolled back" }[] = [];
  const db = {
    transaction: async <T>(
      work: (tx: {
        execute(query: never): Promise<{ rows: unknown[]; rowCount: number | null }>;
        id: number;
      }) => Promise<T>,
    ) => {
      const record: (typeof transactions)[number] = { statements: [], ended: "committed" };
      transactions.push(record);
      const tx = {
        id: transactions.length,
        execute: (query: never) => {
          const statement = statementOf(query);
          record.statements.push(statement);
          const { rows = [], rowCount = null } = answer(statement);
          return Promise.resolve({ rows, rowCount });
        },
      };
      try {
        return await work(tx);
      } catch (error) {
        record.ended = "rolled back";
        throw error;
      }
    },
  };
  return { db, transactions };
}

const noPool: SqlClient = {
  query: () => Promise.reject(new Error("the pool was used outside the transaction")),
};

/** A completed check, made by the job's own step on a store in memory. */
async function completedCheck(): Promise<{ check: CompletedCheck; event: CheckCompletedEvent }> {
  const store = new InMemoryCheckStore();
  const pending: PendingCheck = {
    id: CHECK_ID,
    titleId: TITLE_ID,
    requestedByOrganisationId: ORG_ID,
    createdAt: "2026-12-12T07:59:30.000Z",
    status: "extracted",
    extraction: consistent(),
  };
  store.put(pending);
  const check = await completeCheck(
    { store, key: TEST_KEY, now: () => NOW, sanctions: SANCTIONS },
    { checkId: CHECK_ID, title: TITLE },
  );
  const event = store.events()[0];
  if (event === undefined) throw new Error("no event");
  return { check, event };
}

describe("SQL text with values, as Drizzle takes it", () => {
  it("every $n becomes a bound value, in the order of the text, and the rest stays text", () => {
    expect(
      statementOf(
        sqlChunks(recordingSql, "update t set a = $2, b = $1::jsonb where id = $3 and a <> $2", [
          "B",
          "A",
          7,
        ]),
      ),
    ).toEqual({
      text: "update t set a = ?, b = ?::jsonb where id = ? and a <> ?",
      values: ["A", "B", 7, "A"],
    });
    expect(statementOf(sqlChunks(recordingSql, "select 1"))).toEqual({ text: "select 1", values: [] });
  });

  it("a value is never put into the text, whatever it holds", () => {
    const hostile = "'; drop table ai_checks; -- $1 $2";
    const statement = statementOf(sqlChunks(recordingSql, "select $1", [hostile]));
    expect(statement).toEqual({ text: "select ?", values: [hostile] });
  });

  it("refuses a statement that names a value it was not given", () => {
    expect(() => sqlChunks(recordingSql, "select $1, $2", ["only one"])).toThrow(
      "the statement names $2 and was given no such value",
    );
  });

  it("builds a statement the real `sql` helper accepts", () => {
    const chunks = sqlChunks(sql, "select $1::text as a, $2::int as b", ["x", 2]);
    expect(chunks).toHaveLength(5);
    expect(() => sql.join(chunks as Parameters<typeof sql.join>[0])).not.toThrow();
  });
});

describe("the report and its event, in one transaction", () => {
  const updated = (statement: Statement) =>
    statement.text.startsWith("update ai_checks") ? { rowCount: 1 } : {};

  it("the update and the event go through the same transaction, the update first, and it is kept", async () => {
    const { check, event } = await completedCheck();
    const { db, transactions } = fakeDrizzle(updated);
    const appended: { tx: number; event: CheckCompletedEvent; after: number }[] = [];
    const append: AppendCheckEvent<{ id: number }> = (tx, given) => {
      appended.push({ tx: tx.id, event: given, after: transactions[0]?.statements.length ?? 0 });
      return Promise.resolve();
    };
    await new PgCheckStore(noPool, drizzleTransactions(db, recordingSql), append).complete(check, event);

    expect(transactions).toHaveLength(1);
    expect(transactions[0]?.ended).toBe("committed");
    // The event was handed the transaction itself, after the report was written in it.
    expect(appended).toEqual([{ tx: 1, event, after: 1 }]);
    const update = transactions[0]?.statements[0];
    expect(update?.text).toContain("where id = ? and status in ('extracted', 'needs_review')");
    // The signed text itself is a bound value, as are the signature and the key.
    expect(update?.values.at(-1)).toBe(CHECK_ID);
    expect(update?.values).toContain(check.reportCanonical);
    expect(update?.values).toContain(check.signature);
    expect(update?.values).toContain(TEST_KEY.publicKeyHex);
    expect(update?.text).not.toContain(check.signature);
  });

  it("takes the report back when the event cannot be appended", async () => {
    const { check, event } = await completedCheck();
    const { db, transactions } = fakeDrizzle(updated);
    const store = new PgCheckStore(noPool, drizzleTransactions(db, recordingSql), () =>
      Promise.reject(new Error("the feed refused it")),
    );
    await expect(store.complete(check, event)).rejects.toThrow("the feed refused it");
    expect(transactions.map((transaction) => transaction.ended)).toEqual(["rolled back"]);
  });

  it("appends nothing for a check that already has a report, or is not ready for one", async () => {
    const { check, event } = await completedCheck();
    for (const [status, error] of [
      ["completed", CheckAlreadyCompleted],
      ["queued", CheckStatusConflict],
    ] as const) {
      const { db, transactions } = fakeDrizzle((statement) =>
        statement.text.startsWith("update ai_checks") ? { rowCount: 0 } : { rows: [{ status }] },
      );
      let appended = 0;
      const store = new PgCheckStore(noPool, drizzleTransactions(db, recordingSql), () => {
        appended += 1;
        return Promise.resolve();
      });
      await expect(store.complete(check, event)).rejects.toBeInstanceOf(error);
      expect(appended).toBe(0);
      expect(transactions.map((transaction) => transaction.ended)).toEqual(["rolled back"]);
    }
  });

  it("opens no transaction for what is not a completed check", async () => {
    const { check, event } = await completedCheck();
    const { db, transactions } = fakeDrizzle(updated);
    const store = new PgCheckStore(noPool, drizzleTransactions(db, recordingSql), () => Promise.resolve());
    await expect(store.complete({ ...check, signature: "" }, event)).rejects.toThrow("not a completed check");
    expect(transactions).toEqual([]);
  });
});

describe("`check.completed`, as it is handed to the platform's appendEvent", () => {
  it("carries the check's ID, the title's ID and the outcome, to the exporter, and nothing else", async () => {
    const { event } = await completedCheck();
    const given: { tx: string; event: FeedEvent }[] = [];
    const append = checkCompletedAppender<string>((tx, feedEvent) => {
      given.push({ tx, event: feedEvent });
      return Promise.resolve(1n);
    });
    await append("the transaction", event);
    expect(given).toEqual([
      {
        tx: "the transaction",
        event: {
          audienceOrgId: ORG_ID,
          type: "check.completed",
          titleId: TITLE_ID,
          subjectId: CHECK_ID,
          data: { checkId: CHECK_ID, titleId: TITLE_ID, outcome: "pass" },
        },
      },
    ]);
  });

  it("copies the three fields one by one: anything else on the event it is given does not reach the feed", async () => {
    const { event } = await completedCheck();
    const planted = {
      ...event,
      note: "TOTAL USD 48,500.00",
      data: { ...event.data, blNumber: "CS-DOL-000123", salt: "02".repeat(32), report: { any: "thing" } },
    };
    let seen: FeedEvent | undefined;
    await checkCompletedAppender<null>((_tx, feedEvent) => {
      seen = feedEvent;
      return Promise.resolve();
    })(null, planted);
    expect(Object.keys(seen ?? {}).sort()).toEqual(["audienceOrgId", "data", "subjectId", "titleId", "type"]);
    expect(Object.keys(seen?.data ?? {}).sort()).toEqual(["checkId", "outcome", "titleId"]);
    const text = JSON.stringify(seen);
    for (const quote of ["48,500", "CS-DOL", "02".repeat(32), "report", "salt"])
      expect(text, quote).not.toContain(quote);
  });

  it("lets the feed's refusal through, so that the report is not stored", async () => {
    const { event } = await completedCheck();
    const append = checkCompletedAppender<null>(() => Promise.reject(new Error("refused by the feed")));
    await expect(append(null, event)).rejects.toThrow("refused by the feed");
  });
});
