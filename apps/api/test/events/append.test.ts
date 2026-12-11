import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { appendEvent, appendEvents, EventRefused, type NewEvent } from "../../src/events/append.js";
import { seededDatabase, type Seeded } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import {
  BL_NUMBER_A,
  BL_SALT_A,
  BL_SALT_B,
  DOC_SALT_A,
  eventFixture,
  handOver,
  TITLE_A,
  TITLE_B,
  type Fixture,
} from "./harness.js";

const found = await findTestDatabase();

describe.skipIf(!found.ok)("appendEvent", () => {
  let seeded: Seeded;
  let fixture: Fixture;

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
    fixture = await eventFixture(seeded);
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });

  const append = (event: NewEvent) => seeded.db.transaction((tx) => appendEvent(tx, event));
  const refusal = async (event: NewEvent) =>
    append(event).then(
      () => "accepted",
      (error: unknown) => (error instanceof EventRefused ? error.code : `threw ${String(error)}`),
    );
  const rows = async () =>
    (
      await seeded.database.admin.query<{
        id: string;
        audience_org_id: string;
        type: string;
        title_id: string | null;
        subject_id: string | null;
        data: Record<string, unknown>;
      }>("select id, audience_org_id, type, title_id, subject_id, data from events order by id")
    ).rows;
  const count = async () => (await rows()).length;

  it("writes one row for one organisation, with what it was given", async () => {
    const id = await append({
      audienceOrgId: fixture.org["demo-ocean-line"] ?? "",
      type: "title.issued",
      titleId: TITLE_A,
      subjectId: "7f".repeat(32),
      data: { txHash: "7f".repeat(32), status: "active" },
    });
    expect((await rows()).at(-1)).toEqual({
      id: id.toString(),
      audience_org_id: fixture.org["demo-ocean-line"],
      type: "title.issued",
      title_id: TITLE_A,
      subject_id: "7f".repeat(32),
      data: { txHash: "7f".repeat(32), status: "active" },
    });
  });

  it("refuses to write outside a transaction, where its lock would not hold", async () => {
    const before = await count();
    const outside = appendEvent(seeded.db as unknown as Parameters<typeof appendEvent>[0], {
      audienceOrgId: fixture.org["bank-a"] ?? "",
      type: "transaction.submitted",
    });
    await expect(outside).rejects.toMatchObject({ code: "not-in-transaction" });
    expect(await count()).toBe(before);
  });

  it("makes a second writer wait until the first has committed, so IDs appear in order", async () => {
    const audienceOrgId = fixture.org["bank-a"] ?? "";
    let releaseFirst = (): void => undefined;
    const held = new Promise<void>((resolve) => (releaseFirst = resolve));
    let firstId = 0n;
    let secondDone = false;

    const first = seeded.db.transaction(async (tx) => {
      firstId = await appendEvent(tx, { audienceOrgId, type: "transaction.submitted", data: { n: 1 } });
      await held;
    });
    // Wait until the first writer holds the lock.
    await expect
      .poll(async () => {
        const locks = await seeded.database.admin.query(
          "select 1 from pg_locks where locktype = 'advisory' and granted and database = (select oid from pg_database where datname = current_database())",
        );
        return locks.rowCount;
      })
      .toBe(1);
    const second = seeded.db
      .transaction((tx) => appendEvent(tx, { audienceOrgId, type: "transaction.submitted", data: { n: 2 } }))
      .then((id) => {
        secondDone = true;
        return id;
      });
    // The second writer is queued behind the lock: it has written nothing.
    await expect
      .poll(async () => {
        const waiting = await seeded.database.admin.query(
          "select 1 from pg_locks where locktype = 'advisory' and not granted and database = (select oid from pg_database where datname = current_database())",
        );
        return waiting.rowCount;
      })
      .toBe(1);
    expect(secondDone).toBe(false);

    releaseFirst();
    await first;
    const secondId = await second;
    expect(secondId).toBeGreaterThan(firstId);
  });

  it("writes nothing of a batch when one event of it is refused", async () => {
    const before = await count();
    const audienceOrgId = fixture.org["bank-a"] ?? "";
    const batch = seeded.db.transaction((tx) =>
      appendEvents(tx, [
        { audienceOrgId, type: "title.pledged", titleId: TITLE_A, data: { txHash: "11".repeat(32) } },
        { audienceOrgId, type: "title.listed", titleId: TITLE_A, data: { price: 5 } },
      ]),
    );
    await expect(batch).rejects.toBeInstanceOf(EventRefused);
    expect(await count()).toBe(before);
  });

  describe("what an event may not carry", () => {
    const base = () => ({
      audienceOrgId: fixture.org["bank-b"] ?? "",
      type: "title.pledged",
      titleId: TITLE_A,
    });

    it("refuses a field that names an amount, a price, a salt, a bill number or a lender", async () => {
      const before = await count();
      for (const key of [
        "amount",
        "loanAmount",
        "lender_amount",
        "price",
        "interestRate",
        "tenor",
        "blSalt",
        "doc_salt",
        "blNumber",
        "bill_number",
        "lender",
        "lenderName",
        "bankName",
        "client",
      ]) {
        expect(await refusal({ ...base(), data: { [key]: "x" } }), key).toBe("forbidden-field");
        // Nested, and in a list, too.
        expect(await refusal({ ...base(), data: { details: [{ inner: { [key]: 1 } }] } }), key).toBe(
          "forbidden-field",
        );
      }
      expect(await count()).toBe(before);
    });

    it("refuses a title's salt under any name, for any title, and inside a longer text", async () => {
      const before = await count();
      for (const salt of [BL_SALT_A, DOC_SALT_A, BL_SALT_B]) {
        expect(await refusal({ ...base(), data: { reference: salt } })).toBe("carries-salt");
        expect(await refusal({ ...base(), data: { note: `see ${salt.toUpperCase()} for details` } })).toBe(
          "carries-salt",
        );
        // An event about no title, or about another title, may not carry it either.
        expect(
          await refusal({
            audienceOrgId: base().audienceOrgId,
            type: "transaction.submitted",
            data: { h: salt },
          }),
        ).toBe("carries-salt");
        expect(await refusal({ ...base(), titleId: TITLE_B, data: { list: [[salt]] } })).toBe("carries-salt");
      }
      expect(await count()).toBe(before);
    });

    it("refuses the title's bill number, however it is spaced or cased", async () => {
      const before = await count();
      for (const text of [BL_NUMBER_A, "demo-000123", "DEMO123", "ref: demo 123."])
        expect(await refusal({ ...base(), data: { reference: text } }), text).toBe("carries-bill-number");
      expect(await count()).toBe(before);
    });

    it("refuses the name of a bank", async () => {
      const before = await count();
      for (const text of ["Bank A (Colombo)", "financed by bank a (colombo)", "BANK C (HAMBURG)"])
        expect(await refusal({ ...base(), data: { by: text } }), text).toBe("carries-bank-name");
      expect(await count()).toBe(before);
    });

    it("refuses a type that is not words joined by dots, and data that is not plain JSON", async () => {
      for (const type of ["", "title", "Title.Issued", "title.issued!", "title..issued", ".issued"])
        expect(await refusal({ ...base(), type }), type).toBe("bad-type");
      const cyclic: Record<string, unknown> = {};
      cyclic.self = cyclic;
      const bad: unknown[] = [
        { when: new Date() },
        { n: Number.NaN },
        { big: 1n },
        { deep: { a: { b: { c: { d: { e: { f: { g: 1 } } } } } } } },
        { text: "x".repeat(17_000) },
        cyclic,
      ];
      for (const data of bad)
        expect(await refusal({ ...base(), data: data as NewEvent["data"] })).toBe("bad-data");
    });

    it("accepts IDs and public fields", async () => {
      expect(
        await refusal({
          ...base(),
          subjectId: "42".repeat(32),
          data: { txHash: "42".repeat(32), status: "pledged", titleId: TITLE_A, generatedAt: "2026-12-10" },
        }),
      ).toBe("accepted");
    });
  });

  describe("a financing request", () => {
    const received = (audience: string, data: unknown, titleId: string | null = TITLE_A): NewEvent => ({
      audienceOrgId: fixture.org[audience] ?? "",
      type: "financing_request.received",
      titleId,
      subjectId: fixture.requestToA,
      data: data as NewEvent["data"],
    });

    it("goes to the bank the exporter chose, with the bill number, its salt and the signed report", async () => {
      const data = handOver(fixture.requestToA, fixture.checkId);
      expect(await refusal(received("bank-a", data))).toBe("accepted");
      const row = (await rows()).at(-1);
      expect(row).toMatchObject({
        audience_org_id: fixture.org["bank-a"],
        type: "financing_request.received",
      });
      expect(row?.data).toEqual(data);
    });

    it("salt_goes_to_the_chosen_bank_only: refused for every other organisation", async () => {
      const before = await count();
      const data = handOver(fixture.requestToA, fixture.checkId);
      for (const audience of [
        "bank-b",
        "bank-c",
        "demo-ocean-line",
        "demo-tea-exports",
        "demo-imports-hamburg",
        "consortium",
      ])
        expect(await refusal(received(audience, data)), audience).toBe("wrong-recipient");
      expect(await count()).toBe(before);
      // Bank B's whole feed, and every other row but Bank A's, is free of the salt and the bill number.
      const others = (await rows()).filter((row) => row.audience_org_id !== fixture.org["bank-a"]);
      expect(JSON.stringify(others)).not.toContain(BL_SALT_A);
      expect(JSON.stringify(others)).not.toContain(BL_NUMBER_A);
    });

    it("refuses a request that does not exist, names another title, or is addressed under another title", async () => {
      const data = handOver(fixture.requestToA, fixture.checkId);
      const unknown = handOver("00000000-0000-4000-8000-000000000000", fixture.checkId);
      expect(await refusal(received("bank-a", unknown))).toBe("wrong-recipient");
      // Bank B's own request, but carrying title A's bill and salt.
      expect(await refusal(received("bank-b", handOver(fixture.requestToB, fixture.checkId, TITLE_A)))).toBe(
        "wrong-recipient",
      );
      expect(await refusal(received("bank-a", data, TITLE_B))).toBe("wrong-recipient");
    });

    it("refuses anything but the shared form: a missing report, an extra field, an amount", async () => {
      const data = handOver(fixture.requestToA, fixture.checkId);
      const changed: unknown[] = [
        { request: data.request },
        { ...data, amount: 5 },
        { ...data, request: { ...data.request, amount: 5 } },
        { ...data, request: { ...data.request, blSalt: "AB".repeat(32) } },
        { ...data, report: { canonical: "", signature: "ab" } },
        {},
      ];
      for (const payload of changed) expect(await refusal(received("bank-a", payload))).toBe("bad-data");
    });

    it("does not let the salt out under another event type, even to the chosen bank", async () => {
      const data = handOver(fixture.requestToA, fixture.checkId);
      expect(
        await refusal({
          audienceOrgId: fixture.org["bank-a"] ?? "",
          type: "financing_request.updated",
          titleId: TITLE_A,
          data,
        }),
      ).toBe("forbidden-field");
    });
  });

  it("lets check.completed carry the check, the title and the outcome, and nothing else", async () => {
    const event = (data: Record<string, unknown>): NewEvent => ({
      audienceOrgId: fixture.org["demo-tea-exports"] ?? "",
      type: "check.completed",
      titleId: TITLE_A,
      subjectId: fixture.checkId,
      data: data as NewEvent["data"],
    });
    const data = { checkId: fixture.checkId, titleId: TITLE_A, outcome: "pass" };
    expect(await refusal(event(data))).toBe("accepted");
    for (const changed of [
      { ...data, reportHash: "e7".repeat(32) },
      { ...data, report: { fields: [] } },
      { ...data, outcome: "approved" },
      { checkId: fixture.checkId, outcome: "pass" },
      {},
    ])
      expect(await refusal(event(changed))).toBe("bad-data");
  });

  it("check.completed is a closed event: it can say only what the check's own row says, to the organisation that ran it", async () => {
    const exporterOrg = fixture.org["demo-tea-exports"] ?? "";
    const good: NewEvent = {
      audienceOrgId: exporterOrg,
      type: "check.completed",
      titleId: TITLE_A,
      subjectId: fixture.checkId,
      data: { checkId: fixture.checkId, titleId: TITLE_A, outcome: "pass" },
    };
    expect(await refusal(good)).toBe("accepted");
    // The subject may be left out; if it is given, it is the check.
    expect(await refusal({ ...good, subjectId: null })).toBe("accepted");
    expect(await refusal({ ...good, subjectId: BL_NUMBER_A })).toBe("bad-data");

    // The title in the data is the event's own title, which is a real title: a salt has the same
    // form as a title's ID, and has no place to go.
    for (const titleId of [BL_SALT_A, DOC_SALT_A, TITLE_B])
      expect(await refusal({ ...good, data: { ...good.data, titleId } }), titleId).toBe("bad-data");
    expect(await refusal({ ...good, titleId: null })).toBe("bad-data");
    // Both changed together: the check is not a check of that title.
    expect(await refusal({ ...good, titleId: TITLE_B, data: { ...good.data, titleId: TITLE_B } })).toBe(
      "wrong-recipient",
    );

    // The check exists, is completed, and has that outcome.
    const noCheck = "5e7e0d1b-00c9-4000-8000-000000000009";
    expect(await refusal({ ...good, subjectId: noCheck, data: { ...good.data, checkId: noCheck } })).toBe(
      "wrong-recipient",
    );
    for (const outcome of ["fail", "needs_review"])
      expect(await refusal({ ...good, data: { ...good.data, outcome } }), outcome).toBe("wrong-recipient");

    // It goes to the organisation that ran the check, and to no other: not a bank, not the carrier.
    for (const other of ["bank-a", "bank-b", "demo-ocean-line"])
      expect(await refusal({ ...good, audienceOrgId: fixture.org[other] ?? "" }), other).toBe(
        "wrong-recipient",
      );
  });

  it("is append-only for the role the API runs as", async () => {
    const audienceOrgId = fixture.org["bank-a"] ?? "";
    await append({ audienceOrgId, type: "transaction.submitted", data: { n: 3 } });
    const code = async (query: string) =>
      seeded.db.execute(sql.raw(query)).then(
        () => "allowed",
        (error: unknown) => (error as { cause?: { code?: string } }).cause?.code ?? "unknown",
      );
    expect(await code("update events set type = 'x.y'")).toBe("42501");
    expect(await code("delete from events")).toBe("42501");
    expect(await code("truncate events")).toBe("42501");
    expect(await dumpEverything(seeded.database.admin)).toContain("transaction.submitted");
  });
});
