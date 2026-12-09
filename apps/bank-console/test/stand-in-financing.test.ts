// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { DueDiligenceSchema, InboxSchema, SagaSchema } from "../src/api/financing";
import { createRegistry, STAND_IN_SAGA_MS, type SharedRegistry } from "../dev/stand-in-financing.ts";
import { buildStandIn, STAND_IN_BANKS, type StandInBankId } from "../dev/stand-in.ts";

/*
 * The stand-in's financing data is what the screens of #46 are watched against, and its shapes
 * are the contract proposed for #39. These tests keep it in step with the console's schemas and
 * pin the two refusals the demo depends on.
 */

const PASSWORD = "fictional-password";
// Wednesday 9 December 2026, 12:00 UTC.
const START = Date.UTC(2026, 11, 9, 12);
const LOAN = {
  collateral: "claim_and_pledge",
  amount: "35000.00",
  currency: "USD",
  tenorDays: 60,
  clientRef: "CSE-0042",
  terms: "",
};

let dist: string;
let clock = START;
let registry: SharedRegistry;
const open: FastifyInstance[] = [];

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "stand-in-financing-"));
  await writeFile(join(dist, "index.html"), `<meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}">`);
});
afterAll(() => rm(dist, { recursive: true, force: true }));
afterEach(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
});

/** A bank's node with its officer signed in: `call` sends the cookie and, on a write, the CSRF token. */
async function bank(bankId: StandInBankId) {
  const app = await buildStandIn({
    bankId,
    password: PASSWORD,
    consoleDist: dist,
    now: () => clock,
    registry,
  });
  open.push(app);
  const signedIn = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in",
    payload: { email: STAND_IN_BANKS[bankId].officer.email, password: PASSWORD },
  });
  const cookie = String(signedIn.headers["set-cookie"]).split(";")[0] ?? "";
  const csrf = signedIn.json<{ csrfToken: string }>().csrfToken;
  const call = (
    method: "GET" | "POST",
    url: string,
    payload?: object,
    headers: Record<string, string> = {},
  ) => {
    const options: InjectOptions = {
      method,
      url,
      headers: { cookie, ...(method === "POST" ? { "x-csrf-token": csrf } : {}), ...headers },
    };
    if (payload !== undefined) options.payload = payload;
    return app.inject(options);
  };
  return { app, call, cookie };
}

const approve = (node: Awaited<ReturnType<typeof bank>>, id: string, loan: object = LOAN, key = "key-0001") =>
  node.call("POST", `/api/inbox/${id}/approve`, loan, { "idempotency-key": key });

