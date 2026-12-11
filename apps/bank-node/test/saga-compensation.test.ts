import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { ProofServerUnavailable } from "@clearshade/midnight";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { COMPENSATION_MARGIN_SLOTS, compensationAllowed } from "../src/saga/compensation.js";
import { ReleaseRefused, type ClaimToRelease } from "../src/policy/release-guard.js";
import { recover } from "../src/saga/recovery.js";
import { approveLoan, type LoanApproval } from "../src/saga/steps/04-approval.js";
import type { SignedTx } from "../src/saga/types.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { STRANGER_ADDRESS, TITLE_ID, TITLE_REF, type TxModel } from "./pledge-fixture.js";
import { REQUEST_ID, sagaWorld, TITLE_DATUM, titleOnChain, type SagaWorld } from "./saga-world.js";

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

describeWithDatabase("compensation, recovery and the release guard", () => {
  const testDatabase = useTestDatabase("comp");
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
    data: {
      refusal?: { code: string; reasons?: string[] };
      signed?: SignedTx[];
      oneTimeKey?: { keyHash: string; accountIndex: number };
      witnessSent?: boolean;
    };
    last_error: string | null;
  };
  const saga = async (): Promise<SagaRow> => {
    const rows = await database.pool.query<SagaRow>("select * from sagas where financing_request_id = $1", [
      REQUEST_ID,
    ]);
    const [row] = rows.rows;
    if (!row) throw new Error("no saga");
    return row;
  };
  const events = async () =>
    (
      await database.pool.query<{ to_state: string; detail: Record<string, unknown> }>(
        "select to_state, detail from saga_events order by id",
      )
    ).rows;
  const claimRow = async () => {
    const rows = await database.pool.query<{ status: string; key: Buffer; claim_secret: Buffer }>(
      "select status, key, claim_secret from claims",
    );
    const [row] = rows.rows;
    if (!row) throw new Error("no claim");
    return row;
  };
  const loanStatus = async () =>
    (await database.pool.query<{ status: string }>("select status from loans")).rows[0]?.status;
  /** Whether Midnight shows a live claim on this loan's shipment. */
  const claimIsLive = async () =>
    (await world.deps.midnight.reader.checkShipment(Uint8Array.from((await claimRow()).key))).financed;

  async function approved(method: LoanApproval["collateralMethod"] = "claim_and_pledge"): Promise<void> {
    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();
    await approveLoan(world.deps, (await saga()).id, { ...LOAN, collateralMethod: method });
  }
  /** Runs single steps until the saga is at `step`. */
  async function toStep(step: number): Promise<SagaRow> {
    for (let turn = 0; turn < 12 && (await saga()).step !== step; turn += 1) await world.runner.runOne();
    const row = await saga();
    expect(row.step).toBe(step);
    return row;
  }
  async function later(seconds = 31): Promise<SagaRow> {
    world.clock.advance(seconds * 1000);
    await world.runner.runDue();
    return saga();
  }
  const signedTx = async (): Promise<SignedTx> => {
    const tx = (await saga()).data.signed?.at(-1);
    if (!tx) throw new Error("the saga signed nothing");
    return tx;
  };
  /** A platform that takes the witness and never submits: the transaction does not land. */
  const neverSubmits = () => {
    world.platform.onWitness = undefined;
  };

  /* -------------------------------------------------------------------------------------------- */

  it("no_compensation_inside_validity_window", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    expect((await saga()).step).toBe(9);

    // An hour passes on the node's own clock. The chain's tip has not reached the bound.
    world.chain.tip = tx.ttlSlot - 1;
    for (let round = 0; round < 5; round += 1) await later(720);
    expect(await saga()).toMatchObject({ step: 9, state: "running" });
    expect(world.midnight.calls.releaseClaim).toBe(0);

    // The tip reaches the bound: the saga turns to compensation, and waits out the margin.
    world.chain.tip = tx.ttlSlot;
    await later();
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS;
    for (let round = 0; round < 3; round += 1) await later();
    expect(await saga()).toMatchObject({ step: 10, state: "running" });
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await claimIsLive()).toBe(true);
    expect((await events()).at(-1)?.detail).toMatchObject({ kind: "wait", waiting: "validity_window" });
  });

  it("judges the window by the chain's tip, never by the node's clock", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    // The node's clock runs a day fast. The chain has not moved.
    world.clock.advance(86_400_000);
    await world.runner.runDue();
    for (let round = 0; round < 3; round += 1) await later();
    expect(world.chain.tip).toBeLessThan(tx.ttlSlot);
    expect(await saga()).toMatchObject({ step: 9, state: "running" });
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await claimIsLive()).toBe(true);
  });

  it("no_compensation_when_pledge_landed", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    // The tip passes the bound with the transaction nowhere to be seen...
    world.chain.tip = tx.ttlSlot + 5;
    await later();
    expect((await saga()).step).toBe(10);
    // ...and then the chain shows it after all, in a block made before the bound.
    world.chain.land(tx.txHash, 1);
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 50;
    await later();
    expect(await saga()).toMatchObject({ step: 9, state: "running" });
    expect(world.midnight.calls.releaseClaim).toBe(0);

    world.chain.land(tx.txHash, 3);
    expect(await later()).toMatchObject({ step: 11, state: "completed" });
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await claimIsLive()).toBe(true);
    expect(world.coreBanking.paid.size).toBe(1);
  });

  it("compensate_when_window_passed_and_title_unspent", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    expect(await claimIsLive()).toBe(true);

    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 1;
    await later();
    const done = await later();

    expect(done).toMatchObject({ step: 10, state: "compensated" });
    expect(done.data.refusal).toEqual({ code: "pledge_not_confirmed" });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
    expect((await claimRow()).status).toBe("released");
    expect(await loanStatus()).toBe("refused");
    expect(world.coreBanking.requests).toHaveLength(0);
    expect(world.platform.declines.map((decline) => decline.reasonCode)).toEqual(["declined"]);
    // The title was never touched.
    expect((await world.chain.titleByToken(TITLE_ID))?.ref).toEqual(TITLE_REF);
    expect((await events()).at(-1)).toMatchObject({
      to_state: "compensated:10",
      detail: { compensated: "pledge_not_confirmed" },
    });
  });

  it("compensate_when_title_spent_by_other_tx", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    // The holder moved the title in another transaction: ours can never spend that output.
    world.chain.setTitle(
      TITLE_ID,
      titleOnChain({ ...TITLE_DATUM, holder: "0b".repeat(28) }, { txHash: "77".repeat(32), outputIndex: 0 }),
    );
    expect((await world.chain.outputs([TITLE_REF]))[0]?.spent).toBe(true);

    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 1;
    await later();
    expect(await later()).toMatchObject({ step: 10, state: "compensated" });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
  });

  it("stops and tells a person when the chain does not know the title output at all", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    world.chain.outputsByRef.clear();
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 1;
    await later();
    const row = await later();
    expect(row).toMatchObject({ step: 10, state: "alert", last_error: "title_output_unknown" });
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await claimIsLive()).toBe(true);
    expect(world.log.find((line) => line.level === "error")?.message).toBe("saga needs an operator");
  });

  it("compensate_after_refusing_to_sign", async () => {
    // The platform adds a payment to someone else.
    world.platform.tamper = (model: TxModel) => {
      model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 5_000_000n });
    };
    const signaturesOnRecord = async () =>
      (await database.pool.query("select id from audit_log where action = 'one_time_key.sign'")).rows.length;
    const before = await signaturesOnRecord();
    await approved();
    await world.runner.runDue();

    const done = await saga();
    // Nothing was signed, so nothing can land: the claim is given up at once, with no waiting.
    expect(done).toMatchObject({ step: 10, state: "compensated" });
    expect(done.data.refusal).toEqual({ code: "signing_policy", reasons: ["extra_payment_output"] });
    expect(done.data.signed).toBeUndefined();
    expect(world.platform.witnesses).toHaveLength(0);
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
    expect(await loanStatus()).toBe("refused");
    // The key never signed: no signature is on record.
    expect(await signaturesOnRecord()).toBe(before);
    // The reasons are in the saga's events, for the console.
    expect(
      (await events()).find((event) => event.detail.refused === "signing_policy")?.detail.reasons,
    ).toEqual(["extra_payment_output"]);
  });

  it.each<[string, (model: TxModel) => void, string[]]>([
    ["a mint", (model) => (model.mint = new Map([["f0".repeat(28) + "aa", 1n]])), ["mint_present"]],
    ["no upper bound", (model) => (model.ttl = undefined), ["missing_upper_bound"]],
    ["a long window", (model) => (model.ttl = (model.ttl ?? 0) + 3600), ["validity_too_long"]],
    ["mainnet", (model) => (model.networkId = 1), ["wrong_network"]],
    [
      "another signer",
      (model) => (model.requiredSigners = [model.requiredSigners[0] ?? "", "0d".repeat(28)]),
      ["wrong_required_signers"],
    ],
    [
      "a datum for another lender",
      (model) =>
        (model.outputs[0] = {
          ...model.outputs[0],
          address: model.outputs[0]?.address ?? "",
          lovelace: 2_000_000n,
          datum: "d87980",
        }),
      ["datum_unreadable"],
    ],
    [
      "something that is not a transaction",
      (model) => (model.extraBody = new Map([[30, 1]])),
      ["undecodable"],
    ],
  ])("records the signing policy's reasons in the saga's events: %s", async (_what, tamper, reasons) => {
    world.platform.tamper = tamper;
    await approved();
    await world.runner.runDue();
    const done = await saga();
    expect(done.state).toBe("compensated");
    expect(done.data.refusal).toEqual({ code: "signing_policy", reasons });
    expect(
      (await events()).find((event) => event.detail.refused === "signing_policy")?.detail.reasons,
    ).toEqual(reasons);
    expect(world.platform.witnesses).toHaveLength(0);
    expect(await claimIsLive()).toBe(false);
  });

  it("compensates at once when the platform refuses to build the pledge", async () => {
    const { PlatformProblem } = await import("../src/platform/client.js");
    world.platform.failNext.requestPledgeTransaction = new PlatformProblem(409, {
      title: "The title is not Active",
    });
    await approved();
    await world.runner.runDue();
    const done = await saga();
    expect(done).toMatchObject({ step: 10, state: "compensated" });
    expect(done.data.refusal).toEqual({ code: "pledge_request_refused" });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
  });

  it("tries the release again when the proof server is down, then tells a person", async () => {
    world.platform.tamper = (model) => {
      model.mint = new Map([["f0".repeat(28) + "aa", 1n]]);
    };
    const down = () => new ProofServerUnavailable("proof_server_unavailable", "no answer");
    world.midnight.failures.releaseClaim.push(down(), down(), down(), down(), down(), down());
    await approved();
    await world.runner.runDue();
    for (let round = 0; round < 6; round += 1) await later(400);

    const row = await saga();
    expect(row).toMatchObject({
      step: 10,
      state: "alert",
      last_error: "release_failed:proof_server_unavailable",
    });
    expect(world.midnight.calls.releaseClaim).toBe(5);
    // The claim is still there: a claim without a pledge is the safe side.
    expect(await claimIsLive()).toBe(true);
  });

  it("releases on a later try once the proof server is back", async () => {
    world.platform.tamper = (model) => {
      model.mint = new Map([["f0".repeat(28) + "aa", 1n]]);
    };
    world.midnight.failures.releaseClaim.push(
      new ProofServerUnavailable("proof_server_unavailable", "no answer"),
    );
    await approved();
    await world.runner.runDue();
    expect(await saga()).toMatchObject({ step: 10, state: "running" });
    expect(await later(10)).toMatchObject({ step: 10, state: "compensated" });
    expect(await claimIsLive()).toBe(false);
  });

  /* -------------------------------------------------------------------------------------------- */

  /**
   * The node signs, sends its witness, and dies before it records that it did: the saga's row
   * still says step 9 with nothing sent.
   */
  async function crashAfterSendingWitness(): Promise<SignedTx> {
    await approved();
    const atNine = await toStep(9);
    const tx = atNine.data.signed?.at(-1);
    if (!tx) throw new Error("nothing was signed");
    expect(atNine.data.witnessSent).toBe(false);
    const built = world.platform.built.get(tx.platformTxId);
    const witness = await world.keys.signWithOneTimeKey(
      atNine.data.oneTimeKey?.accountIndex ?? -1,
      built?.cbor ?? "",
    );
    await world.platform.postWitness(tx.platformTxId, witness, `${atNine.id}:witness:1`);
    expect((await saga()).version).toBe(atNine.version);
    return tx;
  }

  it("crash_between_submit_and_record_recovers_confirmed_pledge", async () => {
    const tx = await crashAfterSendingWitness();
    // While the node was down the transaction was confirmed.
    world.chain.land(tx.txHash, 5);

    // The node starts again: recovery, then the loop.
    const report = await recover(world.deps);
    expect(report).toMatchObject({ looked: 1, changed: 1, failed: 0 });
    expect(await saga()).toMatchObject({ step: 11, state: "running" });
    await world.runner.runDue();

    expect(await saga()).toMatchObject({ step: 11, state: "completed" });
    // A pledge with its claim: never the other way round.
    expect(await claimIsLive()).toBe(true);
    expect(world.midnight.calls.releaseClaim).toBe(0);
    // The witness was not sent a second time.
    expect(world.platform.witnesses).toHaveLength(1);
    expect(world.coreBanking.paid.size).toBe(1);
    expect((await events()).find((event) => event.detail.recovered === true)?.detail).toMatchObject({
      pledge: "confirmed",
    });
  });

  it("crash_between_submit_and_record_compensates_after_window", async () => {
    neverSubmits();
    const tx = await crashAfterSendingWitness();
    // The node stays down until the window has long passed; the transaction never landed.
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 10;
    world.clock.advance(3_600_000);

    await recover(world.deps);
    await world.runner.runDue();
    const done = await later();

    expect(done).toMatchObject({ step: 10, state: "compensated" });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
    // Outside the window the witness is not sent again.
    expect(world.platform.witnesses).toHaveLength(1);
    expect(world.coreBanking.requests).toHaveLength(0);
    // And the title is not pledged: no pledge without a claim.
    expect((await world.chain.titleByToken(TITLE_ID))?.datum.status.kind).toBe("Active");
  });

  it("sends the witness again after a restart while the window is still open", async () => {
    neverSubmits();
    const tx = await crashAfterSendingWitness();
    world.chain.tip = tx.ttlSlot - 60;
    await recover(world.deps);
    await world.runner.runDue();
    expect(world.platform.witnesses).toHaveLength(2);
    // The same witness for the same transaction, under the same idempotency key.
    expect(world.platform.witnesses[1]).toEqual(world.platform.witnesses[0]);
    expect(await saga()).toMatchObject({ step: 9, state: "running" });
  });

  it("crash_after_register_detects_own_claim", async () => {
    await approved();
    const atSix = await toStep(6);
    // The node sent its claim and died before it recorded the answer.
    const claim = await claimRow();
    const now = await world.deps.midnight.reader.latestBlockTime();
    const expiresAt = (await database.pool.query<{ expires_at: string }>("select expires_at from claims"))
      .rows[0]?.expires_at;
    await world.midnight.bank.registerClaim({
      key: Uint8Array.from(claim.key),
      registeredAt: now,
      expiresAt: BigInt(expiresAt ?? 0),
      claimSecret: Uint8Array.from(claim.claim_secret),
    });
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(claim.status).toBe("pending");
    expect((await saga()).version).toBe(atSix.version);

    const report = await recover(world.deps);
    expect(report.failed).toBe(0);
    expect((await claimRow()).status).toBe("registered");
    await world.runner.runDue();

    // The claim was recognised as this loan's own, and not sent again.
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect((await saga()).step).toBe(9);
    expect((await events()).find((event) => event.detail.claim === "found_on_chain")).toBeDefined();
  });

  it("recovery_is_idempotent", async () => {
    const tx = await crashAfterSendingWitness();
    world.chain.land(tx.txHash, 5);
    const snapshot = async () => ({
      saga: await saga(),
      events: (await events()).length,
      audits: (await database.pool.query("select id from audit_log where subject = $1", [(await saga()).id]))
        .rows.length,
      claim: (await claimRow()).status,
      calls: { ...world.midnight.calls },
      witnesses: world.platform.witnesses.length,
    });

    await recover(world.deps);
    const first = await snapshot();
    const second = await recover(world.deps);
    const third = await recover(world.deps);

    expect(await snapshot()).toEqual(first);
    expect(second).toEqual({ looked: 1, changed: 0, failed: 0 });
    expect(third).toEqual(second);
  });

  it("recovery sends nothing to either chain, at any step", async () => {
    await approved();
    for (const step of [5, 6, 7, 8, 9]) {
      await toStep(step);
      const before = {
        ...world.midnight.calls,
        witnesses: world.platform.witnesses.length,
        pledges: world.platform.pledgeRequests.length,
      };
      await recover(world.deps);
      await recover(world.deps);
      expect({
        ...world.midnight.calls,
        witnesses: world.platform.witnesses.length,
        pledges: world.platform.pledgeRequests.length,
      }).toEqual(before);
      expect((await saga()).step).toBe(step);
    }
  });

  it("recovery looks at once at a saga that was waiting when the node stopped", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const waiting = await database.pool.query<{ next_attempt_at: Date | null }>(
      "select next_attempt_at from sagas",
    );
    expect(waiting.rows[0]?.next_attempt_at).not.toBeNull();
    expect(await recover(world.deps)).toEqual({ looked: 1, changed: 1, failed: 0 });
    expect(
      (await database.pool.query<{ next_attempt_at: Date | null }>("select next_attempt_at from sagas"))
        .rows[0]?.next_attempt_at,
    ).toBeNull();
  });

  /* -------------------------------------------------------------------------------------------- */

  /** The standard pledged loan, completed, with its claim as the guard takes it. */
  async function pledgedLoan(): Promise<ClaimToRelease> {
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    world.chain.land(tx.txHash, 3);
    const done = await later();
    expect(done.state).toBe("completed");
    const claim = await claimRow();
    const lender = done.data.oneTimeKey?.keyHash ?? "";
    // The chain now shows the title pledged to the loan's one-time key.
    world.chain.setTitle(
      TITLE_ID,
      titleOnChain(
        {
          ...TITLE_DATUM,
          status: {
            kind: "Pledged",
            pledge: {
              lender,
              claimCommitment: "cc".repeat(32),
              reportHash: "a9".repeat(32),
              enforceableAfter: 1n,
            },
          },
        },
        { txHash: tx.txHash, outputIndex: 0 },
      ),
    );
    return {
      key: Uint8Array.from(claim.key),
      claimSecret: Uint8Array.from(claim.claim_secret),
      titleId: TITLE_ID,
      oneTimeKeyHash: lender,
      signed: done.data.signed ?? [],
    };
  }

  it("release_refused_while_pledged_to_one_time_key", async () => {
    const claim = await pledgedLoan();

    for (const reason of ["loan_closed", "compensation"] as const) {
      const refusal = await world.deps.release.release(claim, reason).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ReleaseRefused);
      expect((refusal as ReleaseRefused).code).toBe(
        reason === "compensation" ? "pledge_landed" : "still_pledged",
      );
    }
    // Listed for sale with the pledge still on it: the claim stays too.
    const pledged = (await world.chain.titleByToken(TITLE_ID))?.datum.status;
    if (pledged?.kind !== "Pledged") throw new Error("not pledged");
    world.chain.setTitle(
      TITLE_ID,
      titleOnChain({
        ...TITLE_DATUM,
        status: {
          kind: "Listed",
          pledge: pledged.pledge,
          terms: {
            buyer: "0b".repeat(28),
            expiresAt: 2n,
            settlement: { kind: "AtomicSwap", price: 10n, lenderAmount: 5n },
          },
        },
      }),
    );
    await expect(world.deps.release.release(claim, "loan_closed")).rejects.toMatchObject({
      code: "still_pledged",
    });

    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await claimIsLive()).toBe(true);
  });

  it("release_allowed_after_pledge_ends", async () => {
    const claim = await pledgedLoan();
    // The loan was repaid and the pledge released: the title is Active again.
    world.chain.setTitle(TITLE_ID, titleOnChain(TITLE_DATUM, { txHash: "78".repeat(32), outputIndex: 0 }));

    await expect(world.deps.release.release(claim, "loan_closed")).resolves.toHaveProperty("txId");

    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
  });

  it("allows the release when the title is pledged to another lender, listed without a pledge, or gone", async () => {
    for (const next of ["other-lender", "listed-free", "gone"] as const) {
      await database.pool.query(
        "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
      );
      world = await sagaWorld(database.db);
      const claim = await pledgedLoan();
      if (next === "gone") world.chain.setTitle(TITLE_ID, null);
      else if (next === "other-lender")
        world.chain.setTitle(
          TITLE_ID,
          titleOnChain({
            ...TITLE_DATUM,
            status: {
              kind: "Pledged",
              pledge: {
                lender: "0d".repeat(28),
                claimCommitment: "0c".repeat(32),
                reportHash: "0a".repeat(32),
                enforceableAfter: 1n,
              },
            },
          }),
        );
      else
        world.chain.setTitle(
          TITLE_ID,
          titleOnChain({
            ...TITLE_DATUM,
            status: {
              kind: "Listed",
              pledge: null,
              terms: {
                buyer: "0b".repeat(28),
                expiresAt: 2n,
                settlement: { kind: "AtomicSwap", price: 10n, lenderAmount: 0n },
              },
            },
          }),
        );
      await expect(world.deps.release.release(claim, "loan_closed"), next).resolves.toHaveProperty("txId");
      expect(await claimIsLive()).toBe(false);
    }
  });

  it("release_allowed_for_checked_compensation", async () => {
    neverSubmits();
    await approved();
    await world.runner.runDue();
    const tx = await signedTx();
    const row = await claimRow();
    const claim: ClaimToRelease = {
      key: Uint8Array.from(row.key),
      claimSecret: Uint8Array.from(row.claim_secret),
      titleId: TITLE_ID,
      oneTimeKeyHash: (await saga()).data.oneTimeKey?.keyHash ?? null,
      signed: [tx],
    };

    // Inside the window: no, whatever the reason given.
    world.chain.tip = tx.ttlSlot - 1;
    await expect(world.deps.release.release(claim, "compensation")).rejects.toMatchObject({
      code: "pledge_can_still_land",
    });
    await expect(world.deps.release.release(claim, "loan_closed")).rejects.toMatchObject({
      code: "pledge_can_still_land",
    });
    // Past the bound but inside the margin: still no.
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS;
    await expect(world.deps.release.release(claim, "compensation")).rejects.toMatchObject({
      code: "pledge_can_still_land",
    });
    expect(world.midnight.calls.releaseClaim).toBe(0);

    // Past the margin, with the transaction not on the chain: the checks pass, and it releases.
    world.chain.tip = tx.ttlSlot + COMPENSATION_MARGIN_SLOTS + 1;
    await expect(world.deps.release.release(claim, "compensation")).resolves.toHaveProperty("txId");
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await claimIsLive()).toBe(false);
  });

  it("releases a claim that never had a pledge when the loan is closed, without reading Cardano (#65)", async () => {
    await approved("claim_only");
    await world.runner.runDue();
    expect((await saga()).state).toBe("completed");
    const row = await claimRow();
    const reads = world.chain.reads.length;

    await expect(
      world.deps.release.release(
        {
          key: Uint8Array.from(row.key),
          claimSecret: Uint8Array.from(row.claim_secret),
          titleId: TITLE_ID,
          oneTimeKeyHash: null,
          signed: [],
        },
        "loan_closed",
      ),
    ).resolves.toHaveProperty("txId");

    expect(await claimIsLive()).toBe(false);
    expect(world.chain.reads.length).toBe(reads);
  });
});

