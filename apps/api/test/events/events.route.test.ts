import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { App } from "../../src/app.js";
import { hashApiKey } from "../../src/auth/api-keys.js";
import { appendEvent, type NewEvent } from "../../src/events/append.js";
import { decodeCursor, encodeCursor } from "../../src/routes/v1/events.js";
import { authApp, bearer, call, EMAIL, seededDatabase, signIn, type Seeded } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { BL_NUMBER_A, BL_SALT_A, eventFixture, handOver, TITLE_A, TITLE_B, type Fixture } from "./harness.js";

const found = await findTestDatabase();

type Page = {
  data: {
    cursor: string;
    type: string;
    occurredAt: string;
    titleId: string | null;
    data: Record<string, unknown>;
  }[];
  nextCursor: string | null;
};

describe("feed cursors", () => {
  it("are opaque text that stands for one ID, and nothing else is a cursor", () => {
    for (const id of [1n, 42n, 9_223_372_036_854_775_807n]) {
      const cursor = encodeCursor(id);
      expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(decodeCursor(cursor)).toBe(id);
    }
    const text = (value: string) => Buffer.from(value).toString("base64url");
    for (const bad of [
      "",
      "!!",
      "a b",
      text("-1"),
      text("01"),
      text("1.5"),
      text("abc"),
      text("1 "),
      text("9223372036854775808"),
      text("1".repeat(30)),
      "x".repeat(33),
      // The same ID written another way in base64: one cursor for one ID.
      `${text("12")}=`,
    ])
      expect(decodeCursor(bad), bad).toBeUndefined();
  });
});

