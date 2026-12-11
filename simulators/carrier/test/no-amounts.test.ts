import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { BILLS_FILE, CARRIER_FOLDER, loadBills } from "../src/bills.js";
import { run } from "../src/cli.js";
import type { Fetch } from "../src/platform.js";

/*
 * Neither simulator sends an amount, a client name or loan terms to the platform (issue #44).
 *
 * Shown twice. First on what is really sent: every request the carrier simulator makes for every
 * bill is kept by a fake `fetch` and searched. Then on the source: the carrier simulator has no
 * word for such a thing, and the core-banking stub, which does hold amounts, has no way to call
 * the platform at all.
 */
const API_KEY = `cs_test_${"testonly".repeat(5)}abc`; // A fixed test value: a key to nothing.
const HOLDER = "7d3f5c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const ENV = {
  SIM_API_URL: "http://localhost:4000",
  SIM_CARRIER_API_KEY: API_KEY,
  CARDANO_EXPLORER_URL: "https://preprod.cardanoscan.io",
  SIM_HOLDER_ORGANISATION_ID: HOLDER,
};

/** Names that would mean an amount, a loan's terms or a bank's client. */
const FORBIDDEN_NAME =
  /amount|price|principal|loan|tenor|interest|rate\b|terms|client|lender|outstanding|currency/i;

/** Every key of a JSON value, however deep. */
function keysOf(value: unknown, found: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) keysOf(item, found);
  else if (typeof value === "object" && value !== null)
    for (const [key, item] of Object.entries(value)) {
      found.push(key);
      keysOf(item, found);
    }
  return found;
}

describe("no amount, client or loan terms reach the platform", () => {
  it("in any request the carrier simulator sends, for any bill", async () => {
    const sent: {
      method: string;
      url: string;
      headers: Record<string, string>;
      fields: Record<string, unknown>;
    }[] = [];
    const fetcher: Fetch = (url, init) => {
      const fields: Record<string, unknown> = {};
      if (init.body instanceof FormData)
        for (const [name, value] of init.body.entries())
          fields[name] = typeof value === "string" ? (JSON.parse(value) as unknown) : `file:${value.type}`;
      sent.push({
        method: init.method ?? "GET",
        url,
        headers: init.headers as Record<string, string>,
        fields,
      });
      const body =
        init.method === "POST"
          ? {
              titleId: "5e".repeat(32),
              transactionId: "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a",
              txHash: "7a".repeat(32),
            }
          : { id: "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a", status: "confirmed", txHash: "7a".repeat(32) };
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: init.method === "POST" ? 202 : 200 }),
      );
    };
    const code = await run(["--all"], ENV, { print: () => undefined, fetch: fetcher });
    expect(code).toBe(0);

    const bills = loadBills({ holderOrganisationId: HOLDER });
    expect(sent.filter((request) => request.method === "POST")).toHaveLength(bills.length);
    for (const request of sent) {
      // Two addresses of the public API, and no other.
      expect(request.url).toMatch(/^http:\/\/localhost:4000\/v1\/(titles|transactions\/[0-9a-f-]{36})$/);
      expect(Object.keys(request.headers).sort()).toEqual(
        request.method === "POST"
          ? ["accept", "authorization", "idempotency-key"]
          : ["accept", "authorization"],
      );
      // The body has the two parts the platform names, and the bill's own fields in the first.
      if (request.method === "POST") {
        expect(Object.keys(request.fields).sort()).toEqual(["data", "document"]);
        expect(request.fields.document).toBe("file:application/pdf");
      } else expect(request.fields).toEqual({});
      const names = [...keysOf(request.fields), ...Object.keys(request.headers)];
      expect(names.filter((name) => FORBIDDEN_NAME.test(name))).toEqual([]);
      expect(`${request.url} ${JSON.stringify(request.fields)}`).not.toMatch(/USD|EUR|LKR|\d{2},\d{3}/);
    }
  });

  it("in bills.json: a bill has no field for one", () => {
    const raw = JSON.parse(readFileSync(BILLS_FILE, "utf8")) as unknown;
    expect(keysOf(raw).filter((name) => FORBIDDEN_NAME.test(name))).toEqual([]);
  });

  it("in the carrier simulator's source: it has no word for one", () => {
    const folder = join(CARRIER_FOLDER, "src");
    for (const file of readdirSync(folder)) {
      const source = readFileSync(join(folder, file), "utf8")
        // Comments say what is never sent; the code is what is searched.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect(source, file).not.toMatch(
        /amountMinor|loanId|clientRef|\bamount\b|\bprice\b|\btenor\b|core-banking/i,
      );
    }
  });

  it("the core-banking stub, which holds amounts, cannot call the platform: it has no client and no address of it", () => {
    const folder = join(CARRIER_FOLDER, "../bank-core/src");
    for (const file of readdirSync(folder)) {
      const source = readFileSync(join(folder, file), "utf8");
      expect(source, file).not.toMatch(
        /\bfetch\(|node:https?|undici|axios|SIM_API_URL|SIM_CARRIER_API_KEY|\/v1\/|cs_test_/,
      );
    }
    const dependencies = JSON.parse(
      readFileSync(join(CARRIER_FOLDER, "../bank-core/package.json"), "utf8"),
    ) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(dependencies.dependencies).sort()).toEqual(["@clearshade/shared", "fastify", "zod"]);
  });
});