describe("the compensation rule", () => {
  const tx: SignedTx = { txHash: "aa".repeat(32), ttlSlot: 1000, platformTxId: "ptx-1", titleRef: TITLE_REF };
  type Chain = Parameters<typeof compensationAllowed>[0];
  const chain = (tip: number, confirmations: number | null, known = true): Chain =>
    ({
      tipSlot: () => Promise.resolve(tip),
      confirmations: () => Promise.resolve(confirmations),
      outputs: () =>
        Promise.resolve(
          known ? [{ ref: TITLE_REF, address: "", lovelace: 0n, assets: new Map(), spent: false }] : [],
        ),
    }) as unknown as Chain;

  it("holds at once for a saga that signed nothing", async () => {
    await expect(compensationAllowed(chain(0, null), [])).resolves.toEqual({ allowed: true });
  });

  it("needs the tip past the bound by the whole margin", async () => {
    const inside = { allowed: false, reason: "inside_window", txHash: tx.txHash };
    await expect(compensationAllowed(chain(999, null), [tx])).resolves.toEqual(inside);
    await expect(compensationAllowed(chain(1000, null), [tx])).resolves.toEqual(inside);
    await expect(compensationAllowed(chain(1000 + COMPENSATION_MARGIN_SLOTS, null), [tx])).resolves.toEqual(
      inside,
    );
    await expect(compensationAllowed(chain(1001 + COMPENSATION_MARGIN_SLOTS, null), [tx])).resolves.toEqual({
      allowed: true,
    });
    expect(COMPENSATION_MARGIN_SLOTS).toBeGreaterThanOrEqual(60);
  });

  it("never holds while the transaction is on the chain, however old the bound", async () => {
    for (const confirmations of [0, 1, 500])
      await expect(compensationAllowed(chain(1_000_000, confirmations), [tx])).resolves.toEqual({
        allowed: false,
        reason: "pledge_landed",
        txHash: tx.txHash,
      });
  });

  it("does not hold when the chain does not know the title output", async () => {
    await expect(compensationAllowed(chain(1_000_000, null, false), [tx])).resolves.toEqual({
      allowed: false,
      reason: "title_output_unknown",
      txHash: tx.txHash,
    });
  });

  it("must hold for every transaction the saga signed", async () => {
    const later: SignedTx = { ...tx, txHash: "bb".repeat(32), ttlSlot: 5000 };
    await expect(compensationAllowed(chain(2000, null), [tx, later])).resolves.toMatchObject({
      allowed: false,
      reason: "inside_window",
      txHash: later.txHash,
    });
  });

  it("reads the tip before it looks for the transaction", async () => {
    const order: string[] = [];
    const ordered = {
      tipSlot: () => {
        order.push("tip");
        return Promise.resolve(1_000_000);
      },
      confirmations: () => {
        order.push("tx");
        return Promise.resolve(null);
      },
      outputs: () =>
        Promise.resolve([{ ref: TITLE_REF, address: "", lovelace: 0n, assets: new Map(), spent: false }]),
    } as unknown as Chain;
    await compensationAllowed(ordered, [tx]);
    expect(order).toEqual(["tip", "tx"]);
  });
});

