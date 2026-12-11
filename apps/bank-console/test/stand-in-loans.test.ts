// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { DueDiligenceSchema } from "../src/api/financing";
import {
  AlertsSchema,
  ClaimsSchema,
  LoanDetailSchema,
  PortfolioSchema,
  RenewalResultSchema,
  ShipmentCheckSchema,
} from "../src/api/loans";
import { createRegistry, STAND_IN_SAGA_MS, type SharedRegistry } from "../dev/stand-in-financing.ts";
import { buildStandIn, STAND_IN_BANKS, type StandInBankId } from "../dev/stand-in.ts";

/*
 * The stand-in's loan book is what the portfolio, claims, alerts and shipment-check screens are
 * watched against, and its shapes are the contract proposed for #39. These tests keep it in step
 * with the console's schemas and pin the guards the demo depends on.
 */

const PASSWORD = "fictional-password";
// Wednesday 9 December 2026, 12:00 UTC.
const START = Date.UTC(2026, 11, 9, 12);
const DAY_MS = 86_400_000;
/** The loans in Bank A's book at the start. */
const SEEDED = 6;
const APPROVAL = {
  collateral: "claim_and_pledge",
  amount: "35000",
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
  dist = await mkdtemp(join(tmpdir(), "stand-in-loans-"));
  await writeFile(join(dist, "index.html"), `<meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}">`);
});
afterAll(() => rm(dist, { recursive: true, force: true }));
beforeEach(() => {
  clock = START;
  registry = createRegistry(clock);
});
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
type Node = Awaited<ReturnType<typeof bank>>;

const portfolio = async (node: Node) =>
  PortfolioSchema.parse((await node.call("GET", "/api/portfolio")).json());
const claims = async (node: Node) => ClaimsSchema.parse((await node.call("GET", "/api/claims")).json());
const check = (node: Node, carrierCode: string, blNumber: string) =>
  node.call("POST", "/api/shipments/check", { carrierCode, blNumber });
const key = (text: string) => ({ "idempotency-key": text });

