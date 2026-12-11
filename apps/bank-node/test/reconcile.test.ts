/*
 * The reconciliation job on a real database (#40): a sale that repaid a loan, the burn of what
 * it paid, renewal, the alerts and the one-run-at-a-time lock. The rules themselves are tested
 * as a table in reconcile-decide.test.ts.
 *
 * Everything outside the node is a fake (console-world.ts); only the database is real. A
 * renewal goes through the registry client to the contract simulator, as on a node (#27).
 * TEST VALUES ONLY: every key, secret and reference here is a fixed pattern written in a test file.
 */
import { MidnightNetworkError } from "@clearshade/midnight";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { refKey } from "../src/chain/reader.js";
import { tick } from "../src/console/flow.js";
import { MidnightNotReady } from "../src/midnight/client.js";
import { RENEW_EXTENSION_S, roundUpToWeekSeconds } from "../src/reconcile/decide.js";
import {
  RECONCILE_LOCK_KEY,
  runReconciliation,
  startReconcileJob,
  type RunResult,
} from "../src/reconcile/job.js";
import type { ReconcileDeps } from "../src/reconcile/snapshot.js";
import { bookedLoan, consoleWorld, lastBuilt, type Booked, type ConsoleWorld } from "./console-world.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { expectProblem } from "./helpers.js";
import { DEPOSIT_UNIT, slotAt, STRANGER_ADDRESS, TITLE_ID } from "./pledge-fixture.js";
import { TITLE_DATUM, titleOnChain } from "./saga-world.js";
import { witnessesOf } from "./tx.js";

// Each test here builds a whole node on its own database and runs a loan through it: up to a
// second on a laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TRUNCATE =
  "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor";
const DAY_S = 86_400n;
const DAY_MS = 86_400_000;
const LOCK_KEY = RECONCILE_LOCK_KEY.toString();

/** TEST VALUE: the importer's key hash. */
const BUYER = "b0".repeat(28);
/** TEST VALUE: the transaction of the purchase. */
const BUY_TX = "b7".repeat(32);
/** What the lender asked for, in the token's units: 250000.00. */
const PAID = 25_000_000n;

type Alerts = {
  items: {
    id: string;
    kind: string;
    type: string;
    severity: string;
    loanId: string | null;
    acknowledgedAt: string | null;
  }[];
  notices: { id: string; type: string; severity: string; loanId: string | null }[];
  lastRunAt: string | null;
};
type Summary = Extract<Extract<RunResult, { ran: true }>["summary"], { ok: true }>;

