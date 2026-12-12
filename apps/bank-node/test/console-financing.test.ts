/*
 * Financing from the console (#39): the inbox, the due-diligence report, the decision, the
 * saga's stepper, the portfolio and the check of one shipment. Everything outside the node is
 * a fake (console-world.ts); only the database is real.
 */
import { normaliseBlNumber } from "@clearshade/shared";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { shipmentKeyOf } from "../src/saga/cases.js";
import {
  APPROVAL,
  bookedLoan,
  consoleWorld,
  lastBuilt,
  toDecision,
  type ConsoleWorld,
} from "./console-world.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { expectProblem, TEST_SECRETS } from "./helpers.js";
import { TITLE_ID } from "./pledge-fixture.js";
import { BL_NUMBER, BL_SALT, CARRIER_CODE } from "./saga-world.js";

// Each test here builds a whole node on its own database and sends it many requests: up to a
// second on a laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const WEEK_S = 604_800;
const DAY_S = 86_400;

describeWithDatabase("financing from the console", () => {
  const testDatabase = useTestDatabase("financing");
  let database: TestDatabase;
  let world: ConsoleWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await consoleWorld(database.db);
  });
  afterEach(async () => {
    await world.close();
  });

  const get = async <T>(path: string): Promise<T> => {
    const response = await world.call(world.officer, "GET", path);
    expect(response.statusCode, path).toBe(200);
    expect(response.headers["cache-control"], path).toBe("no-store");
    return response.json<T>();
  };
  const approve = (
    requestId: string,
    body: Record<string, unknown> = APPROVAL,
    key = `approve-${requestId}`,
  ) =>
    world.call(world.approver, "POST", `/api/inbox/${requestId}/approve`, body, { "idempotency-key": key });
  const count = async (table: "loans" | "claims" | "sagas") =>
    Number((await database.pool.query<{ n: string }>(`select count(*) as n from ${table}`)).rows[0]?.n);

  type Inbox = {
    items: { id: string; status: string; sagaId: string | null; titleId: string | null; kind: string }[];
    feedReachable: boolean;
  };
  type Diligence = {
    request: { id: string; status: string };
    checks: { id: string; result: string; carrierCode?: string; reportHash?: string; checkerKey?: string }[];
    registry: Record<string, unknown>;
  };
  type SagaView = {
    state: string;
    step: number;
    loanId: string | null;
    collateral: string;
    claimTxHash: string | null;
    pledge: {
      status: string;
      txHash: string | null;
      confirmations?: { have: number; need: number };
      validTo?: string;
    } | null;
  };

  it("shows a request in the inbox once the node has checked it, with a report of every check", async () => {
    const requestId = await toDecision(world);

    const inbox = await get<Inbox>("/api/inbox");
    expect(inbox.feedReachable).toBe(true);
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]).toMatchObject({
      id: requestId,
      status: "awaiting_decision",
      sagaId: null,
      titleId: TITLE_ID,
      kind: "pledge",
    });
    expect((await get<Inbox>("/api/inbox?status=financed")).items).toEqual([]);

    const report = await get<Diligence>(`/api/inbox/${requestId}/due-diligence`);
    expect(report.checks.map((check) => [check.id, check.result])).toEqual([
      ["title_active", "pass"],
      ["carrier_registered", "pass"],
      ["holder_matches", "pass"],
      ["bill_number_matches", "pass"],
      ["report_signature", "pass"],
    ]);
    expect(report.checks.find((check) => check.id === "carrier_registered")?.carrierCode).toBe(CARRIER_CODE);
    expect(report.registry.result).toBe("free");
    // The report changed nothing: no loan, no claim, nothing asked of the platform but the feed.
    expect(await count("loans")).toBe(0);
    expect(world.platform.received).toEqual([]);
    expect(world.midnight.calls.registerClaim).toBe(0);
  });

  it("due_diligence_never_names_a_bank", async () => {
    const requestId = await toDecision(world);
    // Another member bank registers a claim on this very shipment, an hour of blocks later.
    world.midnight.simulated.clock.seconds += 3_600n;
    const blockTime = await world.deps.midnight.reader.latestBlockTime();
    const expiresAt = blockTime + 8_000_000n;
    await world.midnight.rival.registerClaim({
      key: shipmentKeyOf(world.deps, CARRIER_CODE, BL_NUMBER),
      registeredAt: blockTime,
      expiresAt,
      claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
    });
    world.clock.advance(5 * 60_000);

    const response = await world.call(world.officer, "GET", `/api/inbox/${requestId}/due-diligence`);
    const report = response.json<Diligence>();
    // One word and the time of this node's own look. Nothing about the claim itself.
    expect(report.registry).toEqual({
      result: "already_financed",
      checkedAt: new Date(world.clock.now()).toISOString(),
    });
    const text = response.body;
    expect(text).not.toMatch(/bank[ _-]?[a-z]\b/i);
    expect(text).not.toMatch(/rival|member|lender|holder_of|registeredAt|expiresAt/i);
    for (const hidden of [
      expiresAt.toString(),
      new Date(Number(expiresAt) * 1000).toISOString(),
      new Date(Number(blockTime) * 1000).toISOString(),
      BL_NUMBER,
      BL_SALT.toString("hex"),
      Buffer.from(shipmentKeyOf(world.deps, CARRIER_CODE, BL_NUMBER)).toString("hex"),
    ])
      expect(text).not.toContain(hidden);

    // A decision is made on the chains as they are now: the approval is refused, and nothing is lent.
    expectProblem(await approve(requestId), 409, "conflict");
    expect(await count("loans")).toBe(0);
    expect(world.midnight.calls.registerClaim).toBe(0);
  });

  it("shows a second bank 'already financed' for a shipment the first bank lent against", async () => {
    // Bank A lends: its claim is in the registry.
    await bookedLoan(world);
    const first = world;

    // Bank B's node: its own rows, the same two chains. The same request reaches it.
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await consoleWorld(database.db, { shared: first });
    await first.close();
    world.platform.feed.length = 0;
    world.financingRequest({ id: "5f0c7a52-3f1e-4c7d-9a55-1f2e3d4c5b6b", eventId: "evt-b-1" });
    await world.runner.pollIntake();
    await world.runner.runDue();

    const inbox = await get<Inbox>("/api/inbox");
    expect(inbox.items).toHaveLength(1);
    expect(inbox.items[0]?.status).toBe("stopped");
    const response = await world.call(world.officer, "GET", `/api/inbox/${inbox.items[0]?.id}/due-diligence`);
    expect(response.json<Diligence>().registry.result).toBe("already_financed");
    expect(Object.keys(response.json<Diligence>().registry).sort()).toEqual(["checkedAt", "result"]);
    expect(response.body).not.toMatch(/bank[ _-]?[a-z]\b/i);
    // The second bank cannot approve it either.
    expectProblem(await approve(String(inbox.items[0]?.id)), 409, "conflict");
  });

  it("approve_computes_week_rounded_dates", async () => {
    const requestId = await toDecision(world);
    const nowMs = world.clock.now();
    const blockTime = Number(await world.deps.midnight.reader.latestBlockTime());

    const response = await approve(requestId);

    expect(response.statusCode).toBe(200);
    const body = response.json<{ sagaId: string; enforceableAfter: string; claimExpiresAt: string }>();
    expect(Object.keys(body).sort()).toEqual(["claimExpiresAt", "enforceableAfter", "sagaId"]);
    // The pledge can be enforced from the tenor, rounded up to a whole week, in POSIX milliseconds.
    const enforceable = Date.parse(body.enforceableAfter);
    expect(enforceable % (WEEK_S * 1000)).toBe(0);
    expect(enforceable).toBeGreaterThanOrEqual(nowMs + 90 * DAY_S * 1000);
    expect(enforceable).toBeLessThan(nowMs + 90 * DAY_S * 1000 + WEEK_S * 1000);
    // The claim lives for the tenor and 30 days more, rounded up to a whole week of block time.
    const expires = Date.parse(body.claimExpiresAt) / 1000;
    expect(expires % WEEK_S).toBe(0);
    expect(expires).toBeGreaterThanOrEqual(blockTime + 120 * DAY_S);
    expect(expires).toBeLessThan(blockTime + 120 * DAY_S + WEEK_S);

    // The loan is stored with what the officer entered, and the saga goes on from step 5.
    const loan = (
      await database.pool.query<Record<string, string>>(
        "select amount, currency, tenor_days, client_ref, collateral_method, enforceable_after from loans",
      )
    ).rows[0];
    expect(loan).toMatchObject({
      amount: "250000.00",
      currency: "USD",
      tenor_days: 90,
      client_ref: APPROVAL.clientRef,
      collateral_method: "claim_and_pledge",
      enforceable_after: String(enforceable),
    });
    await world.runner.runDue();
    // The platform is given the rounded date and nothing closer to the tenor.
    expect(world.platform.pledgeRequests[0]?.request.enforceableAfter).toBe(enforceable);
    expect(world.midnight.calls.registerClaim).toBe(1);
  });

  it("needs an Idempotency-Key to approve, and approves once however often the same key is sent", async () => {
    const requestId = await toDecision(world);
    expectProblem(
      await world.call(world.approver, "POST", `/api/inbox/${requestId}/approve`, APPROVAL),
      400,
      "idempotency-key-required",
    );
    expect(await count("loans")).toBe(0);

    const first = await approve(requestId, APPROVAL, "key-0001");
    const again = await approve(requestId, APPROVAL, "key-0001");
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.body).toBe(first.body);
    expect(again.headers["idempotent-replay"]).toBe("true");
    expect(await count("loans")).toBe(1);
    // Another key is another request: the case is decided already.
    expectProblem(await approve(requestId, APPROVAL, "key-0002"), 409, "conflict");
    // The same key on another action is refused.
    expectProblem(
      await world.call(
        world.approver,
        "POST",
        `/api/inbox/${requestId}/decline`,
        { reason: "no" },
        { "idempotency-key": "key-0001" },
      ),
      422,
      "idempotency-key-reused",
    );
    expect(await count("loans")).toBe(1);
  });

  it("approve_refuses_beyond_lifetime_cap", async () => {
    const requestId = await toDecision(world);
    // A year's tenor: the claim, which must outlive the pledge, would outlast the registry's limit.
    for (const [tenorDays, key] of [
      [365, "cap-key-1"],
      [340, "cap-key-2"],
    ] as const) {
      const refused = await approve(requestId, { ...APPROVAL, tenorDays }, key);
      const problem = expectProblem(refused, 409, "conflict");
      expect(problem.detail).toMatch(/one-year limit/);
    }
    // More than a year is not a tenor at all.
    expectProblem(
      await approve(requestId, { ...APPROVAL, tenorDays: 366 }, "cap-key-3"),
      400,
      "validation-error",
    );
    expect(await count("loans")).toBe(0);
    expect(world.midnight.calls.registerClaim).toBe(0);
    // The request still waits, and a tenor that fits is accepted.
    expect((await get<Inbox>("/api/inbox")).items[0]?.status).toBe("awaiting_decision");
    expect((await approve(requestId, { ...APPROVAL, tenorDays: 180 }, "cap-key-4")).statusCode).toBe(200);
  });

  it("refuses an approval that is not a loan: a rounded amount, another currency, an unknown field", async () => {
    const requestId = await toDecision(world);
    for (const bad of [
      { ...APPROVAL, amount: 250000 },
      { ...APPROVAL, amount: "250000.5" },
      { ...APPROVAL, amount: "0" },
      { ...APPROVAL, currency: "XXX" },
      { ...APPROVAL, tenorDays: 0 },
      { ...APPROVAL, clientRef: "" },
      { ...APPROVAL, collateral: "none" },
      { ...APPROVAL, enforceableAfter: "2020-01-01T00:00:00.000Z" },
      { ...APPROVAL, skipChecks: true },
    ])
      expectProblem(await approve(requestId, bad, "bad-key-1"), 400, "validation-error");
    expect(await count("loans")).toBe(0);
  });

  it("follows the saga to 'pledge confirmed', and shows no secret on the way", async () => {
    const requestId = await toDecision(world);
    const { sagaId } = (await approve(requestId)).json<{ sagaId: string }>();
    const seen: string[] = [];
    const saga = async () => {
      const response = await world.call(world.officer, "GET", `/api/sagas/${sagaId}`);
      expect(response.statusCode).toBe(200);
      seen.push(response.body);
      return response.json<SagaView>();
    };

    expect(await saga()).toMatchObject({
      state: "running",
      step: 5,
      collateral: "claim_and_pledge",
      pledge: null,
    });
    expect((await get<Inbox>("/api/inbox")).items[0]).toMatchObject({ status: "in_progress", sagaId });

    await world.runner.runDue();
    const sent = await saga();
    expect(sent).toMatchObject({ state: "running", step: 9 });
    expect(sent.pledge).toMatchObject({ status: "submitted", confirmations: { have: 0, need: 3 } });
    expect(sent.pledge?.txHash).toBe(world.platform.built.get(lastBuilt(world))?.txHash);
    expect(sent.pledge?.validTo).toBeTruthy();

    world.chain.land(String(sent.pledge?.txHash), 1);
    world.clock.advance(31_000);
    await world.runner.runDue();
    expect((await saga()).pledge).toMatchObject({ status: "submitted", confirmations: { have: 1, need: 3 } });

    world.chain.land(String(sent.pledge?.txHash), 3);
    world.clock.advance(31_000);
    await world.runner.runDue();
    const done = await saga();
    expect(done).toMatchObject({ state: "completed", step: 11 });
    expect(done.pledge).toMatchObject({ status: "confirmed", confirmations: { have: 3, need: 3 } });
    expect((await get<Inbox>("/api/inbox")).items[0]?.status).toBe("financed");

    // What the browser was sent, at every step: no claim secret, no nonce, no key path, no pepper.
    const claim = (
      await database.pool.query<{ claim_secret: Buffer; nonce: Buffer | null; key: Buffer }>(
        "select claim_secret, nonce, key from claims",
      )
    ).rows[0];
    const key = (
      await database.pool.query<{ account_index: number; key_hash: string }>(
        "select account_index, key_hash from one_time_keys",
      )
    ).rows[0];
    seen.push((await world.call(world.officer, "GET", `/api/inbox/${requestId}/due-diligence`)).body);
    seen.push((await world.call(world.officer, "GET", "/api/portfolio")).body);
    seen.push((await world.call(world.officer, "GET", `/api/loans/${done.loanId}`)).body);
    seen.push((await world.call(world.officer, "GET", "/api/claims")).body);
    const text = seen.join("\n");
    for (const secret of [
      claim?.claim_secret.toString("hex"),
      claim?.nonce?.toString("hex"),
      claim?.key.toString("hex"),
      TEST_SECRETS.pepper,
      TEST_SECRETS.memberSecret,
      TEST_SECRETS.oneTimeRoot,
      TEST_SECRETS.walletSeed,
      BL_SALT.toString("hex"),
    ]) {
      expect(secret).toBeTruthy();
      expect(text).not.toContain(String(secret));
    }
    expect(key?.key_hash).toBeTruthy();
    expect(text).not.toMatch(/claimSecret|nonce|accountIndex|account_index|derivation|pepper|memberSecret/i);
  });

  it("no_amounts_sent_to_platform: a whole financing sends the platform public fields only", async () => {
    await bookedLoan(world);
    const calls = world.platform.received;
    expect(calls.map((call) => call.call)).toEqual(["requestPledgeTransaction", "postWitness"]);
    expect(Object.keys(calls[0]?.body as object).sort()).toEqual([
      "claimCommitment",
      "enforceableAfter",
      "lender",
      "reportHash",
    ]);
    expect(Object.keys(calls[1]?.body as object)).toEqual(["witness"]);
    // Everything the platform could have logged: its bodies, the IDs in its paths, the keys.
    const log = JSON.stringify(calls);
    for (const hidden of ["250000", APPROVAL.clientRef, "9.5 percent", "tenor", "USD", '"90"', ":90,"])
      expect(log).not.toContain(hidden);
  });

  it("declines with a reason that stays in the bank: the platform is told a code", async () => {
    const requestId = await toDecision(world);
    const reason = "The client is over their limit with us";
    const declined = await world.call(world.approver, "POST", `/api/inbox/${requestId}/decline`, { reason });

    expect(declined.statusCode).toBe(204);
    expect(world.platform.declines).toHaveLength(1);
    expect(world.platform.declines[0]?.reasonCode).toBe("declined");
    expect(JSON.stringify(world.platform.received)).not.toContain("over their limit");
    expect((await get<Inbox>("/api/inbox")).items[0]?.status).toBe("declined");
    // The reason is on the bank's own record.
    const kept = await database.pool.query(
      "select 1 from saga_events where detail::text like '%over their limit%'",
    );
    expect(kept.rowCount).toBe(1);
    // Decided is decided.
    expectProblem(
      await world.call(world.approver, "POST", `/api/inbox/${requestId}/decline`, { reason }),
      409,
      "conflict",
    );
    expectProblem(await approve(requestId), 409, "conflict");
    expect(await count("loans")).toBe(0);
  });

  it("shows the loan in the portfolio with its amount, to the bank's own officers", async () => {
    const booked = await bookedLoan(world);

    const portfolio = await get<{ items: Record<string, unknown>[] }>("/api/portfolio");
    expect(portfolio.items).toHaveLength(1);
    expect(portfolio.items[0]).toMatchObject({
      id: booked.loanId,
      clientRef: APPROVAL.clientRef,
      collateral: "claim_and_pledge",
      titleId: TITLE_ID,
      titleState: "pledged",
      amount: "250000.00",
      currency: "USD",
      tenorDays: 90,
      state: "active",
      claimState: "live",
    });

    const detail = await get<{
      sagaId: string;
      timeline: { kind: string; tx: { chain: string; hash: string } | null }[];
      chainTime: string | null;
      enforcement: unknown;
    }>(`/api/loans/${booked.loanId}`);
    expect(detail.sagaId).toBe(booked.sagaId);
    expect(detail.timeline.map((event) => event.kind)).toEqual(["approved", "claim_registered", "pledged"]);
    expect(detail.timeline[2]?.tx?.chain).toBe("cardano");
    expect(detail.chainTime).toBeTruthy();
    expect(detail.enforcement).toBeNull();

    const claims = await get<{ items: Record<string, unknown>[] }>("/api/claims");
    expect(claims.items).toHaveLength(1);
    expect(claims.items[0]).toMatchObject({
      loanId: booked.loanId,
      state: "live",
      pledgeHeld: true,
      lastRenewedAt: null,
    });
    expect(Object.keys(claims.items[0] ?? {}).sort()).toEqual([
      "expiresAt",
      "exporter",
      "id",
      "lastRenewedAt",
      "lifetimeCapAt",
      "loanId",
      "pledgeHeld",
      "registeredAt",
      "state",
      "titleId",
    ]);
  });

  it("does not fail an invoice request for the holder, the bill salt or a report it was not given", async () => {
    world.platform.titlesByBill.set(normaliseBlNumber(BL_NUMBER), TITLE_ID);
    world.platform.feed.push({
      id: "evt-invoice-console",
      type: "financing_request.received",
      request: {
        id: "3b1f0c2e-5a4d-4c6b-8e7f-9a0b1c2d3e4f",
        instrument: "invoice",
        carrierCode: CARRIER_CODE,
        blNumber: BL_NUMBER,
        invoice: { documentId: "9c0d2b4a-6c8e-4f1a-8d3f-5c1e8a2b4e6f", sha256: "1c".repeat(32) },
        createdAt: "2027-01-12T09:00:00.000Z",
      },
    });
    await world.runner.pollIntake();
    await world.runner.runDue();

    const inbox = await get<Inbox>("/api/inbox");
    expect(inbox.items[0]).toMatchObject({
      kind: "invoice_finance",
      titleId: null,
      status: "awaiting_decision",
    });
    const report = await get<Diligence>(`/api/inbox/${inbox.items[0]!.id}/due-diligence`);
    expect(report.checks.map((check) => [check.id, check.result])).toEqual([
      ["title_found_by_lookup", "pass"],
      ["title_active", "pass"],
      ["carrier_registered", "pass"],
    ]);
    expect(report.registry.result).toBe("free");
  });

  it("checks one shipment without storing or logging its bill number", async () => {
    const check = (body: Record<string, unknown>) =>
      world.call(world.officer, "POST", "/api/shipments/check", body);

    const free = await check({ carrierCode: CARRIER_CODE, blNumber: BL_NUMBER });
    expect(free.statusCode).toBe(200);
    expect(free.json()).toMatchObject({ carrierRegistered: true, registry: { result: "free" }, title: null });

    // A carrier the registry does not know: there is nothing to look up.
    const unknown = await check({ carrierCode: "NOPE", blNumber: BL_NUMBER });
    expect(unknown.json()).toMatchObject({
      carrierRegistered: false,
      registry: { result: "unknown" },
      title: null,
    });

    await bookedLoan(world);
    world.platform.titlesByBill.set(normaliseBlNumber(BL_NUMBER), TITLE_ID);
    const financed = await check({ carrierCode: CARRIER_CODE, blNumber: BL_NUMBER });
    expect(financed.json()).toMatchObject({
      carrierRegistered: true,
      registry: { result: "already_financed" },
      title: { titleId: TITLE_ID, state: "pledged" },
    });
    expect(Object.keys(financed.json<{ registry: object }>().registry).sort()).toEqual([
      "checkedAt",
      "result",
    ]);

    // The bill number is in no log line and in no audit row.
    expect(world.node.logs.text).not.toContain(BL_NUMBER);
    const audited = await database.pool.query("select 1 from audit_log where detail::text like $1", [
      `%${BL_NUMBER}%`,
    ]);
    expect(audited.rowCount).toBe(0);
  });
});