describe("releaseClaim has one caller", () => {
  const source = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? source(join(directory, entry.name))
        : entry.name.endsWith(".ts")
          ? [join(directory, entry.name)]
          : [],
    );
  const SRC = new URL("../src", import.meta.url).pathname;

  it("is called by the release guard and by nothing else in the node", () => {
    const callers = source(SRC).filter((file) => /\.releaseClaim\(/.test(readFileSync(file, "utf8")));
    expect(callers.map((file) => file.slice(SRC.length + 1))).toEqual(["policy/release-guard.ts"]);
  });

  it("has no switch that turns the guard or the signing policy off", () => {
    const text = [
      join(SRC, "policy/release-guard.ts"),
      join(SRC, "policy/signing-policy.ts"),
      join(SRC, "policy/title-actions.ts"),
      join(SRC, "saga/compensation.ts"),
    ]
      .map((file) => readFileSync(file, "utf8"))
      .join("\n");
    // No environment, no demo mode, no "skip" or "force" reaches these four files.
    for (const pattern of [
      /process\.env/,
      /demo.?mode/i,
      /\bskip/i,
      /\bforce\b/i,
      /\bbypass\s*[:=(?]/i,
      /\boverride/i,
    ])
      expect(pattern.test(text), String(pattern)).toBe(false);
  });
});