describe("the stand-in's financing data", () => {
  it("answers in the shapes the console reads", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");

    const inbox = InboxSchema.parse((await a.call("GET", "/api/inbox")).json());
    expect(inbox.items.map((item) => item.id)).toEqual(["fr-2612-0017", "fr-2612-0011"]);
    expect(inbox.items.every((item) => item.status === "awaiting_decision")).toBe(true);

    const report = DueDiligenceSchema.parse(
      (await a.call("GET", "/api/inbox/fr-2612-0017/due-diligence")).json(),
    );
    expect(report.checks.every((check) => check.result === "pass")).toBe(true);
    expect(report.registry.result).toBe("free");

    const flawed = DueDiligenceSchema.parse(
      (await a.call("GET", "/api/inbox/fr-2612-0011/due-diligence")).json(),
    );
    expect(flawed.checks.filter((check) => check.result === "fail").map((check) => check.id)).toEqual([
      "report_signature",
    ]);
  });

  it("gives nothing to a caller who is not signed in, and takes no write without the CSRF token", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");

    for (const url of ["/api/inbox", "/api/inbox/fr-2612-0017/due-diligence", "/api/sagas/saga-x"])
      expect((await a.app.inject({ method: "GET", url })).statusCode).toBe(401);

    const noToken = await a.app.inject({
      method: "POST",
      url: "/api/inbox/fr-2612-0017/approve",
      headers: { cookie: a.cookie, "idempotency-key": "key-0001" },
      payload: LOAN,
    });
    expect(noToken.statusCode).toBe(403);
    expect((await a.call("POST", "/api/inbox/fr-2612-0017/approve", LOAN)).statusCode).toBe(400);
    expect((await approve(a, "fr-2612-0017", { ...LOAN, amount: "35000" + ".5" })).statusCode).toBe(400);
    expect(
      (await approve(a, "fr-2612-0017", { ...LOAN, baseUrl: "https://platform.example" })).statusCode,
    ).toBe(400);
    expect((await approve(a, "fr-0000")).statusCode).toBe(404);
  });

  it("runs an approved loan through the claim and the pledge, and Bank B is then refused", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");
    const b = await bank("bank-b");
    const bankB = async () =>
      DueDiligenceSchema.parse((await b.call("GET", "/api/inbox/fr-2612-0018/due-diligence")).json());

    // Before Bank A lends, Bank B is offered the same shipment and finds it free.
    expect((await bankB()).registry.result).toBe("free");

    const approved = await approve(a, "fr-2612-0017");
    expect(approved.statusCode).toBe(200);
    const { sagaId } = approved.json<{ sagaId: string }>();
    // Both dates rounded up to a whole week: Thursday 11 February and Thursday 11 March 2027.
    expect(approved.json()).toMatchObject({
      enforceableAfter: "2027-02-11T00:00:00.000Z",
      claimExpiresAt: "2027-03-11T00:00:00.000Z",
    });
    const saga = async () => SagaSchema.parse((await a.call("GET", `/api/sagas/${sagaId}`)).json());

    expect(await saga()).toMatchObject({ state: "running", step: 5, claimTxHash: null, pledge: null });
    clock = START + 2_000;
    expect(await saga()).toMatchObject({ state: "running", step: 6, claimTxHash: null });
    expect((await bankB()).registry.result).toBe("free");

    clock = START + STAND_IN_SAGA_MS.claim;
    expect(await saga()).toMatchObject({ step: 7, pledge: { status: "built", txHash: null } });
    expect((await saga()).claimTxHash).toMatch(/^[0-9a-f]{64}$/);
    // The claim is on Midnight: Bank B is refused, though the title is still Active on Cardano.
    const refused = await bankB();
    expect(refused.registry.result).toBe("already_financed");
    expect(refused.checks.find((check) => check.id === "title_active")?.result).toBe("pass");
    expect((await approve(b, "fr-2612-0018", { ...LOAN, collateral: "claim_only" })).statusCode).toBe(409);

    clock = START + 9_000;
    expect(await saga()).toMatchObject({
      step: 9,
      pledge: { status: "submitted", confirmations: { have: 0, need: 3 } },
    });
    clock = START + STAND_IN_SAGA_MS.pledgeConfirmed;
    expect(await saga()).toMatchObject({ state: "running", step: 11, pledge: { status: "confirmed" } });
    // Now Cardano shows the pledge as well.
    expect((await bankB()).checks.find((check) => check.id === "title_active")?.result).toBe("fail");

    clock = START + STAND_IN_SAGA_MS.done;
    const done = await saga();
    expect(done).toMatchObject({ state: "completed", step: 11 });
    expect(done.loanId).toMatch(/^loan-/);

    const inbox = InboxSchema.parse((await a.call("GET", "/api/inbox?status=financed")).json());
    expect(inbox.items.map((item) => item.id)).toEqual(["fr-2612-0017"]);
    // Bank A's own report stays the one it decided on.
    const own = DueDiligenceSchema.parse(
      (await a.call("GET", "/api/inbox/fr-2612-0017/due-diligence")).json(),
    );
    expect(own.registry.result).toBe("free");
  });

  it("starts one saga for an approval sent twice, and refuses a different second decision", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");

    const first = await approve(a, "fr-2612-0017");
    clock = START + 500;
    const again = await approve(a, "fr-2612-0017");
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(registry.claims.get("shipment-1")).toHaveLength(1);

    expect((await approve(a, "fr-2612-0017", LOAN, "key-0002")).statusCode).toBe(409);
    const decline = await a.call("POST", "/api/inbox/fr-2612-0017/decline", { reason: "Changed our mind" });
    expect(decline.statusCode).toBe(409);
  });

  it("refuses to approve a request whose checks do not pass", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");
    expect((await approve(a, "fr-2612-0011")).statusCode).toBe(409);
  });

  it("shows Bank B a title that is Active on Cardano and already financed on Midnight (claim only)", async () => {
    clock = START;
    registry = createRegistry(clock);
    const b = await bank("bank-b");
    const report = DueDiligenceSchema.parse(
      (await b.call("GET", "/api/inbox/fr-2612-0009/due-diligence")).json(),
    );
    expect(report.checks.every((check) => check.result === "pass")).toBe(true);
    expect(report.registry.result).toBe("already_financed");
    // The answer names no bank and carries nothing else about the claim.
    const raw = (await b.call("GET", "/api/inbox/fr-2612-0009/due-diligence")).json<{ registry: object }>();
    expect(Object.keys(raw.registry).sort()).toEqual(["checkedAt", "result"]);
  });

  it("refuses the later of two banks that approve at almost the same time", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");
    const b = await bank("bank-b");

    const first = (await approve(a, "fr-2612-0017")).json<{ sagaId: string }>();
    clock = START + 1_000;
    const second = await approve(b, "fr-2612-0018", { ...LOAN, collateral: "claim_only" });
    expect(second.statusCode).toBe(200);
    const late = second.json<{ sagaId: string }>().sagaId;

    clock = START + 20_000;
    expect(SagaSchema.parse((await a.call("GET", `/api/sagas/${first.sagaId}`)).json()).state).toBe(
      "completed",
    );
    const refused = SagaSchema.parse((await b.call("GET", `/api/sagas/${late}`)).json());
    expect(refused).toMatchObject({ state: "refused", step: 6, claimTxHash: null });
    const inbox = InboxSchema.parse((await b.call("GET", "/api/inbox?status=stopped")).json());
    expect(inbox.items.map((item) => item.id)).toEqual(["fr-2612-0018"]);
  });

  it("declines a request, and a claim-only loan never touches Cardano", async () => {
    clock = START;
    registry = createRegistry(clock);
    const a = await bank("bank-a");

    expect((await a.call("POST", "/api/inbox/fr-2612-0011/decline", { reason: "" })).statusCode).toBe(400);
    expect(
      (await a.call("POST", "/api/inbox/fr-2612-0011/decline", { reason: "Signature not valid" })).statusCode,
    ).toBe(204);
    const inbox = InboxSchema.parse((await a.call("GET", "/api/inbox?status=declined")).json());
    expect(inbox.items.map((item) => item.id)).toEqual(["fr-2612-0011"]);

    const approved = await approve(a, "fr-2612-0017", { ...LOAN, collateral: "claim_only" });
    expect(approved.json()).toMatchObject({
      enforceableAfter: null,
      claimExpiresAt: "2027-03-11T00:00:00.000Z",
    });
    const { sagaId } = approved.json<{ sagaId: string }>();
    clock = START + STAND_IN_SAGA_MS.doneClaimOnly;
    const done = SagaSchema.parse((await a.call("GET", `/api/sagas/${sagaId}`)).json());
    expect(done).toMatchObject({ state: "completed", collateral: "claim_only", pledge: null });
    expect(registry.claims.get("shipment-1")?.[0]?.pledgedFrom).toBeUndefined();
  });

  it("has no financing data for a bank that does not lend", async () => {
    clock = START;
    registry = createRegistry(clock);
    const c = await bank("bank-c");
    expect(InboxSchema.parse((await c.call("GET", "/api/inbox")).json()).items).toEqual([]);
  });
});