describeWithDatabase("the reconciliation job", () => {
  const testDatabase = useTestDatabase("reconcile");
  let database: TestDatabase;
  let world: ConsoleWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    await database.pool.query(TRUNCATE);
    world = await consoleWorld(database.db);
  });
  afterEach(async () => {
    await world.close();
  });

  const rows = async <T extends Record<string, unknown>>(sql: string) =>
    (await database.pool.query<T>(sql)).rows;
  const deps = (): ReconcileDeps => ({ console: world.console, ...world.console.reconcile });

  /** One run that must go through, and what it did. */
  const run = async (): Promise<Summary> => {
    const result = await runReconciliation(deps(), "timer");
    if (!result.ran || !result.summary.ok)
      throw new Error(`the run did not go through: ${JSON.stringify(result)}`);
    return result.summary;
  };
  const alerts = async (): Promise<Alerts> => {
    const response = await world.call(world.officer, "GET", "/api/alerts");
    expect(response.statusCode).toBe(200);
    return response.json<Alerts>();
  };

  /** The lender approves a swap listing of the pledged title, and the List lands. */
  async function listed(): Promise<void> {
    world.platform.listings.push({
      id: "lst-1",
      titleId: TITLE_ID,
      mode: "atomic_swap",
      buyer: BUYER,
      expiresAt: world.clock.now() + DAY_MS,
      price: 30_000_000,
    });
    const pending = await world.call(world.officer, "GET", "/api/listings/pending");
    const id = pending.json<{ items: { id: string }[] }>().items.at(-1)?.id ?? "";
    const approved = await world.call(world.approver, "POST", `/api/listings/${id}/approve`, {
      mode: "atomic_swap",
      lenderAmount: "250000.00",
    });
    expect(approved.statusCode).toBe(200);
    world.confirm(lastBuilt(world));
    await tick(world.console);
  }

  /** The Buy, as the chain shows it afterwards: the title is the buyer's, and the lender's key is paid. */
  function bought(booked: Booked): { ref: { txHash: string; outputIndex: number }; address: string } {
    world.chain.land(BUY_TX, 3);
    world.chain.setTitle(
      TITLE_ID,
      titleOnChain(
        { ...TITLE_DATUM, holder: BUYER, status: { kind: "Active" } },
        { txHash: BUY_TX, outputIndex: 0 },
      ),
    );
    const ref = { txHash: BUY_TX, outputIndex: 1 };
    const address = `60${booked.pledge.lender}`;
    world.chain.outputsByRef.set(refKey(ref), {
      ref,
      address,
      lovelace: 1_500_000n,
      assets: new Map([[DEPOSIT_UNIT, PAID]]),
      spent: false,
    });
    return { ref, address };
  }

  /** The claim of the one loan, as the database has it. */
  const claimRow = async () => {
    const [row] = await rows<{
      id: string;
      key: Buffer;
      status: string;
      expires_at: string;
      registered_at: string;
    }>("select id, key, status, expires_at, registered_at from claims");
    if (row === undefined) throw new Error("there is no claim");
    return row;
  };

  /** Moves both chains' time and the node's to `seconds` before the claim expires. */
  async function beforeExpiry(seconds: bigint): Promise<bigint> {
    const expiresAt = BigInt((await claimRow()).expires_at);
    const now = expiresAt - seconds;
    world.midnight.simulated.clock.seconds = now;
    world.clock.ms = Number(now) * 1000;
    world.chain.tip = slotAt(world.clock.ms);
    return expiresAt;
  }

  it("does nothing to a healthy loan, and records the run", async () => {
    const booked = await bookedLoan(world);
    const summary = await run();
    expect(summary).toMatchObject({
      loans: 1,
      unread: 0,
      renewed: 0,
      released: 0,
      repaid: 0,
      burnt: 0,
      failed: [],
    });
    expect(summary.alerts).toEqual({ raised: 0, resolved: 0, open: 0 });
    expect(await alerts()).toMatchObject({ items: [], notices: [] });
    expect((await alerts()).lastRunAt).not.toBeNull();
    expect((await claimRow()).status).toBe("registered");
    expect(await rows("select status from loans")).toEqual([{ status: "active" }]);
    expect(booked.loanId).toMatch(/^[0-9a-f-]{36}$/);
    // The summary holds counts and codes: nothing of the loan.
    const [stored] = await rows<{ summary: unknown; trigger: string }>(
      "select summary, trigger from reconciliation_runs",
    );
    expect(stored?.trigger).toBe("timer");
    expect(JSON.stringify(stored?.summary)).not.toMatch(/250000|client-7|9\.5 percent/);
  });

  it("marks_loan_repaid_after_buy_and_releases_claim", async () => {
    const booked = await bookedLoan(world);
    await listed();
    const payment = bought(booked);
    const released = world.midnight.calls.releaseClaim;
    const before = world.platform.received.length;

    // One run closes the loan, gives the claim up through the guard, and burns what the sale
    // paid, where it was paid, with the loan's one-time key.
    const summary = await run();
    expect(summary).toMatchObject({ repaid: 1, released: 1, burnt: 1, failed: [] });
    expect(await rows("select status, outstanding from loans")).toEqual([
      { status: "repaid", outstanding: "0.00" },
    ]);
    expect(await rows("select state from listings")).toEqual([{ state: "sold" }]);
    expect((await claimRow()).status).toBe("released");
    expect(world.midnight.calls.releaseClaim).toBe(released + 1);
    expect(await world.deps.midnight.reader.readClaim((await claimRow()).key)).toBeNull();
    const audit = await rows<{ action: string }>(
      "select action from audit_log where actor = 'system' and action in ('loan.repaid', 'claim.released') order by id",
    );
    expect(audit.map((row) => row.action)).toEqual(["loan.repaid", "claim.released"]);

    expect(world.platform.received.slice(before).map((call) => call.call)).toEqual([
      "requestTusdBurnTransaction",
      "postWitness",
    ]);
    expect(world.platform.received[before]?.body).toEqual({ holder: booked.pledge.lender });
    expect(witnessesOf(world.platform.witnesses.at(-1)?.witness ?? "")).toHaveLength(1);
    expect(await rows("select kind, status from chain_txs where kind = 'tusd_burn'")).toEqual([
      { kind: "tusd_burn", status: "submitted" },
    ]);

    // Nothing more while the burn is on its way, and nothing once it has landed.
    expect(await run()).toMatchObject({ repaid: 0, released: 0, burnt: 0, failed: [] });
    world.confirm(lastBuilt(world));
    const spent = world.chain.outputsByRef.get(refKey(payment.ref));
    if (spent) spent.spent = true;
    await tick(world.console);
    expect(await rows("select status from chain_txs where kind = 'tusd_burn'")).toEqual([
      { status: "confirmed" },
    ]);
    expect(await run()).toMatchObject({ loans: 0, repaid: 0, released: 0, burnt: 0, failed: [] });
    expect(await alerts()).toMatchObject({ items: [], notices: [] });
  });

  it("burn_tx_checked_by_signing_policy", async () => {
    const booked = await bookedLoan(world);
    await listed();
    bought(booked);

    // The platform builds a burn that also pays ADA to somebody else: not signed. The loan is
    // closed and its claim given up all the same; the burn is tried again by the next run.
    const witnesses = world.platform.witnesses.length;
    world.platform.tamper = (model) => {
      model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n });
    };
    const refused = await run();
    expect(refused).toMatchObject({ repaid: 1, released: 1, burnt: 0 });
    expect(refused.failed).toHaveLength(1);
    expect(refused.failed[0]).toMatch(/^burn:/);
    expect(world.platform.witnesses).toHaveLength(witnesses);

    // A burn of fewer tokens than the key holds is not signed either.
    world.platform.tamper = (model) => {
      model.mint = new Map([[DEPOSIT_UNIT, -(PAID - 1n)]]);
    };
    expect((await run()).failed[0]).toMatch(/^burn:/);
    expect(world.platform.witnesses).toHaveLength(witnesses);

    // The honest one is.
    world.platform.tamper = undefined;
    expect(await run()).toMatchObject({ burnt: 1, failed: [] });
    expect(world.platform.witnesses).toHaveLength(witnesses + 1);
  });

  it("run_is_idempotent", async () => {
    const booked = await bookedLoan(world);
    await listed();
    bought(booked);
    const first = await run();
    expect(first).toMatchObject({ repaid: 1, released: 1 });
    await run();
    const state = async () => ({
      loans: await rows("select status from loans"),
      claims: await rows("select status from claims"),
      txs: await rows("select kind, status from chain_txs order by created_at"),
      alerts: await rows("select type, status from alerts"),
      releases: world.midnight.calls.releaseClaim,
      built: world.platform.built.size,
    });
    const settled = await state();
    for (let again = 0; again < 3; again += 1)
      expect(await run()).toMatchObject({ renewed: 0, repaid: 0, released: 0, burnt: 0, failed: [] });
    expect(await state()).toEqual(settled);
  });

  /** The claim's expiry as the registry itself shows it. */
  const onRegistry = async () =>
    (await world.deps.midnight.reader.readClaim((await claimRow()).key))?.expiresAt;

  /** The audit rows of the renewals of one claim. The audit log is never emptied between tests. */
  const renewals = (claimId: string) =>
    rows<{ actor: string; detail: Record<string, unknown> }>(
      `select actor, detail from audit_log where action = 'claim.renewed' and subject = '${claimId}' order by id`,
    );
  /** The live alerts about a renewal that did not happen. Past the enforcement date there is another notice. */
  const renewalAlerts = async () =>
    (await alerts()).notices.filter((notice) => notice.type === "renewal_failed");

  it("renews a claim that expires within 14 days under a live pledge, and the console shows the new expiry", async () => {
    await bookedLoan(world);
    const claim = await claimRow();
    const expiresAt = await beforeExpiry(15n * DAY_S);

    // Fifteen days to go: not yet.
    expect(await run()).toMatchObject({ renewed: 0, failed: [] });
    expect(world.midnight.calls.renewClaim).toBe(0);

    // Thirteen days to go: renewed by 30 days, rounded up to a week, with the renewClaim circuit.
    await beforeExpiry(13n * DAY_S);
    const wanted = roundUpToWeekSeconds(expiresAt + RENEW_EXTENSION_S);
    expect(await run()).toMatchObject({ renewed: 1, failed: [] });
    expect(world.midnight.calls.renewClaim).toBe(1);
    expect(wanted % (7n * DAY_S)).toBe(0n);
    expect(await onRegistry()).toBe(wanted);
    expect((await claimRow()).expires_at).toBe(wanted.toString());

    const shown = await world.call(world.officer, "GET", "/api/claims");
    const [item] = shown.json<{ items: { id: string; expiresAt: string; lastRenewedAt: string | null }[] }>()
      .items;
    expect(item).toMatchObject({ id: claim.id, expiresAt: new Date(Number(wanted) * 1000).toISOString() });
    expect(item?.lastRenewedAt).not.toBeNull();
    const audit = await renewals(claim.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor).toBe("system");
    expect(Object.keys(audit[0]?.detail ?? {}).sort()).toEqual(["loanId", "midnightTx"]);

    // The same hour again: nothing more to renew, and no alert about it.
    expect(await run()).toMatchObject({ renewed: 0, failed: [] });
    expect(world.midnight.calls.renewClaim).toBe(1);
    expect(await renewalAlerts()).toEqual([]);
  });

  it("raises a critical alert when a renewal is due and does not go through, and clears it when the next run renews", async () => {
    const booked = await bookedLoan(world);
    const expiresAt = await beforeExpiry(13n * DAY_S);

    // The wallet is still syncing: the registry client throws before anything is sent.
    world.midnight.failures.renewClaim.push(new MidnightNotReady("syncing"));
    const summary = await run();
    expect(summary.renewed).toBe(0);
    expect(summary.failed).toEqual(["renew:midnight:wallet_not_ready"]);
    expect(await renewalAlerts()).toEqual([
      expect.objectContaining({ severity: "critical", loanId: booked.loanId }),
    ]);
    // The claim is as it was: the job never registers one again and never changes its own record first.
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(await onRegistry()).toBe(expiresAt);
    expect((await claimRow()).expires_at).toBe(expiresAt.toString());

    expect(await run()).toMatchObject({ renewed: 1, failed: [] });
    expect(await renewalAlerts()).toEqual([]);
    expect(await rows("select type, status from alerts where type = 'renewal_failed'")).toEqual([
      { type: "renewal_failed", status: "resolved" },
    ]);
  });

  it("raises the alert on a node that was given no way to renew", async () => {
    await bookedLoan(world);
    await beforeExpiry(13n * DAY_S);
    world.console.reconcile = {};
    expect((await run()).failed).toEqual(["renew:renewal_not_available"]);
    expect(await renewalAlerts()).toHaveLength(1);
    expect(world.midnight.calls.renewClaim).toBe(0);
  });

  it("records a renewal whose outcome it did not see, once the registry shows it", async () => {
    await bookedLoan(world);
    const expiresAt = await beforeExpiry(13n * DAY_S);
    const wanted = roundUpToWeekSeconds(expiresAt + RENEW_EXTENSION_S);
    // The transaction lands, and the connection drops before the node hears of it.
    const real = world.console.reconcile?.renewClaim;
    world.console.reconcile = {
      renewClaim: async (input) => {
        await real?.(input);
        throw new MidnightNetworkError(
          "renewClaim: the transaction was sent and its outcome is not known",
          true,
        );
      },
    };

    expect(await run()).toMatchObject({ renewed: 1, failed: [] });
    expect((await claimRow()).expires_at).toBe(wanted.toString());
    const audit = await renewals((await claimRow()).id);
    expect(audit).toHaveLength(1);
    expect(Object.keys(audit[0]?.detail ?? {}).sort()).toEqual(["loanId", "seenOnChain"]);
    expect(await renewalAlerts()).toEqual([]);

    // A failure with nothing on the registry is a failure.
    world.console.reconcile = { renewClaim: () => Promise.reject(new Error("boom")) };
    await beforeExpiry(13n * DAY_S);
    expect((await run()).failed).toHaveLength(1);
    expect((await claimRow()).expires_at).toBe(wanted.toString());
  });

  it("alerts_deduplicated_and_auto_resolved", async () => {
    const booked = await bookedLoan(world);
    const pledged = world.chain.titles.get(TITLE_ID);
    if (pledged === undefined || pledged === "not_a_title") throw new Error("the title is not on the chain");

    // The pledge is gone from the chain and nothing paid the bank: the loan is active without it.
    world.chain.setTitle(TITLE_ID, titleOnChain(TITLE_DATUM, { txHash: "c4".repeat(32), outputIndex: 0 }));
    expect((await run()).alerts).toEqual({ raised: 1, resolved: 0, open: 1 });
    expect((await run()).alerts).toEqual({ raised: 0, resolved: 0, open: 1 });
    expect((await run()).alerts).toEqual({ raised: 0, resolved: 0, open: 1 });
    expect(await rows("select type, status, severity from alerts")).toEqual([
      { type: "pledge_missing", status: "open", severity: "critical" },
    ]);
    const [first] = await rows<{ first_seen: Date; last_seen: Date }>(
      "select first_seen, last_seen from alerts",
    );
    expect(first?.last_seen.getTime()).toBeGreaterThanOrEqual(first?.first_seen.getTime() ?? Infinity);

    // The console sees it once, under its own name for it, and an officer acknowledges it.
    const shown = await alerts();
    expect(shown.items).toEqual([
      expect.objectContaining({
        kind: "pledge_missing",
        type: "pledge_missing",
        loanId: booked.loanId,
        acknowledgedAt: null,
      }),
    ]);
    const id = shown.items[0]?.id ?? "";
    expect((await world.call(world.officer, "POST", `/api/alerts/${id}/ack`)).statusCode).toBe(204);
    expect((await world.call(world.officer, "POST", `/api/alerts/${id}/ack`)).statusCode).toBe(204);
    expect((await alerts()).items[0]?.acknowledgedAt).not.toBeNull();
    // Acknowledged is not resolved: the next run keeps the one row.
    expect((await run()).alerts).toEqual({ raised: 0, resolved: 0, open: 1 });
    expect(await rows("select status from alerts")).toEqual([{ status: "acknowledged" }]);

    // The pledge is back: the alert resolves itself, and a new occurrence is a new alert.
    world.chain.setTitle(TITLE_ID, pledged);
    expect((await run()).alerts).toEqual({ raised: 0, resolved: 1, open: 0 });
    expect(await alerts()).toMatchObject({ items: [] });
    expectProblem(await world.call(world.officer, "POST", `/api/alerts/${id}/ack`), 404, "not-found");
    world.chain.setTitle(TITLE_ID, titleOnChain(TITLE_DATUM, { txHash: "c5".repeat(32), outputIndex: 0 }));
    expect((await run()).alerts).toEqual({ raised: 1, resolved: 0, open: 1 });
    expect(await rows("select status from alerts order by first_seen, status")).toHaveLength(2);
  });

  it("only_one_run_at_a_time", async () => {
    await bookedLoan(world);
    // Another run holds the lock: a second node process, here another connection.
    const other = await database.pool.connect();
    try {
      await other.query(`select pg_advisory_lock(${LOCK_KEY})`);
      expect(await runReconciliation(deps(), "timer")).toEqual({ ran: false });
      expectProblem(await world.call(world.approver, "POST", "/api/reconcile"), 409, "conflict");
      expect(await rows("select id from reconciliation_runs")).toEqual([]);
    } finally {
      await other.query(`select pg_advisory_unlock(${LOCK_KEY})`);
      other.release();
    }
    // Free again: an approver's run goes through, and an officer may not start one.
    const ran = await world.call(world.approver, "POST", "/api/reconcile");
    expect(ran.statusCode).toBe(200);
    expect(ran.json()).toMatchObject({ ok: true, renewed: 0, released: 0, repaid: 0, burnt: 0, failed: [] });
    expectProblem(await world.call(world.officer, "POST", "/api/reconcile"), 403, "forbidden");
    expect(await rows("select trigger from reconciliation_runs")).toEqual([{ trigger: "officer" }]);

    // Two at once in one process: one runs, the other steps aside.
    const both = await Promise.all([runReconciliation(deps(), "timer"), runReconciliation(deps(), "timer")]);
    expect(both.filter((result) => result.ran)).toHaveLength(1);
  });

  it("shows a sale within seconds: an event of the feed the saga does not act on asks for a run", async () => {
    const booked = await bookedLoan(world);
    await listed();
    bought(booked);

    const seen: string[] = [];
    const job = startReconcileJob(deps(), { kickDelayMs: 10 });
    world.deps.onEvent = (type) => {
      seen.push(type);
      job.kick();
    };
    try {
      // A financing request is the saga's own business; anything else is passed on.
      world.financingRequest({ id: "6f1d2c3b-4a59-4e78-8b9a-0c1d2e3f4a5b", eventId: "evt-own" });
      world.platform.feed.push({ id: "evt-sale", type: "title.transferred" });
      await world.runner.pollIntake();
      expect(seen).toEqual(["title.transferred"]);
      // The run the event asked for, once it has finished.
      await vi.waitFor(
        async () =>
          expect(await rows("select trigger from reconciliation_runs where finished_at is not null")).toEqual(
            [{ trigger: "event" }],
          ),
        { timeout: 20_000, interval: 50 },
      );
      expect(await rows("select status from loans order by status")).toContainEqual({ status: "repaid" });
      expect((await claimRow()).status).toBe("released");
      // The same event is not delivered twice: the cursor moved past it.
      await world.runner.pollIntake();
      expect(seen).toHaveLength(1);
    } finally {
      await job.stop();
    }
  });

  it("runs on a timer of ten minutes with a tenth of jitter, and soon after an event", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const count = async () => (await rows("select id from reconciliation_runs")).length;
      // random() = 1 gives the longest wait: 11 minutes.
      const job = startReconcileJob(deps(), { random: () => 1, kickDelayMs: 2_000 });
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 59_000);
      await job.stop();
      expect(await count()).toBe(0);

      const early = startReconcileJob(deps(), { random: () => 0, kickDelayMs: 2_000 });
      // random() = 0 gives the shortest: 9 minutes.
      vi.advanceTimersByTime(9 * 60_000);
      await vi.waitFor(async () => expect(await count()).toBe(1), { timeout: 20_000 });
      // An event asks for a run soon; asked three times, it runs once.
      early.kick();
      early.kick();
      early.kick();
      vi.advanceTimersByTime(2_000);
      await vi.waitFor(async () => expect(await count()).toBe(2), { timeout: 20_000 });
      await early.stop();
      expect(await rows("select trigger from reconciliation_runs order by started_at, trigger")).toHaveLength(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
