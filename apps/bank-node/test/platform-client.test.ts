import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { FINANCING_DECLINE_REASONS, FinancingRequestDecline, PROBLEM_TYPES } from "@clearshade/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import {
  createPlatformClient,
  NEVER_SENT,
  PlatformProblem,
  PlatformUnavailable,
  platformHeaders,
  REQUEST_BODIES,
  retryDelay,
  SeveralTitlesForBill,
  type Fetch,
  type PlatformClient,
} from "../src/platform/client.js";
import { TEST_SECRETS } from "./helpers.js";

/** TEST VALUE: the API key the fake platform expects. */
const API_KEY = TEST_SECRETS.platformApiKey;

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string };
type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/** A fake platform: records every request, and answers from a queue (then with `fallback`). */
const seen: Seen[] = [];
let queue: Reply[] = [];
let fallback: Reply = { status: 200, body: {} };
let server: Server;
let baseUrl: string;

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({
        method: request.method ?? "",
        url: request.url ?? "",
        headers: request.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      const reply = queue.shift() ?? fallback;
      response.writeHead(reply.status, {
        "content-type": reply.status >= 400 ? "application/problem+json" : "application/json",
        ...reply.headers,
      });
      response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  seen.length = 0;
  queue = [];
  fallback = { status: 200, body: {} };
});

const sleeps: number[] = [];
function client(overrides: { fetch?: Fetch; attempts?: number } = {}): PlatformClient {
  sleeps.length = 0;
  return createPlatformClient({
    baseUrl: `${baseUrl}/`,
    apiKey: API_KEY,
    sleep: (ms) => {
      sleeps.push(ms);
      return Promise.resolve();
    },
    ...overrides,
  });
}

const PLEDGE = {
  lender: "ab".repeat(28),
  claimCommitment: "cd".repeat(32),
  reportHash: "ef".repeat(32),
  enforceableAfter: 1_900_000_000_000,
};
const PENDING = { id: "tx-1", cbor: "84a0", status: "awaiting_witnesses" };
const KEY = "saga-42:pledge-transaction";