describe("the stand-in's loan book", () => {
  it("answers in the shapes the console reads", async () => {
    const a = await bank("bank-a");

    const loans = (await portfolio(a)).items;
    expect(
      loans.map((loan) => [loan.id, loan.collateral, loan.state, loan.claimState, loan.titleState]),
    ).toEqual([
      ["ln-2612-0003", "claim_only", "active", "live", "active"],
      ["ln-2612-0001", "claim_and_pledge", "active", "live", "pledged"],
      ["ln-2611-0042", "claim_and_pledge", "repaid", "released", "active"],
      ["ln-2611-0036", "claim_and_pledge", "active", "live", "pledged"],
      ["ln-2610-0019", "claim_and_pledge", "active", "live", "pledged"],
      ["ln-2601-0007", "claim_only", "active", "live", null],
    ]);

    for (const loan of loans) {
      const detail = LoanDetailSchema.parse((await a.call("GET", `/api/loans/${loan.id}`)).json());
      expect(detail.loan).toEqual(loan);
      expect(detail.timeline[0]?.kind).toBe("approved");
      expect(detail.timeline.map((event) => event.at)).toEqual(
        detail.timeline.map((event) => event.at).sort(),
      );
    }
    // The repaid loan carries the links the demo shows at 2:40: the buyer's payment and the release.
    const repaid = LoanDetailSchema.parse((await a.call("GET", "/api/loans/ln-2611-0042")).json());
    expect(repaid.timeline.map((event) => event.kind)).toEqual([
      "approved",
      "claim_registered",
      "pledged",
      "listed",
      "payment_received",
      "deposit_burned",
      "repaid",
      "claim_released",
    ]);
    expect(repaid.timeline.find((event) => event.kind === "payment_received")?.tx?.chain).toBe("cardano");
    expect(repaid.timeline.find((event) => event.kind === "claim_released")?.tx?.chain).toBe("midnight");

    const list = (await claims(a)).items;
    expect(list.map((claim) => [claim.id, claim.state, claim.pledgeHeld])).toEqual([
      ["cl-2601-0007", "live", false],
      ["cl-2610-0019", "live", true],
      ["cl-2612-0003", "live", false],
      ["cl-2612-0001", "live", true],
      ["cl-2611-0036", "live", true],
      ["cl-2611-0042", "released", false],
    ]);
    // No claim ends after its one-year limit.
    for (const claim of list)
      expect(Date.parse(claim.expiresAt)).toBeLessThanOrEqual(Date.parse(claim.lifetimeCapAt));

    const alerts = AlertsSchema.parse((await a.call("GET", "/api/alerts")).json());
    expect(
      alerts.items.map((alert) => [alert.kind, alert.loanId, alert.claimId, alert.acknowledgedAt]),
    ).toEqual([["claim_near_cap", "ln-2601-0007", "cl-2601-0007", null]]);
    expect(alerts.lastRunAt).toBe("2026-12-09T12:00:00.000Z");
  });

  it("starts the other banks with an empty book", async () => {
    const b = await bank("bank-b");
    expect((await portfolio(b)).items).toEqual([]);
    expect((await claims(b)).items).toEqual([]);
    expect(AlertsSchema.parse((await b.call("GET", "/api/alerts")).json()).items).toEqual([]);
    // Another bank's loan is not there to be read.
    expect((await b.call("GET", "/api/loans/ln-2612-0003")).statusCode).toBe(404);
  });

  it("gives nothing to a caller who is not signed in, and takes no write without the CSRF token", async () => {
    const a = await bank("bank-a");
    for (const url of ["/api/portfolio", "/api/loans/ln-2612-0003", "/api/claims", "/api/alerts"])
      expect((await a.app.inject({ method: "GET", url })).statusCode).toBe(401);

    for (const [url, payload] of [
      ["/api/shipments/check", { carrierCode: "SOLU", blNumber: "SOLU-CMB-2612-0009" }],
      ["/api/claims/cl-2612-0003/release", undefined],
      ["/api/claims/cl-2612-0003/renew", { expiresAt: "2027-03-01T00:00:00.000Z" }],
      ["/api/alerts/al-2612-0001/ack", undefined],
    ] as const) {
      const options: InjectOptions = {
        method: "POST",
        url,
        headers: { cookie: a.cookie, ...key("key-0001") },
      };
      if (payload) options.payload = payload;
      expect((await a.app.inject(options)).statusCode).toBe(403);
    }
    expect((await claims(a)).items.find((claim) => claim.id === "cl-2612-0003")?.state).toBe("live");
  });

  it("checks a shipment by carrier and bill number, and says one word about the claim", async () => {
    const b = await bank("bank-b");

    // Financed by Bank A, claim only: the title is still Active on Cardano (demo, 2:00).
    const financed = await check(b, "SOLU", "solu cmb 2612 0009");
    expect(Object.keys(financed.json<{ registry: object }>().registry).sort()).toEqual([
      "checkedAt",
      "result",
    ]);
    expect(Object.keys(financed.json<object>()).sort()).toEqual(["carrierRegistered", "registry", "title"]);
    const answer = ShipmentCheckSchema.parse(financed.json());
    expect(answer.registry.result).toBe("already_financed");
    expect(answer.title?.state).toBe("active");
    expect(financed.headers["cache-control"]).toBe("no-store");

    // A paper bill: financed, and no title.
    const paper = ShipmentCheckSchema.parse((await check(b, "SOLU", "SOLU-CMB-2601-0005")).json());
    expect(paper).toMatchObject({ registry: { result: "already_financed" }, title: null });

    // The first shipment is free until Bank A lends on it.
    const free = ShipmentCheckSchema.parse((await check(b, "SOLU", "SOLU-CMB-2612-0017")).json());
    expect(free).toMatchObject({ registry: { result: "free" }, title: { state: "active" } });

    // A bill nobody has seen, and a carrier that is not in the registry.
    const unseen = ShipmentCheckSchema.parse((await check(b, "INDO", "INDO-000123")).json());
    expect(unseen).toMatchObject({ carrierRegistered: true, registry: { result: "free" }, title: null });
    const stranger = ShipmentCheckSchema.parse((await check(b, "ZZZZ", "SOLU-CMB-2612-0009")).json());
    expect(stranger).toMatchObject({
      carrierRegistered: false,
      registry: { result: "unknown" },
      title: null,
    });
  });

  it("refuses a shipment check that is not exactly a carrier code and a bill number", async () => {
    const b = await bank("bank-b");
    expect((await check(b, "solu", "SOLU-CMB-2612-0009")).statusCode).toBe(400);
    expect((await check(b, "SOLU", "")).statusCode).toBe(400);
    expect((await check(b, "SOLU", "SOLU/2612?x=1")).statusCode).toBe(400);
    const extra = await b.call("POST", "/api/shipments/check", {
      carrierCode: "SOLU",
      blNumber: "SOLU-CMB-2612-0009",
      titleId: "x",
    });
    expect(extra.statusCode).toBe(400);
  });

  it("books an approved loan when its saga is over, and holds its claim while the pledge is live", async () => {
    const a = await bank("bank-a");
    const b = await bank("bank-b");
    const approved = await a.call("POST", "/api/inbox/fr-2612-0017/approve", APPROVAL, key("key-0001"));
    expect(approved.statusCode).toBe(200);

    clock = START + STAND_IN_SAGA_MS.done - 1;
    expect((await portfolio(a)).items).toHaveLength(SEEDED);
    clock = START + STAND_IN_SAGA_MS.done;
    const loans = (await portfolio(a)).items;
    expect(loans).toHaveLength(SEEDED + 1);
    const loan = loans[0]!;
    expect(loan).toMatchObject({
      exporter: "Ceylon Spice Exports (Pvt) Ltd",
      clientRef: "CSE-0042",
      collateral: "claim_and_pledge",
      amount: "35000.00",
      tenorDays: 60,
      titleState: "pledged",
      state: "active",
      claimState: "live",
      enforceableAfter: "2027-02-11T00:00:00.000Z",
      claimExpiresAt: "2027-03-11T00:00:00.000Z",
    });

    const detail = LoanDetailSchema.parse((await a.call("GET", `/api/loans/${loan.id}`)).json());
    expect(detail.sagaId).toMatch(/^saga-/);
    expect(detail.timeline.map((event) => event.kind)).toEqual(["approved", "claim_registered", "pledged"]);

    const claim = (await claims(a)).items.find((candidate) => candidate.loanId === loan.id)!;
    expect(claim.pledgeHeld).toBe(true);
    // A live pledge must always have a live claim: the node refuses, whatever the screen offered.
    const refused = await a.call("POST", `/api/claims/${claim.id}/release`, undefined, key("key-0002"));
    expect(refused.statusCode).toBe(409);
    expect(refused.json<{ detail: string }>().detail).toBe("Your pledge on Cardano is still active");
    expect((await claims(a)).items.find((candidate) => candidate.id === claim.id)?.state).toBe("live");

    // Bank B now finds the title Pledged and the shipment financed.
    const seen = ShipmentCheckSchema.parse((await check(b, "SOLU", "SOLU-CMB-2612-0017")).json());
    expect(seen).toMatchObject({ registry: { result: "already_financed" }, title: { state: "pledged" } });
  });

  it("books no loan for an approval that lost the race for the claim", async () => {
    const a = await bank("bank-a");
    const b = await bank("bank-b");
    const first = await b.call(
      "POST",
      "/api/inbox/fr-2612-0018/approve",
      { ...APPROVAL, collateral: "claim_only" },
      key("key-000b"),
    );
    expect(first.statusCode).toBe(200);
    clock = START + 1_000;
    expect(
      (await a.call("POST", "/api/inbox/fr-2612-0017/approve", APPROVAL, key("key-000a"))).statusCode,
    ).toBe(200);

    clock = START + 60_000;
    expect((await portfolio(a)).items).toHaveLength(SEEDED);
    const lent = (await portfolio(b)).items;
    expect(lent).toHaveLength(1);
    // Claim only: the loan is in Bank B's book and the title stays Active on Cardano.
    expect(lent[0]).toMatchObject({ collateral: "claim_only", titleState: "active", enforceableAfter: null });
    expect((await claims(b)).items[0]).toMatchObject({ pledgeHeld: false, state: "live" });
  });

  it("releases a claim once, and the shipment is then free for every bank", async () => {
    const a = await bank("bank-a");
    const b = await bank("bank-b");
    const url = "/api/claims/cl-2612-0003/release";

    expect((await a.call("POST", url)).statusCode).toBe(400);
    const released = await a.call("POST", url, undefined, key("key-0001"));
    expect(released.statusCode).toBe(200);
    const { txHash } = released.json<{ txHash: string }>();
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    // The same action again: the same answer, nothing new.
    expect((await a.call("POST", url, undefined, key("key-0001"))).json()).toEqual({ txHash });
    // A different action on a claim that is no longer live is refused.
    expect((await a.call("POST", url, undefined, key("key-0002"))).statusCode).toBe(409);
    expect((await a.call("POST", "/api/claims/cl-0000/release", undefined, key("key-0003"))).statusCode).toBe(
      404,
    );

    expect((await claims(a)).items.find((claim) => claim.id === "cl-2612-0003")?.state).toBe("released");
    const detail = LoanDetailSchema.parse((await a.call("GET", "/api/loans/ln-2612-0003")).json());
    expect(detail.loan.claimState).toBe("released");
    expect(detail.timeline.at(-1)).toMatchObject({
      kind: "claim_released",
      tx: { chain: "midnight", hash: txHash },
    });

    clock += 1;
    const seen = ShipmentCheckSchema.parse((await check(b, "SOLU", "SOLU-CMB-2612-0009")).json());
    expect(seen.registry.result).toBe("free");
    const report = DueDiligenceSchema.parse(
      (await b.call("GET", "/api/inbox/fr-2612-0009/due-diligence")).json(),
    );
    expect(report.registry.result).toBe("free");
  });

  it("renews a claim up to its one-year limit and no further, and settles the alert about it", async () => {
    const a = await bank("bank-a");
    const url = "/api/claims/cl-2601-0007/renew";
    const before = (await claims(a)).items.find((claim) => claim.id === "cl-2601-0007")!;
    const cap = Date.parse(before.lifetimeCapAt);
    expect(cap - Date.parse(before.registeredAt)).toBe(365 * DAY_MS);
    const renew = (expiresAt: number, text: string) =>
      a.call("POST", url, { expiresAt: new Date(expiresAt).toISOString() }, key(text));

    expect((await a.call("POST", url, { expiresAt: before.lifetimeCapAt })).statusCode).toBe(400);
    expect((await renew(cap + 1, "key-0001")).statusCode).toBe(409);
    expect((await renew(Date.parse(before.expiresAt), "key-0002")).statusCode).toBe(409);
    expect((await a.call("POST", url, { expiresAt: "soon" }, key("key-0003"))).statusCode).toBe(400);
    expect((await claims(a)).items.find((claim) => claim.id === "cl-2601-0007")).toEqual(before);

    clock += 60_000;
    const done = await renew(cap - 3_600_000, "key-0004");
    expect(done.statusCode).toBe(200);
    const result = RenewalResultSchema.parse(done.json());
    // Rounded up to a whole week, which here would pass the limit: the limit wins.
    expect(Date.parse(result.expiresAt)).toBe(cap);
    expect((await renew(cap - 3_600_000, "key-0004")).json()).toEqual(result);

    const after = (await claims(a)).items.find((claim) => claim.id === "cl-2601-0007")!;
    expect(after.expiresAt).toBe(result.expiresAt);
    expect(after.lastRenewedAt).toBe(new Date(clock).toISOString());
    const detail = LoanDetailSchema.parse((await a.call("GET", "/api/loans/ln-2601-0007")).json());
    expect(detail.timeline.at(-1)).toMatchObject({ kind: "claim_renewed", tx: { hash: result.txHash } });
    const alerts = AlertsSchema.parse((await a.call("GET", "/api/alerts")).json());
    expect(alerts.items[0]?.acknowledgedAt).toBe(new Date(clock).toISOString());
  });

  it("acknowledges an alert once", async () => {
    const a = await bank("bank-a");
    expect((await a.call("POST", "/api/alerts/al-2612-0001/ack")).statusCode).toBe(204);
    const first = AlertsSchema.parse((await a.call("GET", "/api/alerts")).json()).items[0]?.acknowledgedAt;
    expect(first).toBe(new Date(START).toISOString());
    clock += 60_000;
    expect((await a.call("POST", "/api/alerts/al-2612-0001/ack")).statusCode).toBe(204);
    expect(AlertsSchema.parse((await a.call("GET", "/api/alerts")).json()).items[0]?.acknowledgedAt).toBe(
      first,
    );
    expect((await a.call("POST", "/api/alerts/al-0000/ack")).statusCode).toBe(404);
  });
});
