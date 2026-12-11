import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CoreBooking, CoreLedger } from "@clearshade/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { buildBankCore, tokenMatches } from "../src/app.js";
import { BankCoreConfigError, fileStore, loadBankCoreConfig, tokenVariable } from "../src/config.js";
import { main } from "../src/index.js";

/*
 * The core-banking stub, through `fastify.inject`: nothing listens and nothing is sent anywhere.
 * The token is a fixed test value, made here and good for nothing. The loans, the client reference
 * and the amounts are made up.
 */
const TOKEN = "test-token-for-the-core-stub-0123456789";
const AUTH = { authorization: `Bearer ${TOKEN}` };
const LOAN = "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const OTHER_LOAN = "1e5a7d2f-9b3c-4f70-8d1e-3c5b7d9f1a2b";
const CLIENT_REF = "CLIENT-DEMO-TEA-0042";
const NOW = new Date("2026-12-11T10:00:00.000Z");

const disbursement = (over: Record<string, unknown> = {}) => ({
  loanId: LOAN,
  amountMinor: 3_500_000,
  currency: "USD",
  clientRef: CLIENT_REF,
  valueDate: "2026-12-11",
  ...over,
});
const repayment = (over: Record<string, unknown> = {}) => ({
  loanId: LOAN,
  amountMinor: 3_500_000,
  currency: "USD",
  source: "tusd-d",
  ...over,
});