describe("platform_client_sends_idempotency_key_and_retries", () => {
  it("sends the API key as a bearer token, the request ID and the idempotency key", async () => {
    queue = [{ status: 201, body: PENDING }];

    const pending = await client().requestPledgeTransaction("title-1", PLEDGE, KEY, {
      requestId: "req-abcdef12",
    });

    expect(pending).toMatchObject(PENDING);
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe("POST");
    expect(request?.url).toBe("/v1/titles/title-1/pledge-transactions");
    expect(request?.headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(request?.headers["idempotency-key"]).toBe(KEY);
    expect(request?.headers["x-request-id"]).toBe("req-abcdef12");
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(request?.body ?? "")).toEqual(PLEDGE);
  });

  it("retries a 5xx with the same idempotency key and the same body, then succeeds", async () => {
    queue = [{ status: 503 }, { status: 502 }, { status: 201, body: PENDING }];

    await expect(client().requestPledgeTransaction("title-1", PLEDGE, KEY)).resolves.toMatchObject(PENDING);

    expect(seen).toHaveLength(3);
    expect(new Set(seen.map((request) => request.headers["idempotency-key"]))).toEqual(new Set([KEY]));
    expect(new Set(seen.map((request) => request.body)).size).toBe(1);
    expect(new Set(seen.map((request) => request.headers["x-request-id"])).size).toBe(1);
    expect(sleeps).toEqual([500, 1000]);
  });

  it("retries a network error, then succeeds", async () => {
    let calls = 0;
    const flaky: Fetch = (url, init) => {
      calls += 1;
      if (calls <= 2) return Promise.reject(new TypeError(`fetch failed for ${url}`));
      return fetch(url, init);
    };
    queue = [{ status: 200, body: PENDING }];

    await expect(
      client({ fetch: flaky }).postWitness("tx-1", "a100", "saga-42:witness"),
    ).resolves.toMatchObject(PENDING);

    expect(calls).toBe(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers["idempotency-key"]).toBe("saga-42:witness");
    expect(sleeps).toEqual([500, 1000]);
  });

  it("gives up after its attempts, with an error that holds no address and no key", async () => {
    fallback = { status: 503 };

    const failure = await client({ attempts: 3 })
      .requestPledgeTransaction("title-1", PLEDGE, KEY)
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(PlatformUnavailable);
    expect((failure as PlatformUnavailable).attempts).toBe(3);
    expect(seen).toHaveLength(3);
    expect(sleeps).toEqual([500, 1000]);
    const text = `${(failure as Error).message} ${JSON.stringify(failure)}`;
    expect(text).toContain("HTTP 503");
    expect(text).not.toContain(API_KEY);
    expect(text).not.toContain("127.0.0.1");
  });

  it("names only the class of a network failure, whose message could hold the address", async () => {
    const failing: Fetch = (url) => Promise.reject(new TypeError(`fetch failed for ${url} with ${API_KEY}`));
    const failure = await client({ fetch: failing, attempts: 2 })
      .blLookup({ carrierCode: "MAEU", blNumber: "BL-SECRET-123" })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(PlatformUnavailable);
    expect((failure as Error).message).toBe("the platform API did not answer after 2 attempt(s): TypeError");
  });

  it("does not retry a 4xx: it is the platform's answer", async () => {
    queue = [
      {
        status: 409,
        body: {
          type: "https://clearshade.example/problems/conflict",
          title: "The title is already pledged",
          status: 409,
          detail: "Title title-1 has a pledge.",
          requestId: "req-from-platform",
        },
      },
    ];

    const failure = await client()
      .requestPledgeTransaction("title-1", PLEDGE, KEY)
      .catch((error: unknown) => error);

    expect(seen).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(failure).toBeInstanceOf(PlatformProblem);
    expect(failure).toMatchObject({
      status: 409,
      type: "https://clearshade.example/problems/conflict",
      message: "The title is already pledged",
      detail: "Title title-1 has a pledge.",
      requestId: "req-from-platform",
    });
  });

  it.each([400, 401, 403, 404, 422, 429])("does not retry a %i", async (status) => {
    queue = [{ status, headers: { "x-request-id": "req-in-header" } }];
    const failure = await client()
      .getTransaction("tx-1")
      .catch((error: unknown) => error);
    expect(seen).toHaveLength(1);
    expect(failure).toMatchObject({
      name: "PlatformProblem",
      status,
      type: "about:blank",
      requestId: "req-in-header",
    });
  });

  it("refuses a POST without an idempotency key, before anything is sent", async () => {
    for (const key of ["", "short", "has spaces in it", "x".repeat(129)])
      await expect(client().requestPledgeTransaction("title-1", PLEDGE, key)).rejects.toThrow(
        "needs an idempotency key",
      );
    await expect(client().postWitness("tx-1", "a100", "")).rejects.toThrow("needs an idempotency key");
    await expect(client().declineFinancingRequest("fr-1", "declined", "")).rejects.toThrow(
      "needs an idempotency key",
    );
    expect(seen).toHaveLength(0);
  });

  it("puts an idempotency key on every POST and on no GET", async () => {
    fallback = { status: 200, body: { ...PENDING, data: [], matches: [{ titleId: "title-1" }] } };
    const platform = client();
    await platform.requestPledgeTransaction("title-1", PLEDGE, "saga-1:pledge");
    await platform.postWitness("tx-1", "a100", "saga-1:witness");
    await platform.declineFinancingRequest("fr-1", "already_financed", "saga-1:decline");
    await platform.getEvents(null);
    await platform.getTransaction("tx-1");
    await platform.blLookup({ carrierCode: "MAEU", blNumber: "BL-1" });

    const posts = seen.filter((request) => request.method === "POST");
    const gets = seen.filter((request) => request.method === "GET");
    expect(posts.map((request) => request.headers["idempotency-key"])).toEqual([
      "saga-1:pledge",
      "saga-1:witness",
      "saga-1:decline",
    ]);
    expect(gets).toHaveLength(3);
    for (const request of gets) {
      expect(request.headers["idempotency-key"]).toBeUndefined();
      expect(request.headers["content-type"]).toBeUndefined();
      expect(request.body).toBe("");
    }
    for (const request of seen) expect(request.headers.authorization).toBe(`Bearer ${API_KEY}`);
  });

  it("makes its own request ID when given none, or one that is not safe", async () => {
    fallback = { status: 200, body: PENDING };
    await client().getTransaction("tx-1");
    await client().getTransaction("tx-1", { requestId: "bad id\r\nx-injected: 1" });
    for (const request of seen) expect(request.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(seen[0]?.headers["x-request-id"]).not.toBe(seen[1]?.headers["x-request-id"]);
  });

  it("waits longer after each failure, up to a cap", () => {
    expect([1, 2, 3, 4, 5, 6, 10].map(retryDelay)).toEqual([500, 1000, 2000, 4000, 8000, 8000, 8000]);
  });
});

describe("the header construction", () => {
  it("is one function, and gives exactly these headers", () => {
    expect(
      platformHeaders({ apiKey: API_KEY, requestId: "req-12345678", idempotencyKey: KEY, hasBody: true }),
    ).toEqual({
      accept: "application/json, application/problem+json",
      authorization: `Bearer ${API_KEY}`,
      "x-request-id": "req-12345678",
      "idempotency-key": KEY,
      "content-type": "application/json",
    });
    expect(platformHeaders({ apiKey: API_KEY, requestId: "req-12345678", hasBody: false })).toEqual({
      accept: "application/json, application/problem+json",
      authorization: `Bearer ${API_KEY}`,
      "x-request-id": "req-12345678",
    });
  });
});

describe("the endpoints of DESIGN §8.2", () => {
  it("reads the event feed from a cursor, in the shape GET /v1/events answers (#33)", async () => {
    queue = [
      {
        status: 200,
        body: {
          data: [
            {
              cursor: "c2",
              type: "financing_request.received",
              occurredAt: "2026-12-11T10:00:00.000Z",
              titleId: null,
              data: { extra: 1 },
            },
          ],
          nextCursor: "c2",
        },
      },
      { status: 200, body: { data: [] } },
    ];
    const platform = client();
    // Inside the node the event is flat: the cursor is its ID and the members of `data` sit beside it.
    await expect(platform.getEvents(null)).resolves.toEqual({
      events: [{ id: "c2", type: "financing_request.received", extra: 1 }],
      nextCursor: "c2",
    });
    await expect(platform.getEvents("c2")).resolves.toEqual({ events: [], nextCursor: null });
    expect(seen.map((request) => request.url)).toEqual(["/v1/events", "/v1/events?after=c2"]);
  });

  it("does not let an event's data replace its cursor or its type", async () => {
    queue = [
      {
        status: 200,
        body: { data: [{ cursor: "c7", type: "title.issued", data: { id: "forged", type: "forged" } }] },
      },
    ];
    await expect(client().getEvents(null)).resolves.toEqual({
      events: [{ id: "c7", type: "title.issued" }],
      nextCursor: null,
    });
  });

  it("refuses a page in another shape", async () => {
    queue = [{ status: 200, body: { events: [] } }];
    await expect(client().getEvents(null)).rejects.toThrow();
  });

  it("looks a bill of lading up by carrier code and number, as the platform answers it (#43)", async () => {
    const notFound = {
      type: PROBLEM_TYPES["bl-not-found"],
      title: "No title for this bill",
      status: 404,
      detail: "No title is recorded for this carrier and bill number.",
    };
    queue = [
      // One title: its ID, and whatever else the platform may add is ignored.
      { status: 200, body: { matches: [{ titleId: "title-9" }] } },
      // The lookup's own "no": one answer for an unknown carrier and an unknown bill.
      { status: 404, body: notFound },
    ];
    const platform = client();
    await expect(platform.blLookup({ carrierCode: "MAEU", blNumber: "BL 1/2&x" })).resolves.toBe("title-9");
    await expect(platform.blLookup({ carrierCode: "MAEU", blNumber: "BL-2" })).resolves.toBeNull();
    expect(seen[0]?.url).toBe("/v1/bl-lookup?carrierCode=MAEU&blNumber=BL+1%2F2%26x");
  });

  it("does not pick one of two titles for one bill, and does not take any other refusal for 'no title'", async () => {
    queue = [
      { status: 200, body: { matches: [{ titleId: "title-9" }, { titleId: "title-10" }] } },
      // Another 404 (a route that is not there), a refusal, and a limit: none of them says "no title".
      { status: 404, body: { type: PROBLEM_TYPES["not-found"], title: "Not found", status: 404 } },
      {
        status: 403,
        body: { type: PROBLEM_TYPES.forbidden, title: "This action is not allowed", status: 403 },
      },
      { status: 429, body: { type: PROBLEM_TYPES["rate-limited"], title: "Too many requests", status: 429 } },
      // An answer in the old form, or with no match in it, is not read as an answer.
      { status: 200, body: { titleId: "title-9" } },
      { status: 200, body: { matches: [] } },
    ];
    const platform = client();
    const ask = () => platform.blLookup({ carrierCode: "MAEU", blNumber: "BL-1" });
    const several = await ask().catch((error: unknown) => error);
    expect(several).toBeInstanceOf(SeveralTitlesForBill);
    expect((several as SeveralTitlesForBill).count).toBe(2);
    for (const status of [404, 403, 429]) {
      const refused = await ask().catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(PlatformProblem);
      expect((refused as PlatformProblem).status).toBe(status);
    }
    await expect(ask()).rejects.toThrow();
    await expect(ask()).rejects.toThrow();
  });

  it("posts a witness and reads a pending transaction", async () => {
    fallback = { status: 200, body: { ...PENDING, status: "submitted", txHash: "ab".repeat(32) } };
    const platform = client();
    await expect(platform.postWitness("tx-1", "a100d90102", "saga-1:witness")).resolves.toMatchObject({
      status: "submitted",
    });
    await expect(platform.getTransaction("tx-1")).resolves.toMatchObject({ txHash: "ab".repeat(32) });
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual([
      "POST /v1/transactions/tx-1/witnesses",
      "GET /v1/transactions/tx-1",
    ]);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ witness: "a100d90102" });
  });

  it("declines with the platform's own three codes (#43), and with no other word", () => {
    // One list for both sides: the platform accepts exactly what this node can send.
    expect(REQUEST_BODIES.decline).toBe(FinancingRequestDecline);
    expect(FINANCING_DECLINE_REASONS).toEqual(["already_financed", "verification_failed", "declined"]);
    for (const reasonCode of FINANCING_DECLINE_REASONS)
      expect(REQUEST_BODIES.decline.safeParse({ reasonCode }).success, reasonCode).toBe(true);
    for (const body of [
      { reasonCode: "unverified" },
      { reasonCode: "credit_declined" },
      { reasonCode: "other" },
      { reasonCode: "the client's exposure limit is reached" },
      { reasonCode: "declined", note: "exposure" },
      { reasonCode: "declined", amount: 35000 },
      {},
    ])
      expect(REQUEST_BODIES.decline.safeParse(body).success, JSON.stringify(body)).toBe(false);
  });

  it("declines a financing request with a reason code only", async () => {
    queue = [{ status: 204 }];
    await expect(
      client().declineFinancingRequest("fr-7", "already_financed", "saga-7:decline"),
    ).resolves.toBeUndefined();
    expect(seen[0]?.url).toBe("/v1/financing-requests/fr-7/decline");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ reasonCode: "already_financed" });
  });

  it("refuses an ID that is not a plain identifier, so nothing can change the path", async () => {
    const platform = client();
    for (const id of ["../admin", "a/b", "a?b=c", "", "a b", "%2e%2e"]) {
      await expect(platform.getTransaction(id)).rejects.toThrow();
      await expect(platform.requestPledgeTransaction(id, PLEDGE, KEY)).rejects.toThrow();
      await expect(platform.postWitness(id, "a100", KEY)).rejects.toThrow();
    }
    expect(seen).toHaveLength(0);
  });

  it("refuses an answer that is not what the endpoint returns", async () => {
    queue = [{ status: 200, body: { status: "ok" } }];
    await expect(client().getTransaction("tx-1")).rejects.toThrow();
  });

  it("does not follow a redirect", async () => {
    // The redirect points back at the fake platform: followed, it would be a second request
    // carrying the API key to wherever the answer said.
    queue = [
      { status: 307, headers: { location: `${baseUrl}/elsewhere` } },
      { status: 200, body: PENDING },
    ];
    await expect(client({ attempts: 1 }).getTransaction("tx-1")).rejects.toBeInstanceOf(PlatformUnavailable);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("/v1/transactions/tx-1");
  });

  it("asks for the ReleasePledge of a title with no body, under an idempotency key", async () => {
    queue = [{ status: 201, body: PENDING }];
    const pending = await client().requestReleasePledgeTransaction("title-1", "release-pledge:loan-1");
    expect(pending.id).toBe(PENDING.id);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", url: "/v1/titles/title-1/release-pledge-transactions" });
    expect(seen[0]?.headers["idempotency-key"]).toBe("release-pledge:loan-1");
    // Nothing is sent about the loan: the platform knows the pledge by the title.
    expect(seen[0]?.body ?? "").toBe("");
  });
});

