import { CoreDisbursementRequest } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import {
  CoreBankingError,
  httpCoreBanking,
  logOnlyCoreBanking,
  type CoreBankingFetch,
} from "../src/core-banking.js";

/*
 * The node's notice to the bank's own core banking system (#44; saga step 11). `fetch` is a few
 * lines below: nothing is sent anywhere. The stub that reads these notices (simulators/bank-core)
 * parses them with the same schema of @clearshade/shared, which is what this test checks them
 * against. The token is a fixed test value; the loan, the client and the amount are made up.
 */
const TOKEN = "test-only-core-banking-token-0123456789";
const LOAN = "0d4f6c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a";
const NOW = Date.UTC(2026, 11, 11, 18, 30);
const disbursement = {
  loanId: LOAN,
  idempotencyKey: LOAN,
  amount: "35000.00",
  currency: "USD",
  clientRef: "CLIENT-DEMO-TEA-0042",
};

type Seen = { url: string; method: string; headers: Record<string, string>; body: unknown };

function fakeCore(answer: () => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetcher: CoreBankingFetch = (url, init) => {
    seen.push({
      url,
      method: init.method ?? "GET",
      headers: init.headers as Record<string, string>,
      body: typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : undefined,
    });
    return Promise.resolve(answer());
  };
  return { fetcher, seen };
}
const booked = (coreRef = "DISB-BANKA-000001", status = 201) =>
  new Response(JSON.stringify({ coreRef, status: "booked" }), {
    status,
    headers: { "content-type": "application/json" },
  });
const client = (core: ReturnType<typeof fakeCore>, baseUrl = "http://127.0.0.1:4201/") =>
  httpCoreBanking({ baseUrl, token: TOKEN, fetch: core.fetcher, clock: () => NOW });

describe("the node's core banking client", () => {
  it("sends the disbursement as the shared schema has it: minor units, today's value date, the bearer token", async () => {
    const core = fakeCore(() => booked());
    expect(await client(core).disburse(disbursement)).toEqual({ reference: "DISB-BANKA-000001" });
    expect(core.seen).toHaveLength(1);
    const [request] = core.seen;
    expect(request).toMatchObject({
      url: "http://127.0.0.1:4201/core/disbursements",
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    });
    // What the stub parses, with nothing added: the idempotency key is the loan's own ID.
    expect(CoreDisbursementRequest.parse(request?.body)).toEqual({
      loanId: LOAN,
      amountMinor: 3_500_000,
      currency: "USD",
      clientRef: "CLIENT-DEMO-TEA-0042",
      valueDate: "2026-12-11",
    });
  });

  it("takes the first booking back when the core system has booked the loan before", async () => {
    const core = fakeCore(() => booked("DISB-BANKA-000001", 200));
    expect(await client(core).disburse(disbursement)).toEqual({ reference: "DISB-BANKA-000001" });
  });

  it.each([
    [
      "no token accepted",
      () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
      "HTTP 401",
    ],
    ["booked differently before", () => new Response("{}", { status: 409 }), "HTTP 409"],
    ["a fault of the core system", () => new Response("down", { status: 503 }), "HTTP 503"],
    [
      "an answer that is not a booking",
      () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      "its answer is not a booking",
    ],
    [
      "an answer that is not JSON",
      () => new Response("booked", { status: 200 }),
      "its answer is not a booking",
    ],
    ["a repayment's reference", () => booked("LOAN-1"), "its answer is not a booking"],
  ] as const)(
    "throws when there is %s, so the loan is not marked paid out",
    async (_name, answer, reason) => {
      const error = await client(fakeCore(answer))
        .disburse(disbursement)
        .catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(CoreBankingError);
      expect((error as CoreBankingError).reason).toBe(reason);
      // Nothing of the request is in the error: not the amount, the client or the token.
      for (const hidden of [TOKEN, "35000", "3500000", "CLIENT-DEMO-TEA-0042", "127.0.0.1"])
        expect((error as Error).message).not.toContain(hidden);
    },
  );

  it("names only the class of a network failure, whose message could hold the address or the token", async () => {
    const failing: CoreBankingFetch = (url) =>
      Promise.reject(new TypeError(`fetch failed for ${url} with ${TOKEN}`));
    const error = await httpCoreBanking({ baseUrl: "http://127.0.0.1:4201", token: TOKEN, fetch: failing })
      .disburse(disbursement)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CoreBankingError);
    expect((error as Error).message).toBe("the core banking system did not book the notice: TypeError");
  });

  it("refuses an amount it cannot state exactly in minor units, before anything is sent", async () => {
    const core = fakeCore(() => booked());
    for (const amount of ["35000", "35000.005", "0.00", "-1.00", "1e4", ""])
      await expect(client(core).disburse({ ...disbursement, amount }), amount).rejects.toThrow();
    await expect(client(core).disburse({ ...disbursement, currency: "dollars" })).rejects.toThrow();
    await expect(client(core).disburse({ ...disbursement, loanId: "loan-1" })).rejects.toThrow();
    expect(core.seen).toEqual([]);
  });

  it("without a core system, logs the loan's ID and nothing of the money", async () => {
    const lines: { fields: Record<string, unknown>; message: string }[] = [];
    const logOnly = logOnlyCoreBanking({ info: (fields, message) => lines.push({ fields, message }) });
    expect(await logOnly.disburse(disbursement)).toEqual({ reference: `log-only:${LOAN}` });
    expect(lines).toEqual([
      { fields: { loanId: LOAN }, message: "disbursement requested (no core banking system is connected)" },
    ]);
  });
});
