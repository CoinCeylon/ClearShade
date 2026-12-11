import { BlLookupResponse, hex, normaliseBlNumber, sha256, utf8 } from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { App } from "../../src/app.js";
import { auditRows, bearer, call, EMAIL, signIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  BL_NUMBER,
  BL_SALT,
  checkApp,
  checkWorld,
  exporter,
  OTHER_BL_NUMBER,
  OTHER_TITLE_ID,
  TITLE_ID,
  type CheckApp,
  type World,
} from "../checks/harness.js";

/*
 * GET /v1/bl-lookup (#43, item 4): member banks ask whether a title exists for a carrier's bill.
 * The carrier ("DEMO"), the bills and the keys are made up. Each test has an API of its own, so
 * that one test's calls do not count against another's limit.
 */
const found = await findTestDatabase();

describe.skipIf(!found.ok)("GET /v1/bl-lookup", () => {
  let world: World;
  let api: CheckApp;
  let app: App;

  beforeAll(async () => {
    if (!found.ok) return;
    world = await checkWorld(found.url);
  }, 60_000);
  afterEach(async () => {
    await app?.close();
  });
  afterAll(async () => {
    await world?.cleanUp();
  }, 60_000);

  const start = async () => {
    api = await checkApp(world);
    app = api.app;
  };
  const asBank = (name: string) => bearer(world.keys[`${name}/bank-node`]);
  const lookup = (
    carrierCode: string,
    blNumber: string,
    headers: Record<string, string> = asBank("bank-b"),
  ) =>
    call(app, {
      method: "GET",
      url: `/v1/bl-lookup?${new URLSearchParams({ carrierCode, blNumber }).toString()}`,
      headers,
    });

  it('finds the title issued as "CS-DOL-000123" for "cs-dol 000123", and for the other ways the same number is written', async () => {
    await start();
    for (const [carrierCode, blNumber] of [
      ["DEMO", "CS-DOL-000123"],
      ["demo", "cs-dol 000123"],
      ["Demo", "CSDOL000123"],
      ["DEMO", " CS-DOL/000123 "],
      ["DEMO", "cs.dol.000123"],
      // An en dash, as a word processor writes a hyphen.
      ["DEMO", "CS\u2013DOL\u2013000123"],
    ] as const) {
      const response = await lookup(carrierCode, blNumber);
      expect(response.statusCode, `${carrierCode} ${blNumber}: ${response.body}`).toBe(200);
      // The title's ID, and nothing else of it: not its holder, not its status.
      expect(response.json()).toEqual({ matches: [{ titleId: TITLE_ID }] });
      expect(BlLookupResponse.safeParse(response.json()).success).toBe(true);
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    // Each bill finds its own title.
    expect((await lookup("DEMO", OTHER_BL_NUMBER)).json()).toEqual({
      matches: [{ titleId: OTHER_TITLE_ID }],
    });
    // Whatever the title's status: a bank must hear of a title that is pledged or surrendered too.
    await world.database.admin.query("update titles set status = 'pledged' where title_id = $1", [TITLE_ID]);
    try {
      expect((await lookup("DEMO", BL_NUMBER)).json()).toEqual({ matches: [{ titleId: TITLE_ID }] });
    } finally {
      await world.database.admin.query("update titles set status = 'active' where title_id = $1", [TITLE_ID]);
    }
    const text = JSON.stringify((await lookup("DEMO", BL_NUMBER)).json());
    for (const hidden of [world.holderKeyHash, BL_SALT, "active", "pledged", "DEMO"])
      expect(text, hidden).not.toContain(hidden);
  });

  it("matches the whole number only: no prefix, no part, no pattern", async () => {
    await start();
    for (const blNumber of ["CS-DOL", "CS-DOL-00012", "CS-DOL-0001234", "DOL-000123", "123"])
      expectProblem(await lookup("DEMO", blNumber), 404, "bl-not-found");
    // A pattern is not a bill number at all.
    for (const blNumber of ["CS-DOL-%", "CS-DOL-___123", "CS-DOL-*", "%"])
      expectProblem(await lookup("DEMO", blNumber), 400, "validation-error");
  });

  it("answers one 404 for an unknown carrier and an unknown bill", async () => {
    await start();
    const answers = [
      await lookup("DEMO", "CS-DOL-555555"),
      await lookup("NOPE", BL_NUMBER),
      await lookup("NOPE", "CS-DOL-555555"),
    ].map((response) => {
      const { title, detail, status, type } = expectProblem(response, 404, "bl-not-found");
      expect(response.body).not.toContain("CS-DOL");
      return JSON.stringify({ title, detail, status, type });
    });
    expect(new Set(answers).size).toBe(1);
  });

  it("refuses what cannot be a carrier code or a bill number, without repeating it", async () => {
    await start();
    for (const [carrierCode, blNumber] of [
      ["D", BL_NUMBER],
      ["DEMO LINE", BL_NUMBER],
      ["DEMO", "---"],
      ["DEMO", "CS-DOL-000123'; drop table titles; --"],
      ["DEMO", "x".repeat(65)],
    ] as const) {
      const response = await lookup(carrierCode, blNumber);
      expectProblem(response, 400, "validation-error");
      expect(response.body).not.toContain("drop table");
    }
    const missing = await call(app, {
      method: "GET",
      url: "/v1/bl-lookup?carrierCode=DEMO",
      headers: asBank("bank-b"),
    });
    expectProblem(missing, 400, "validation-error");
    const extra = await call(app, {
      method: "GET",
      url: "/v1/bl-lookup?carrierCode=DEMO&blNumber=CS-DOL-000123&prefix=true",
      headers: asBank("bank-b"),
    });
    expectProblem(extra, 400, "validation-error");
  });

  it("is for a bank's node with the scope: a person, a carrier's system and a key without the scope get 403", async () => {
    await start();
    expectProblem(await lookup("DEMO", BL_NUMBER, {}), 401, "unauthenticated");
    for (const who of [await exporter(app), await signIn(app, EMAIL.carrier), await signIn(app, EMAIL.admin)])
      expectProblem(await lookup("DEMO", BL_NUMBER, { cookie: who.cookie }), 403, "forbidden");
    expectProblem(
      await lookup("DEMO", BL_NUMBER, bearer(world.keys["demo-ocean-line/carrier-simulator"])),
      403,
      "forbidden",
    );
    await world.database.admin.query(
      "update api_keys set scopes = array_remove(scopes, 'bl:lookup') where organisation_id = $1",
      [world.org["bank-c"]],
    );
    try {
      expectProblem(await lookup("DEMO", BL_NUMBER, asBank("bank-c")), 403, "forbidden");
    } finally {
      await world.database.admin.query(
        "update api_keys set scopes = array_append(scopes, 'bl:lookup') where organisation_id = $1",
        [world.org["bank-c"]],
      );
    }
    expect((await lookup("DEMO", BL_NUMBER, asBank("bank-c"))).statusCode).toBe(200);
  });

  it("takes 30 calls a minute from one key; the 31st gets 429, and another bank's key is not held up", async () => {
    await start();
    for (let n = 1; n <= 30; n += 1) {
      // Found, not found and badly formed calls all count.
      const response =
        n % 3 === 0
          ? await lookup("DEMO", "CS-DOL-555555")
          : n % 3 === 1
            ? await lookup("DEMO", BL_NUMBER)
            : await lookup("DEMO", "---");
      expect([200, 400, 404], `call ${n}`).toContain(response.statusCode);
    }
    const limited = await lookup("DEMO", BL_NUMBER);
    expectProblem(limited, 429, "rate-limited");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.body).not.toContain(TITLE_ID);
    // Bank A has its own count.
    expect((await lookup("DEMO", BL_NUMBER, asBank("bank-a"))).statusCode).toBe(200);
  });

  it("records each lookup: who asked, the carrier, a hash of the bill and how many matched; the number is in no log and no audit row", async () => {
    await start();
    const before = (await auditRows(world)).filter((row) => row.action === "bl.lookup").length;
    await lookup("demo", "cs-dol 000123", asBank("bank-a"));
    await lookup("DEMO", "CS-DOL-555555", asBank("bank-a"));
    const recorded = (await auditRows(world)).filter((row) => row.action === "bl.lookup").slice(before);
    expect(recorded).toMatchObject([
      {
        outcome: "success",
        actor_type: "api_key",
        organisation_id: world.org["bank-a"],
        details: {
          carrierCode: "DEMO",
          billHash: hex(sha256(utf8(normaliseBlNumber(BL_NUMBER)))),
          matches: 1,
        },
      },
      {
        organisation_id: world.org["bank-a"],
        details: {
          carrierCode: "DEMO",
          billHash: hex(sha256(utf8(normaliseBlNumber("CS-DOL-555555")))),
          matches: 0,
        },
      },
    ]);
    expect(Object.keys(recorded[0]?.details ?? {}).sort()).toEqual(["billHash", "carrierCode", "matches"]);
    for (const text of [api.logs.text, JSON.stringify(recorded)])
      for (const bill of ["cs-dol", "CS-DOL", "000123", "555555", normaliseBlNumber(BL_NUMBER)])
        expect(text, bill).not.toContain(bill);
    // The request log has the route and no query string.
    const line = api.logs.records().find((record) => record.route === "/v1/bl-lookup");
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toContain("blNumber");
  });
});