describe("what a bank node never sends to the platform", () => {
  it("has no request body with a field for an amount, a client or terms", () => {
    const shapes = (schema: z.ZodType): string[] =>
      schema instanceof z.ZodUnion
        ? (schema.options as z.ZodType[]).flatMap(shapes)
        : Object.keys((schema as z.ZodObject).shape);
    const fields = [...new Set(Object.values(REQUEST_BODIES).flatMap(shapes))];
    // Every field a request body can hold. `lenderAmount` is the lender's share of a Mode B
    // sale and `quantity` a faucet amount: both are token quantities Cardano shows by design.
    expect(fields.sort()).toEqual([
      "claimCommitment",
      "enforceableAfter",
      "holder",
      "lender",
      "lenderAmount",
      "newHolder",
      "paymentRef",
      "quantity",
      "reasonCode",
      "recipient",
      "reportHash",
      "termsHash",
      "witness",
    ]);
    for (const forbidden of NEVER_SENT) expect(fields).not.toContain(forbidden);
    for (const forbidden of ["amount", "clientRef", "terms"]) expect(NEVER_SENT).toContain(forbidden);
  });

  it.each(NEVER_SENT)("refuses a pledge request that carries %s, and sends nothing", async (field) => {
    const request: typeof PLEDGE = { ...PLEDGE, [field]: "1000000.00" };
    await expect(client().requestPledgeTransaction("title-1", request, KEY)).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("refuses a pledge request whose values are not hashes and a date", async () => {
    for (const bad of [
      { ...PLEDGE, lender: "ab".repeat(32) },
      { ...PLEDGE, claimCommitment: "cd".repeat(28) },
      { ...PLEDGE, reportHash: "EF".repeat(32) },
      { ...PLEDGE, enforceableAfter: 1.5 },
      { ...PLEDGE, enforceableAfter: -1 },
    ])
      await expect(client().requestPledgeTransaction("title-1", bad, KEY)).rejects.toThrow();
    await expect(client().postWitness("tx-1", "not-hex", KEY)).rejects.toThrow();
    await expect(
      client().declineFinancingRequest("fr-1", "client is over their limit" as "declined", KEY),
    ).rejects.toThrow();
    expect(seen).toHaveLength(0);
  });

  it("has no method whose parameters could carry them", () => {
    const platform = client();
    expect(Object.keys(platform).sort()).toEqual([
      "approveListing",
      "blLookup",
      "cancelListing",
      "declineFinancingRequest",
      "getEvents",
      "getListings",
      "getReleaseTransaction",
      "getTransaction",
      "postWitness",
      "requestEnforceTransaction",
      "requestPledgeTransaction",
      "requestReleasePledgeTransaction",
      "requestReleaseTransaction",
      "requestTusdBurnTransaction",
      "requestTusdMintTransaction",
    ]);
    // Every method's source names its parameters: none is an amount, a client or terms.
    for (const [name, method] of Object.entries(platform)) {
      const signature = /^[^{]*/.exec(String(method))?.[0] ?? "";
      for (const forbidden of NEVER_SENT) expect(signature, name).not.toContain(forbidden);
    }
  });

  it("sent none of those fields in any request of this file", async () => {
    fallback = { status: 200, body: { ...PENDING, data: [], matches: [{ titleId: "title-1" }] } };
    const platform = client();
    await platform.requestPledgeTransaction("title-1", PLEDGE, "saga-1:pledge");
    await platform.postWitness("tx-1", "a100", "saga-1:witness");
    await platform.declineFinancingRequest("fr-1", "declined", "saga-1:decline");
    await platform.getEvents("c1");
    for (const request of seen)
      for (const forbidden of NEVER_SENT) {
        expect(request.body).not.toContain(`"${forbidden}"`);
        expect(request.url).not.toContain(forbidden);
      }
  });
});