describe("the core-banking stub", () => {
  let app: FastifyInstance;
  let lines: string[];
  afterEach(async () => {
    await app?.close();
  });
  const start = (bank = "bank-a") => {
    lines = [];
    app = buildBankCore({ bank, token: TOKEN, log: (line) => lines.push(line), now: () => NOW });
    return app;
  };
  const post = (url: string, payload: unknown, headers: Record<string, string> = AUTH) =>
    app.inject({ method: "POST", url, headers, payload: payload as object });
  const ledger = async () =>
    CoreLedger.parse((await app.inject({ method: "GET", url: "/core/ledger", headers: AUTH })).json());

  it("books a disbursement from the bank's node and lists it in the ledger", async () => {
    start();
    const response = await post("/core/disbursements", disbursement());
    expect(response.statusCode).toBe(201);
    expect(CoreBooking.parse(response.json())).toEqual({ coreRef: "DISB-BANKA-000001", status: "booked" });
    expect(response.headers["cache-control"]).toBe("no-store");

    expect(await ledger()).toEqual({
      bank: "bank-a",
      entries: [
        {
          type: "disbursement",
          coreRef: "DISB-BANKA-000001",
          loanId: LOAN,
          amountMinor: 3_500_000,
          currency: "USD",
          clientRef: CLIENT_REF,
          valueDate: "2026-12-11",
          bookedAt: NOW.toISOString(),
        },
      ],
    });
  });

  it("books a repayment, from tUSD-D or from a bank transfer, beside the disbursement", async () => {
    start();
    await post("/core/disbursements", disbursement());
    const repaid = await post("/core/repayments", repayment());
    expect(repaid.statusCode).toBe(201);
    expect(repaid.json()).toEqual({ coreRef: "REPAY-BANKA-000001", status: "booked" });
    const other = await post("/core/repayments", repayment({ loanId: OTHER_LOAN, source: "mode-a" }));
    expect(other.json()).toEqual({ coreRef: "REPAY-BANKA-000002", status: "booked" });
    expect((await ledger()).entries.map((entry) => [entry.type, entry.loanId, entry.source])).toEqual([
      ["disbursement", LOAN, undefined],
      ["repayment", LOAN, "tusd-d"],
      ["repayment", OTHER_LOAN, "mode-a"],
    ]);
  });

  it("answers 401 without the token, with a wrong one or in another scheme, and books nothing", async () => {
    start();
    for (const headers of [
      {},
      { authorization: "" },
      { authorization: TOKEN },
      { authorization: `Basic ${TOKEN}` },
      { authorization: `bearer ${TOKEN}` },
      { authorization: `Bearer ${TOKEN} ` },
      { authorization: `Bearer ${TOKEN}x` },
      { authorization: `Bearer ${TOKEN.slice(0, -1)}` },
      // The right length, the last character wrong.
      { authorization: `Bearer ${TOKEN.slice(0, -1)}X` },
      { authorization: "Bearer " },
      { "x-api-key": TOKEN },
    ] as Record<string, string>[]) {
      for (const [method, url, payload] of [
        ["POST", "/core/disbursements", disbursement()],
        ["POST", "/core/repayments", repayment()],
        ["GET", "/core/ledger", undefined],
      ] as const) {
        const response = await app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
        expect(response.statusCode, `${method} ${url} ${JSON.stringify(headers)}`).toBe(401);
        expect(response.json()).toEqual({ error: "unauthorized" });
        expect(response.headers["www-authenticate"]).toBe("Bearer");
        expect(response.body).not.toContain(TOKEN);
      }
    }
    expect((await ledger()).entries).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("compares the token in constant time, and an empty token never matches", () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
    expect(tokenMatches("Bearer ", "")).toBe(false);
    // The comparison is the standard library's, over digests of equal length.
    const source = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(source).toContain("timingSafeEqual(given, wanted)");
    expect(source).not.toMatch(/authorization\s*===|=== `Bearer/);
  });

  it("books a loan once: the same notice again gets the first booking, a different one is refused", async () => {
    start();
    const first = await post("/core/disbursements", disbursement());
    const again = await post("/core/disbursements", disbursement());
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    // Sent again the next day (a retry after midnight): still the same disbursement.
    const nextDay = await post("/core/disbursements", disbursement({ valueDate: "2026-12-12" }));
    expect(nextDay.statusCode).toBe(200);
    expect(nextDay.json()).toEqual(first.json());
    expect((await ledger()).entries[0]?.valueDate).toBe("2026-12-11");
    // The same loan with another amount, currency or client is not the same notice.
    for (const changed of [
      disbursement({ amountMinor: 3_500_001 }),
      disbursement({ currency: "EUR" }),
      disbursement({ clientRef: "CLIENT-OTHER-0001" }),
    ]) {
      const response = await post("/core/disbursements", changed);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toEqual({ error: "already-booked-differently" });
    }
    // A repayment of the same loan is another kind of notice, booked once too.
    expect((await post("/core/repayments", repayment())).statusCode).toBe(201);
    expect((await post("/core/repayments", repayment())).statusCode).toBe(200);
    expect((await post("/core/repayments", repayment({ source: "mode-a" }))).statusCode).toBe(409);
    expect((await ledger()).entries.map((entry) => entry.coreRef)).toEqual([
      "DISB-BANKA-000001",
      "REPAY-BANKA-000001",
    ]);
    // Another loan is another booking.
    const other = await post("/core/disbursements", disbursement({ loanId: OTHER_LOAN }));
    expect(other.json()).toEqual({ coreRef: "DISB-BANKA-000002", status: "booked" });
  });

  it("answers 400 to a body that is not a notice, says which field, and repeats no value", async () => {
    start();
    for (const [name, url, body] of [
      ["no body", "/core/disbursements", undefined],
      ["an empty object", "/core/disbursements", {}],
      ["no client", "/core/disbursements", disbursement({ clientRef: undefined })],
      ["an amount as text", "/core/disbursements", disbursement({ amountMinor: "3500000" })],
      ["a fraction of a cent", "/core/disbursements", disbursement({ amountMinor: 35000.5 })],
      ["nothing", "/core/disbursements", disbursement({ amountMinor: 0 })],
      ["less than nothing", "/core/disbursements", disbursement({ amountMinor: -1 })],
      ["a currency that is not a code", "/core/disbursements", disbursement({ currency: "dollars" })],
      ["a loan ID that is not one", "/core/disbursements", disbursement({ loanId: "loan-1" })],
      ["a date that is not one", "/core/disbursements", disbursement({ valueDate: "11/12/2026" })],
      ["a field too many", "/core/disbursements", disbursement({ blNumber: "CS-DOL-000123" })],
      ["a repayment from nowhere", "/core/repayments", repayment({ source: "cash" })],
      ["a repayment with a client", "/core/repayments", repayment({ clientRef: CLIENT_REF })],
      ["a list", "/core/repayments", [repayment()]],
    ] as const) {
      const response = await post(url, body);
      expect(response.statusCode, name).toBe(400);
      expect(response.json<{ error: string }>().error, name).toBe("invalid-request");
      expect(response.body, name).not.toContain(CLIENT_REF);
      expect(response.body, name).not.toContain("CS-DOL");
    }
    const notJson = await app.inject({
      method: "POST",
      url: "/core/disbursements",
      headers: { ...AUTH, "content-type": "application/json" },
      payload: `{"clientRef":"${CLIENT_REF}",`,
    });
    expect(notJson.statusCode).toBe(400);
    expect(notJson.body).not.toContain(CLIENT_REF);
    expect((await app.inject({ method: "GET", url: "/core/other", headers: AUTH })).statusCode).toBe(404);
    expect((await ledger()).entries).toEqual([]);
  });

  it("logs one line per booking: the kind, the core reference and the loan, never the client or the amount", async () => {
    start("bank-b");
    await post("/core/disbursements", disbursement());
    await post("/core/disbursements", disbursement());
    await post("/core/repayments", repayment());
    await post("/core/disbursements", disbursement({ amountMinor: 1 }));
    await post("/core/disbursements", {});
    expect(lines).toEqual([
      `bank-b: booked disbursement DISB-BANKB-000001 for loan ${LOAN}`,
      `bank-b: booked repayment REPAY-BANKB-000001 for loan ${LOAN}`,
    ]);
    const text = lines.join("\n");
    for (const hidden of [CLIENT_REF, "3500000", "35000", TOKEN]) expect(text).not.toContain(hidden);
  });

  it("each bank has its own ledger", async () => {
    const a = buildBankCore({ bank: "bank-a", token: TOKEN });
    const b = buildBankCore({ bank: "bank-b", token: `${TOKEN}-b` });
    try {
      await a.inject({ method: "POST", url: "/core/disbursements", headers: AUTH, payload: disbursement() });
      // Bank A's token is not Bank B's.
      expect((await b.inject({ method: "GET", url: "/core/ledger", headers: AUTH })).statusCode).toBe(401);
      const own = await b.inject({
        method: "GET",
        url: "/core/ledger",
        headers: { authorization: `Bearer ${TOKEN}-b` },
      });
      expect(own.json()).toEqual({ bank: "bank-b", entries: [] });
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("never calls anything: the stub has no client, and no word of the platform's API", () => {
    for (const file of ["app.ts", "config.ts", "index.ts"]) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      expect(source, file).not.toMatch(/\bfetch\(|https?\.request|node:https?|undici|SIM_API_URL|\/v1\//);
    }
  });
});

describe("the stub's settings", () => {
  const env = { BANK_CORE_TOKEN_BANK_A: TOKEN };

  it("reads the bank, the port and that bank's token", () => {
    expect(loadBankCoreConfig(["--bank", "bank-a", "--port", "4201"], env)).toEqual({
      bank: "bank-a",
      port: 4201,
      host: "127.0.0.1",
      token: TOKEN,
      persist: false,
    });
    // The port has a default for each bank; one token serves a stub that runs alone.
    expect(loadBankCoreConfig(["--bank=bank-c", "--persist"], { BANK_CORE_TOKEN: TOKEN })).toMatchObject({
      bank: "bank-c",
      port: 4203,
      persist: true,
    });
    expect(tokenVariable("bank-b")).toBe("BANK_CORE_TOKEN_BANK_B");
  });

  it("stops with one line that names the setting and never holds the token", async () => {
    for (const [argv, vars, wanted] of [
      [[], env, "--bank must be one of"],
      [["--bank", "bank-z"], env, "--bank must be one of"],
      [["--bank", "bank-a", "--port", "80"], env, "--port must be"],
      [["--bank", "bank-b"], env, "BANK_CORE_TOKEN_BANK_B (or BANK_CORE_TOKEN) is not set"],
      [["--bank", "bank-a"], { BANK_CORE_TOKEN_BANK_A: "short" }, "must be 24 or more"],
      [["--bank", "bank-a"], { BANK_CORE_TOKEN_BANK_A: "x".repeat(32) }, "is a placeholder"],
      [["--bank", "bank-a"], { BANK_CORE_TOKEN_BANK_A: "<paste-a-random-value-here>" }, "must be 24 or more"],
    ] as const) {
      expect(() => loadBankCoreConfig(argv, vars), wanted).toThrow(BankCoreConfigError);
      const printed: string[] = [];
      expect(await main(argv, vars, (line) => printed.push(line))).toBe(1);
      expect(printed).toHaveLength(1);
      expect(printed[0]).toContain(wanted);
      expect(printed[0]).not.toContain("\n");
      for (const value of Object.values(vars)) expect(printed[0]).not.toContain(value);
    }
  });

  it("keeps the ledger in a file when asked, and reads it back at the next start", async () => {
    const folder = mkdtempSync(join(tmpdir(), "cs-bank-core-"));
    try {
      const store = fileStore(join(folder, "data", "bank-a.json"));
      expect(store.load()).toEqual([]);
      const first = buildBankCore({ bank: "bank-a", token: TOKEN, store, now: () => NOW });
      await first.inject({
        method: "POST",
        url: "/core/disbursements",
        headers: AUTH,
        payload: disbursement(),
      });
      await first.close();

      const second = buildBankCore({ bank: "bank-a", token: TOKEN, store, now: () => NOW });
      const again = await second.inject({
        method: "POST",
        url: "/core/disbursements",
        headers: AUTH,
        payload: disbursement(),
      });
      // The loan was booked before the restart: it is not booked again.
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual({ coreRef: "DISB-BANKA-000001", status: "booked" });
      await second.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
