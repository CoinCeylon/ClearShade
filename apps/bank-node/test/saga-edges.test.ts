import { beforeAll, beforeEach, expect, it, vi } from "vitest";

import { createAudit } from "../src/audit.js";
import { refKey } from "../src/chain/reader.js";
import { createScrubber } from "../src/scrubber.js";
import { approveLoan, type LoanApproval } from "../src/saga/steps/04-approval.js";
import { applyTransition, lockSaga, SagaVersionConflict } from "../src/saga/store.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { encodeTx, pledgeFixture, SPONSOR_REF } from "./pledge-fixture.js";
import { BL_NUMBER, CARRIER_CODE, REQUEST_ID, sagaWorld, type SagaWorld } from "./saga-world.js";
import { shipmentKey } from "@clearshade/shared";
import { TEST_SECRETS } from "./helpers.js";

// Each test here runs a whole case through the saga on a real database: up to two seconds on a
// laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** TEST VALUES: a loan as an officer would approve it. */
const LOAN: LoanApproval = {
  amount: "250000.00",
  currency: "USD",
  tenorDays: 90,
  collateralMethod: "claim_and_pledge",
  clientRef: "client-7",
};

describeWithDatabase("the saga at its edges", () => {
  const testDatabase = useTestDatabase("edges");
  let database: TestDatabase;
  let world: SagaWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
  });

  type SagaRow = {
    id: string;
    step: number;
    state: string;
    version: number;
    last_error: string | null;
    data: { refusal?: { code: string; reasons?: string[] } };
  };
  const saga = async (): Promise<SagaRow> => {
    const rows = await database.pool.query<SagaRow>("select * from sagas where financing_request_id = $1", [
      REQUEST_ID,
    ]);
    const [row] = rows.rows;
    if (!row) throw new Error("no saga");
    return row;
  };
  async function approved(method: LoanApproval["collateralMethod"] = "claim_and_pledge"): Promise<void> {
    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();
    await approveLoan(world.deps, (await saga()).id, { ...LOAN, collateralMethod: method });
  }
  async function toStep(step: number): Promise<SagaRow> {
    for (let turn = 0; turn < 12 && (await saga()).step !== step; turn += 1) await world.runner.runOne();
    const row = await saga();
    expect(row.step).toBe(step);
    return row;
  }

  it("is not blocked by a claim that has expired: the shipment is free again", async () => {
    // Another bank's claim on this very shipment, long expired by the time the request comes.
    const key = shipmentKey(
      Uint8Array.from(Buffer.from(TEST_SECRETS.pepper, "hex")),
      CARRIER_CODE,
      BL_NUMBER,
    );
    const now = await world.deps.midnight.reader.latestBlockTime();
    await world.midnight.rival.registerClaim({
      key,
      registeredAt: now,
      expiresAt: now + 7_200n,
      claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
    });
    expect((await world.deps.midnight.reader.checkShipment(key)).financed).toBe(true);
    world.midnight.simulated.clock.seconds += 86_400n;
    world.clock.advance(86_400_000);
    world.chain.tip += 86_400;
    expect((await world.deps.midnight.reader.checkShipment(key)).financed).toBe(false);

    await approved("claim_only");
    await world.runner.runDue();

    expect(await saga()).toMatchObject({ step: 11, state: "completed" });
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.coreBanking.paid.size).toBe(1);
  });

  it("refuses a transaction that spends an output the chain shows as already spent", async () => {
    await approved();
    await toStep(8);
    // The fee sponsor's input was spent by another transaction while the pledge was being built.
    const sponsor = world.chain.outputsByRef.get(refKey(SPONSOR_REF));
    if (!sponsor) throw new Error("no sponsor output");
    sponsor.spent = true;

    await world.runner.runOne();

    const row = await saga();
    expect(row.step).toBe(10);
    expect(row.data.refusal).toEqual({ code: "signing_policy", reasons: ["unknown_input"] });
    expect(world.platform.witnesses).toHaveLength(0);
  });

  it("does not sign when the stored transaction is no longer the one the policy accepted", async () => {
    await approved();
    const atNine = await toStep(9);
    // Someone with access to the database swaps the stored transaction for another one.
    const { model } = pledgeFixture();
    model.outputs.push({ address: `60${"99".repeat(28)}`, lovelace: 1_000_000n });
    await database.pool.query(
      "update sagas set data = jsonb_set(data, '{pledge,cbor}', to_jsonb($1::text)) where id = $2",
      [encodeTx(model), atNine.id],
    );
    const signatures = async () =>
      (await database.pool.query("select id from audit_log where action = 'one_time_key.sign'")).rows.length;
    const before = await signatures();

    await world.runner.runOne();

    expect(await saga()).toMatchObject({ step: 9, state: "alert", last_error: "stored_transaction_changed" });
    expect(world.platform.witnesses).toHaveLength(0);
    expect(await signatures()).toBe(before);
  });

  it("does not pay out when the claim is not on Midnight at the moment of disbursement", async () => {
    await approved("claim_only");
    await toStep(11);
    // The claim is gone before the money moves: released by hand, say.
    const claim = (
      await database.pool.query<{ key: Buffer; claim_secret: Buffer }>("select key, claim_secret from claims")
    ).rows[0];
    await world.midnight.bank.releaseClaim({
      key: Uint8Array.from(claim?.key ?? Buffer.alloc(32)),
      claimSecret: Uint8Array.from(claim?.claim_secret ?? Buffer.alloc(32)),
    });

    await world.runner.runOne();

    expect(await saga()).toMatchObject({
      step: 11,
      state: "alert",
      last_error: "claim_not_on_chain_at_disbursement",
    });
    expect(world.coreBanking.requests).toHaveLength(0);
  });

  it("refuses to write over a saga that another writer changed in between", async () => {
    world.financingRequest();
    await world.runner.pollIntake();
    const row = await saga();
    const audit = createAudit(database.db, createScrubber());
    const events = async () => (await database.pool.query("select id from saga_events")).rows.length;
    const before = await events();

    // Read once, then two writers: the second holds a version that is no longer the row's.
    const stale = await database.db.transaction((tx) => lockSaga(tx, row.id));
    if (!stale) throw new Error("no saga");
    await database.db.transaction((tx) =>
      applyTransition(tx, audit, stale, { to: "wait", seconds: 1 }, new Date()),
    );
    await expect(
      database.db.transaction((tx) =>
        applyTransition(tx, audit, stale, { to: "refuse", code: "declined" }, new Date()),
      ),
    ).rejects.toBeInstanceOf(SagaVersionConflict);

    // The second writer left nothing behind: no state, no event.
    expect(await saga()).toMatchObject({ state: "running", step: 2, version: row.version + 1 });
    expect(await events()).toBe(before + 1);
  });
});