describe.skipIf(!found.ok)("GET /v1/events", () => {
  let seeded: Seeded;
  let fixture: Fixture;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
    fixture = await eventFixture(seeded);
    app = (await authApp(seeded)).app;
  });
  afterAll(async () => {
    await app?.close();
    await seeded?.database.drop();
  });
  afterEach(async () => {
    await seeded.database.admin.query("truncate events restart identity cascade");
  });

  const bankA = () => bearer(seeded.keys["bank-a/bank-node"]);
  const bankB = () => bearer(seeded.keys["bank-b/bank-node"]);
  const append = (slug: string, event: Omit<NewEvent, "audienceOrgId">) =>
    seeded.db.transaction((tx) => appendEvent(tx, { ...event, audienceOrgId: fixture.org[slug] ?? "" }));
  const read = async (headers: Record<string, string>, query = "") => {
    const response = await call(app, { method: "GET", url: `/v1/events${query}`, headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Page>();
  };

  it("needs a caller: 401 without credentials, 403 for a key without the scope", async () => {
    expectProblem(await call(app, { method: "GET", url: "/v1/events" }), 401, "unauthenticated");
    const keyHash = hashApiKey(seeded.keys["bank-a/bank-node"] ?? "");
    await seeded.database.admin.query(
      "update api_keys set scopes = array_remove(scopes, 'events:read') where key_hash = $1",
      [keyHash],
    );
    try {
      expectProblem(
        await call(app, { method: "GET", url: "/v1/events", headers: bankA() }),
        403,
        "forbidden",
      );
    } finally {
      await seeded.database.admin.query(
        "update api_keys set scopes = array_append(scopes, 'events:read') where key_hash = $1",
        [keyHash],
      );
    }
    expect((await read(bankA())).data).toEqual([]);
  });

  it("gives an event as cursor, type, time, title and data, and nothing else", async () => {
    await append("bank-a", {
      type: "title.pledged",
      titleId: TITLE_A,
      subjectId: "7f".repeat(32),
      data: { txHash: "7f".repeat(32), status: "pledged" },
    });
    const page = await read(bankA());
    expect(page.data).toHaveLength(1);
    const [event] = page.data;
    expect(Object.keys(event ?? {}).sort()).toEqual(["cursor", "data", "occurredAt", "titleId", "type"]);
    expect(event).toMatchObject({
      type: "title.pledged",
      titleId: TITLE_A,
      data: { txHash: "7f".repeat(32), status: "pledged" },
    });
    expect(new Date(event?.occurredAt ?? "").toISOString()).toBe(event?.occurredAt);
    expect(page.nextCursor).toBe(event?.cursor);
    // The organisation's ID is not in the answer: the caller knows who it is.
    expect(JSON.stringify(page)).not.toContain(fixture.org["bank-a"]);
  });

  it("pages by cursor, in the order the events were written, without a gap or a repeat", async () => {
    for (let n = 1; n <= 7; n += 1) await append("bank-a", { type: "transaction.submitted", data: { n } });
    const seen: number[] = [];
    let after: string | null = null;
    const sizes: number[] = [];
    for (let round = 0; round < 4; round += 1) {
      const page: Page = await read(bankA(), `?limit=3${after === null ? "" : `&after=${after}`}`);
      sizes.push(page.data.length);
      seen.push(...page.data.map((event) => event.data.n as number));
      // A poller always has a cursor to send next, also after an empty page.
      if (page.data.length === 0) expect(page.nextCursor).toBe(after);
      else expect(page.nextCursor).toBe(page.data.at(-1)?.cursor);
      after = page.nextCursor;
    }
    expect(sizes).toEqual([3, 3, 1, 0]);
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);

    // An event written later comes after the cursor the poller holds.
    await append("bank-a", { type: "transaction.submitted", data: { n: 8 } });
    expect((await read(bankA(), `?after=${after ?? ""}`)).data.map((event) => event.data.n)).toEqual([8]);
    // The cursor of any event works, not only the last of a page.
    const all = await read(bankA());
    expect(
      (await read(bankA(), `?after=${all.data[4]?.cursor ?? ""}`)).data.map((event) => event.data.n),
    ).toEqual([6, 7, 8]);
    // With no events at all and no cursor, there is no cursor to give.
    expect(await read(bankB())).toEqual({ data: [], nextCursor: null });
  });

  it("limits a page to 100 by default and 500 at most, and refuses any other limit or cursor", async () => {
    const audienceOrgId = fixture.org["bank-a"] ?? "";
    // Written directly: 120 rows through appendEvent would test nothing more.
    await seeded.database.admin.query(
      "insert into events (audience_org_id, type, data) select $1, 'transaction.submitted', jsonb_build_object('n', n) from generate_series(1, 120) n",
      [audienceOrgId],
    );
    expect((await read(bankA())).data).toHaveLength(100);
    expect((await read(bankA(), "?limit=500")).data).toHaveLength(120);
    expect((await read(bankA(), "?limit=1")).data).toHaveLength(1);
    for (const query of [
      "?limit=0",
      "?limit=501",
      "?limit=-1",
      "?limit=1.5",
      "?limit=abc",
      "?after=",
      "?after=!!",
      "?after=abc",
      `?after=${Buffer.from("-1").toString("base64url")}`,
      `?after=${"x".repeat(40)}`,
      "?before=x",
      `?organisationId=${fixture.org["bank-b"] ?? ""}`,
    ]) {
      const response = await call(app, { method: "GET", url: `/v1/events${query}`, headers: bankA() });
      expectProblem(response, 400, "validation-error");
    }
  });

  it("shows an organisation its own events only, to its key and to its people alike", async () => {
    await append("bank-a", { type: "transaction.submitted", data: { for: "a" } });
    await append("bank-b", { type: "transaction.submitted", data: { for: "b" } });
    await append("demo-ocean-line", { type: "title.issued", titleId: TITLE_A, data: { for: "carrier" } });
    await append("demo-tea-exports", { type: "title.issued", titleId: TITLE_A, data: { for: "exporter" } });

    expect((await read(bankA())).data.map((event) => event.data.for)).toEqual(["a"]);
    expect((await read(bankB())).data.map((event) => event.data.for)).toEqual(["b"]);
    const carrierKey = bearer(seeded.keys["demo-ocean-line/carrier-simulator"]);
    expect((await read(carrierKey)).data.map((event) => event.data.for)).toEqual(["carrier"]);
    // A signed-in person reads their organisation's feed with the session cookie alone: it is a GET.
    const exporter = await signIn(app, EMAIL.exporter);
    expect((await read({ cookie: exporter.cookie })).data.map((event) => event.data.for)).toEqual([
      "exporter",
    ]);
    const importer = await signIn(app, EMAIL.importer);
    expect((await read({ cookie: importer.cookie })).data).toEqual([]);

    // Another organisation's cursor gives nothing of that organisation: a cursor is a position, not a right.
    const cursorOfB = (await read(bankB())).nextCursor ?? "";
    expect((await read(bankA(), `?after=${encodeCursor(0n)}`)).data.map((event) => event.data.for)).toEqual([
      "a",
    ]);
    expect((await read(bankA(), `?after=${cursorOfB}`)).data).toEqual([]);
  });

  it("bank_b_cannot_see_bank_a_request", async () => {
    // The exporter asked Bank A, and Bank A financed the title: its request and the title's events go to Bank A.
    const data = handOver(fixture.requestToA, fixture.checkId);
    await append("bank-a", {
      type: "financing_request.received",
      titleId: TITLE_A,
      subjectId: fixture.requestToA,
      data,
    });
    await append("bank-a", {
      type: "title.pledged",
      titleId: TITLE_A,
      subjectId: "42".repeat(32),
      data: { txHash: "42".repeat(32), status: "pledged" },
    });
    // Bank B has events of its own, about another title.
    await append("bank-b", { type: "title.pledged", titleId: TITLE_B, data: { txHash: "43".repeat(32) } });

    const forA = await read(bankA());
    expect(forA.data.map((event) => event.type)).toEqual(["financing_request.received", "title.pledged"]);
    // Bank A's node gets exactly what it reads: the shared request and the signed report.
    expect(forA.data[0]?.data).toEqual(data);

    // Every page Bank B can ask for, from the beginning and from Bank A's cursors.
    const pages = [
      await read(bankB()),
      await read(bankB(), "?limit=500"),
      await read(bankB(), `?after=${encodeCursor(0n)}`),
      await read(bankB(), `?after=${forA.data[0]?.cursor ?? ""}`),
    ];
    for (const page of pages) {
      const text = JSON.stringify(page);
      expect(page.data.every((event) => event.titleId !== TITLE_A)).toBe(true);
      expect(text).not.toContain("financing_request");
      expect(text).not.toContain(fixture.requestToA);
      expect(text).not.toContain(TITLE_A);
      expect(text).not.toContain(BL_SALT_A);
      expect(text).not.toContain(BL_NUMBER_A);
    }
    expect(pages[0]?.data.map((event) => event.titleId)).toEqual([TITLE_B]);
  });

  it("reads the newest first, and can keep to one title", async () => {
    await append("bank-a", { type: "title.issued", titleId: TITLE_A, data: { n: 1 } });
    await append("bank-a", { type: "title.pledged", titleId: TITLE_B, data: { n: 2 } });
    await append("bank-a", { type: "title.listed", titleId: TITLE_A, data: { n: 3 } });

    const newest = await read(bankA(), "?order=desc&limit=2");
    expect(newest.data.map((event) => event.data.n)).toEqual([3, 2]);
    expect(newest.nextCursor).toBe(newest.data[1]?.cursor);

    const older = await read(bankA(), `?order=desc&limit=2&before=${newest.nextCursor ?? ""}`);
    expect(older.data.map((event) => event.data.n)).toEqual([1]);

    const aboutA = await read(bankA(), `?order=desc&titleId=${TITLE_A}`);
    expect(aboutA.data.map((event) => event.data.n)).toEqual([3, 1]);
    // A forward read is unchanged by the new query names when they are left out.
    expect((await read(bankA())).data.map((event) => event.data.n)).toEqual([1, 2, 3]);

    for (const query of ["?order=desc&after=abc", "?order=nope", `?before=${newest.nextCursor ?? ""}`]) {
      expectProblem(
        await call(app, { method: "GET", url: `/v1/events${query}`, headers: bankA() }),
        400,
        "validation-error",
      );
    }
  });
});
