import { ProofServerUnavailable } from "@clearshade/midnight";
import { hex, normaliseBlNumber } from "@clearshade/shared";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";

import { decodeTx } from "../src/chain/tx-decode.js";
import { PlatformProblem, PlatformUnavailable, SeveralTitlesForBill } from "../src/platform/client.js";
import { openCase } from "../src/saga/steps/01-intake.js";
import { ALREADY_FINANCED } from "../src/saga/steps/03-already-financed.js";
import { ApprovalRefused, approveLoan, loanDates, type LoanApproval } from "../src/saga/steps/04-approval.js";
import { retryDelaySeconds } from "../src/saga/store.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { HOLDER, LENDER, STRANGER_ADDRESS, TITLE_ID, TITLE_REF } from "./pledge-fixture.js";
import {
  BL_NUMBER,
  CARRIER_CODE,
  REPORT,
  REQUEST_ID,
  sagaWorld,
  signedReport,
  TITLE_DATUM,
  titleOnChain,
  type SagaWorld,
} from "./saga-world.js";
import { witnessesOf } from "./tx.js";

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
  terms: { rate: "9.5" },
};

describeWithDatabase("the financing saga", () => {
  const testDatabase = useTestDatabase("saga");
  let database: TestDatabase;
  let world: SagaWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    // A clean set of cases for every test. The audit log is append-only and stays.
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
  });

  type SagaRow = {
    id: string;
    step: number;
    state: string;
    data: Record<string, unknown> & {
      refusal?: { code: string; reasons?: string[] };
      signed?: { txHash: string; ttlSlot: number }[];
      oneTimeKey?: { keyHash: string; accountIndex: number };
    };
    attempts: number;
    last_error: string | null;
    loan_id: string | null;
  };
  const saga = async (requestId = REQUEST_ID): Promise<SagaRow> => {
    const rows = await database.pool.query<SagaRow>("select * from sagas where financing_request_id = $1", [
      requestId,
    ]);
    const [row] = rows.rows;
    if (!row) throw new Error("no saga for this request");
    return row;
  };
  const events = async (sagaId: string) =>
    (
      await database.pool.query<{
        step: number;
        from_state: string | null;
        to_state: string;
        detail: Record<string, unknown>;
      }>("select step, from_state, to_state, detail from saga_events where saga_id = $1 order by id", [
        sagaId,
      ])
    ).rows;
  const audits = async (sagaId: string) =>
    (
      await database.pool.query<{ action: string; detail: Record<string, unknown> }>(
        "select action, detail from audit_log where subject = $1 order by id",
        [sagaId],
      )
    ).rows;
  const claimRow = async () =>
    (
      await database.pool.query<{
        status: string;
        key: Buffer;
        claim_secret: Buffer;
        nonce: Buffer | null;
        claim_commitment: Buffer | null;
      }>("select status, key, claim_secret, nonce, claim_commitment from claims")
    ).rows[0];
  const loanRow = async () =>
    (
      await database.pool.query<{
        id: string;
        status: string;
        collateral_method: string;
        enforceable_after: string | null;
      }>("select * from loans")
    ).rows[0];

  /** Intake and steps 2 and 3: the saga then waits for approval. */
  async function toApproval(): Promise<SagaRow> {
    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();
    return saga();
  }

  /** Runs the standard case up to the moment the witness has been sent. */
  async function toWitnessSent(approval: LoanApproval = LOAN): Promise<SagaRow> {
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, approval, "officer-1");
    await world.runner.runDue();
    return saga();
  }

  /** Lets a waiting saga be looked at again: waits are 15 or 30 seconds. */
  async function later(seconds = 31): Promise<SagaRow> {
    world.clock.advance(seconds * 1000);
    await world.runner.runDue();
    return saga();
  }

  const signedTx = (row: SagaRow) => {
    const tx = row.data.signed?.at(-1);
    if (!tx) throw new Error("the saga signed nothing");
    return tx;
  };

  it("happy_path_runs_steps_1_to_11", async () => {
    const sent = await toWitnessSent();

    // Steps 1 to 9: the claim is on Midnight, the transaction was checked and signed, the
    // witness is with the platform, and the saga watches the chain.
    expect(sent).toMatchObject({ step: 9, state: "running" });
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.platform.witnesses).toHaveLength(1);
    const tx = signedTx(sent);

    // The witness is this loan's one-time key over exactly the transaction the policy accepted.
    const built = world.platform.built.get("ptx-1");
    expect(decodeTx(built?.cbor ?? "").txHash).toBe(tx.txHash);
    expect(witnessesOf(world.platform.witnesses[0]?.witness ?? "")).toHaveLength(1);
    expect(decodeTx(built?.cbor ?? "").requiredSigners.sort()).toEqual(
      [HOLDER, sent.data.oneTimeKey?.keyHash].sort(),
    );
    expect(sent.data.oneTimeKey?.keyHash).not.toBe(LENDER);

    // Three confirmations later the loan is paid out, once.
    world.chain.land(tx.txHash, 3);
    const done = await later();
    expect(done).toMatchObject({ step: 11, state: "completed" });
    expect(world.coreBanking.requests).toEqual([
      {
        loanId: done.loan_id,
        idempotencyKey: done.loan_id,
        amount: "250000.00",
        currency: "USD",
        clientRef: "client-7",
      },
    ]);
    expect(await loanRow()).toMatchObject({ status: "active", collateral_method: "claim_and_pledge" });
    expect((await claimRow())?.status).toBe("registered");

    // Every transition wrote a saga event and an audit row.
    const trail = await events(done.id);
    expect(trail.map((event) => event.to_state)).toEqual([
      "running:2",
      "running:3",
      "awaiting_approval:4",
      "running:5",
      "running:6",
      "running:7",
      "running:8",
      "running:9",
      "running:9",
      "running:11",
      "completed:11",
    ]);
    const audited = await audits(done.id);
    expect(audited).toHaveLength(trail.length);
    expect(audited.map((row) => row.action)).toEqual([
      "saga.opened",
      "saga.step",
      "saga.step",
      "saga.step",
      "saga.step",
      "saga.step",
      "saga.step",
      "saga.step",
      "saga.wait",
      "saga.step",
      "saga.completed",
    ]);
    // The explorer links of the claim and the pledge are in the events and in the log.
    expect(trail.find((event) => event.detail.claim === "registered")?.detail).toHaveProperty("midnightTx");
    expect(trail.find((event) => event.detail.pledge === "confirmed")?.detail.explorerUrl).toBe(
      `https://preprod.cardanoscan.io/transaction/${tx.txHash}`,
    );
    expect(world.log.map((line) => line.message)).toEqual(
      expect.arrayContaining(["claim registered on Midnight", "pledge confirmed on Cardano"]),
    );
  });

  it("sends the platform only public fields, and no amount, client or terms", async () => {
    await toWitnessSent();
    const [request] = world.platform.pledgeRequests;
    const claim = await claimRow();
    expect(request?.titleId).toBe(TITLE_ID);
    expect(Object.keys(request?.request ?? {}).sort()).toEqual([
      "claimCommitment",
      "enforceableAfter",
      "lender",
      "reportHash",
    ]);
    expect(request?.request.claimCommitment).toBe(hex(claim?.claim_commitment ?? Buffer.alloc(0)));
    expect(request?.request.reportHash).toBe(signedReport().reportHash);
    expect(request?.idempotencyKey).toBe(`${(await saga()).id}:pledge:1`);
    expect(world.platform.witnesses[0]?.idempotencyKey).toBe(`${(await saga()).id}:witness:1`);
    const everything = JSON.stringify([
      world.platform.pledgeRequests,
      world.platform.witnesses,
      world.platform.declines,
    ]);
    for (const secret of [
      "250000",
      "client-7",
      "9.5",
      BL_NUMBER,
      hex(claim?.claim_secret ?? Buffer.alloc(1)),
      hex(claim?.nonce ?? Buffer.alloc(1)),
      hex(claim?.key ?? Buffer.alloc(1)),
    ])
      expect(everything).not.toContain(secret);
  });

  it("keeps the bill number, the key, the secrets and the amount out of the saga's record and the log", async () => {
    const sent = await toWitnessSent();
    const claim = await claimRow();
    const record = JSON.stringify([sent.data, await events(sent.id), await audits(sent.id), world.log]);
    for (const secret of [
      BL_NUMBER,
      normaliseBlNumber(BL_NUMBER),
      hex(claim?.key ?? Buffer.alloc(1)),
      hex(claim?.claim_secret ?? Buffer.alloc(1)),
      hex(claim?.nonce ?? Buffer.alloc(1)),
      "250000",
      "client-7",
    ])
      expect(record).not.toContain(secret);
  });

  it("duplicate_event_is_ignored", async () => {
    world.financingRequest({ eventId: "evt-a" });
    world.financingRequest({ eventId: "evt-b" });
    expect(await world.runner.pollIntake()).toBe(1);
    // Read again from the start, as after a lost cursor: nothing new.
    await database.pool.query("delete from event_cursor");
    expect(await world.runner.pollIntake()).toBe(0);

    const sagas = await database.pool.query("select id from sagas");
    const inbox = await database.pool.query("select id from inbox");
    expect(sagas.rows).toHaveLength(1);
    expect(inbox.rows).toHaveLength(1);
    expect((await events((await saga()).id)).filter((event) => event.detail.kind === "opened")).toHaveLength(
      1,
    );
  });

  it("saves the feed's cursor with each event, and reads on from it", async () => {
    world.financingRequest({ eventId: "evt-a" });
    world.platform.feed.push({ id: "evt-other", type: "title.issued" });
    await world.runner.pollIntake();
    expect((await database.pool.query<{ cursor: string }>("select cursor from event_cursor")).rows).toEqual([
      { cursor: "evt-other" },
    ]);

    world.financingRequest({ eventId: "evt-c", id: "1c0d7b63-4a2f-4d8e-8b66-2a3f4e5d6c7b" });
    await world.runner.pollIntake();
    expect(world.platform.cursorsAsked).toEqual([null, "evt-other"]);
    expect((await database.pool.query("select id from sagas")).rows).toHaveLength(2);
  });

  it("skips an event it cannot read, and does not stop at it", async () => {
    world.platform.feed.push({
      id: "evt-bad",
      type: "financing_request.received",
      request: { id: "not-a-request" },
    });
    world.financingRequest({ eventId: "evt-good" });
    expect(await world.runner.pollIntake()).toBe(1);
    expect(world.log.find((line) => line.level === "warn")).toMatchObject({ fields: { eventId: "evt-bad" } });
    expect(
      (await database.pool.query<{ cursor: string }>("select cursor from event_cursor")).rows[0]?.cursor,
    ).toBe("evt-good");
  });

  /** Runs intake and verification on a case changed by `prepare`, and returns the refused saga. */
  async function refusedAtVerify(
    prepare: () => void,
    request: Parameters<SagaWorld["financingRequest"]>[0] = {},
  ) {
    prepare();
    world.financingRequest(request);
    await world.runner.pollIntake();
    await world.runner.runDue();
    const row = await saga();
    expect(row.state).toBe("refused");
    expect(row.step).toBe(2);
    expect(world.midnight.calls.registerClaim).toBe(0);
    return row.data.refusal?.code;
  }

  it("verify_rejects_title_not_active", async () => {
    const pledged = {
      ...TITLE_DATUM,
      status: {
        kind: "Pledged" as const,
        pledge: {
          lender: "0d".repeat(28),
          claimCommitment: "0c".repeat(32),
          reportHash: "0a".repeat(32),
          enforceableAfter: 1n,
        },
      },
    };
    expect(await refusedAtVerify(() => world.chain.setTitle(TITLE_ID, titleOnChain(pledged)))).toBe(
      "title_not_active",
    );
  });

  it("verify_rejects_carrier_not_in_registry", async () => {
    expect(
      await refusedAtVerify(() => {
        world.chain.registryDatum = {
          ...world.chain.registryDatum,
          carriers: [{ keyHash: "0b".repeat(28), code: "OTHER" }],
        };
      }),
    ).toBe("carrier_not_in_registry");
  });

  it("verify_rejects_holder_mismatch", async () => {
    expect(await refusedAtVerify(() => undefined, { holderKeyHash: "0b".repeat(28) })).toBe(
      "holder_mismatch",
    );
  });

  it("verify_rejects_bill_number_mismatch", async () => {
    expect(await refusedAtVerify(() => undefined, { blNumber: "DEMO-2026-000124" })).toBe(
      "bill_number_mismatch",
    );
  });

  it("verify_rejects_bill_number_mismatch: the wrong salt opens nothing either", async () => {
    expect(await refusedAtVerify(() => undefined, { blSalt: Buffer.alloc(32, 0x5b) })).toBe(
      "bill_number_mismatch",
    );
  });

  it("verify_rejects_bad_report_signature", async () => {
    const genuine = signedReport();
    // The signature of another report, by the same key.
    const other = signedReport({ ...REPORT, outcome: "fail" });
    expect(
      await refusedAtVerify(() => undefined, { report: { ...genuine, signature: other.signature } }),
    ).toBe("bad_report_signature");
  });

  it("verify_rejects_report_hash_mismatch", async () => {
    const genuine = signedReport();
    // The report's text was changed after it was hashed and signed.
    const changed = {
      ...genuine,
      canonical: genuine.canonical.replace('"outcome":"pass"', '"outcome":"fail"'),
    };
    expect(changed.canonical).not.toBe(genuine.canonical);
    expect(await refusedAtVerify(() => undefined, { report: changed })).toBe("report_hash_mismatch");
  });

  it("rejects a request with no report, a report about another title, and a title that is not there", async () => {
    expect(await refusedAtVerify(() => undefined, { report: null })).toBe("report_missing");
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
    expect(
      await refusedAtVerify(() => undefined, {
        report: signedReport({ ...REPORT, titleId: "0f".repeat(32) }),
      }),
    ).toBe("report_for_another_title");
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
    expect(await refusedAtVerify(() => world.chain.setTitle(TITLE_ID, null))).toBe("title_not_found");
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
    expect(await refusedAtVerify(() => world.chain.titles.set(TITLE_ID, "not_a_title"))).toBe(
      "title_invalid",
    );
  });

  it("reads the title and the registry from the chain itself at step 2", async () => {
    await toApproval();
    expect(world.chain.reads.slice(0, 2)).toEqual([`title:${TITLE_ID}`, "registry"]);
  });

  it("already_financed_refused_at_step_3", async () => {
    // Another member bank holds a live claim on this very shipment.
    const first = await toWitnessSent();
    const key = (await claimRow())?.key;
    expect(first.step).toBe(9);

    // Bank B's node: the same shipment, its own database rows, the same registry.
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    const registry = world.midnight;
    world = await sagaWorld(database.db);
    await world.midnight.rival.registerClaim({
      key: Uint8Array.from(key ?? Buffer.alloc(32)),
      registeredAt: await world.deps.midnight.reader.latestBlockTime(),
      expiresAt: (await world.deps.midnight.reader.latestBlockTime()) + 8_000_000n,
      claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
    });
    void registry;

    world.financingRequest();
    await world.runner.pollIntake();
    await world.runner.runDue();

    const refused = await saga();
    expect(refused).toMatchObject({ step: 3, state: "refused" });
    expect(refused.data.refusal).toEqual({ code: "already_financed" });
    const trail = await events(refused.id);
    // The sentence, and never more detail than that.
    expect(trail.at(-1)?.detail).toEqual({
      kind: "refused",
      code: "already_financed",
      message: ALREADY_FINANCED,
    });
    expect(ALREADY_FINANCED).toBe("Already financed by a member bank");
    expect(world.platform.declines).toEqual([
      { requestId: REQUEST_ID, reasonCode: "already_financed", idempotencyKey: `${refused.id}:decline` },
    ]);
    expect(world.midnight.calls.registerClaim).toBe(0);
    expect(await loanRow()).toBeUndefined();
  });

  it("an invoice request for a shipment a member bank financed is refused as already financed (#43)", async () => {
    // Bank A financed the shipment against its title.
    const first = await toWitnessSent();
    const key = (await claimRow())?.key;
    expect(first.step).toBe(9);

    // Bank B's node: the exporter now asks it to finance the invoice of the same shipment. The
    // request names the bill, as the exporter typed it, and no title, no salt and no report.
    await database.pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    world = await sagaWorld(database.db);
    await world.midnight.rival.registerClaim({
      key: Uint8Array.from(key ?? Buffer.alloc(32)),
      registeredAt: await world.deps.midnight.reader.latestBlockTime(),
      expiresAt: (await world.deps.midnight.reader.latestBlockTime()) + 8_000_000n,
      claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
    });
    const invoiceRequest = "3b1f0c2e-5a4d-4c6b-8e7f-9a0b1c2d3e4f";
    world.platform.feed.push({
      id: "evt-invoice-1",
      type: "financing_request.received",
      // As the platform sends it (`InvoiceFinancingRequestShared` of @clearshade/shared).
      request: {
        id: invoiceRequest,
        instrument: "invoice",
        carrierCode: CARRIER_CODE,
        blNumber: BL_NUMBER.toLowerCase().replaceAll("-", " "),
        invoice: { documentId: "9c0d2b4a-6c8e-4f1a-8d3f-5c1e8a2b4e6f", sha256: "1c".repeat(32) },
        createdAt: "2027-01-12T09:00:00.000Z",
      },
    });
    expect(await world.runner.pollIntake()).toBe(1);
    const inbox = await database.pool.query(
      "select source, instrument, carrier_code, title_id, bl_salt, report, holder_key_hash from inbox where request_id = $1",
      [invoiceRequest],
    );
    expect(inbox.rows).toEqual([
      {
        source: "platform",
        instrument: "invoice",
        carrier_code: CARRIER_CODE,
        title_id: null,
        bl_salt: null,
        report: null,
        holder_key_hash: null,
      },
    ]);
    await world.runner.runDue();

    const refused = await saga(invoiceRequest);
    expect(refused).toMatchObject({ step: 3, state: "refused" });
    expect(refused.data.refusal).toEqual({ code: "already_financed" });
    expect((await events(refused.id)).at(-1)?.detail).toEqual({
      kind: "refused",
      code: "already_financed",
      message: ALREADY_FINANCED,
    });
    // The platform is told with the code, for the exporter to see, and nothing more.
    expect(world.platform.declines).toEqual([
      { requestId: invoiceRequest, reasonCode: "already_financed", idempotencyKey: `${refused.id}:decline` },
    ]);
    expect(world.midnight.calls.registerClaim).toBe(0);
    expect(world.platform.pledgeRequests).toHaveLength(0);
  });

  it("claim_exists_at_step_6_refused", async () => {
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, LOAN);
    // Steps 5 runs; then a rival registers before this bank's claim is sent.
    await world.runner.runOne();
    expect((await saga()).step).toBe(6);
    const key = (await claimRow())?.key;
    const now = await world.deps.midnight.reader.latestBlockTime();
    world.midnight.beforeRegister = async () => {
      world.midnight.beforeRegister = undefined;
      await world.midnight.rival.registerClaim({
        key: Uint8Array.from(key ?? Buffer.alloc(32)),
        registeredAt: now,
        expiresAt: now + 8_000_000n,
        claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
      });
    };

    await world.runner.runDue();

    const refused = await saga();
    expect(refused).toMatchObject({ step: 6, state: "refused" });
    expect(refused.data.refusal?.code).toBe("already_financed");
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.platform.pledgeRequests).toHaveLength(0);
    expect(world.coreBanking.requests).toHaveLength(0);
    expect((await loanRow())?.status).toBe("refused");
    expect(world.platform.declines.map((decline) => decline.reasonCode)).toEqual(["already_financed"]);
  });

  it("register_retries_on_proof_server_unavailable", async () => {
    world.midnight.failures.registerClaim.push(
      new ProofServerUnavailable("proof_server_unavailable", "the proof server did not answer"),
      new ProofServerUnavailable("proof_server_unavailable", "the proof server did not answer"),
    );
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, LOAN);
    await world.runner.runDue();

    // The first failure: still at step 6, to be tried again, with the failure's code on record.
    let row = await saga();
    expect(row).toMatchObject({
      step: 6,
      state: "running",
      attempts: 1,
      last_error: "midnight:proof_server_unavailable",
    });
    expect(world.midnight.calls.registerClaim).toBe(1);
    // Not before the backoff has passed.
    world.clock.advance((retryDelaySeconds(1) - 1) * 1000);
    await world.runner.runDue();
    expect(world.midnight.calls.registerClaim).toBe(1);

    world.clock.advance(1000);
    await world.runner.runDue();
    row = await saga();
    expect(row).toMatchObject({ step: 6, attempts: 2 });
    expect(world.midnight.calls.registerClaim).toBe(2);

    world.clock.advance(retryDelaySeconds(2) * 1000);
    await world.runner.runDue();
    row = await saga();
    expect(row.step).toBe(9);
    expect(row.attempts).toBe(0);
    expect(world.midnight.calls.registerClaim).toBe(3);
    // The same claim secret all along: one row, made once.
    expect((await database.pool.query("select id from claims")).rows).toHaveLength(1);
    expect([1, 2, 3, 7, 20].map(retryDelaySeconds)).toEqual([5, 10, 20, 300, 300]);
  });

  it("secrets_persisted_before_register", async () => {
    let seen:
      | { claims: number; keys: number; status?: string; secretBytes?: number; nonceBytes?: number }
      | undefined;
    world.midnight.beforeRegister = async () => {
      // Another connection, at the moment the claim is about to be sent: what is committed?
      const claims = await database.superuser.query<{ status: string; claim_secret: Buffer; nonce: Buffer }>(
        "select status, claim_secret, nonce from claims",
      );
      const keys = await database.superuser.query("select id from one_time_keys where loan_id is not null");
      seen = {
        claims: claims.rows.length,
        keys: keys.rows.length,
        status: claims.rows[0]?.status,
        secretBytes: claims.rows[0]?.claim_secret.length,
        nonceBytes: claims.rows[0]?.nonce.length,
      };
    };
    await toWitnessSent();
    expect(seen).toEqual({ claims: 1, keys: 1, status: "pending", secretBytes: 32, nonceBytes: 32 });
  });

  it("approval_refuses_enforceable_after_beyond_cap", async () => {
    const waiting = await toApproval();
    // The registry's cap is one year. A 400-day tenor would put the enforcement date past it.
    await expect(approveLoan(world.deps, waiting.id, { ...LOAN, tenorDays: 400 })).rejects.toMatchObject({
      name: "ApprovalRefused",
      code: "enforceable_after_beyond_cap",
    });
    // A claim-only loan of that tenor has no enforcement date, but its claim would outlive the cap.
    await expect(
      approveLoan(world.deps, waiting.id, { ...LOAN, tenorDays: 400, collateralMethod: "claim_only" }),
    ).rejects.toMatchObject({ code: "claim_expiry_beyond_cap" });
    // Nothing was stored, and the saga still waits.
    expect(await loanRow()).toBeUndefined();
    expect(await saga()).toMatchObject({ step: 4, state: "awaiting_approval" });
    // The longest tenor that fits is accepted.
    await expect(approveLoan(world.deps, waiting.id, { ...LOAN, tenorDays: 320 })).resolves.toHaveProperty(
      "loanId",
    );
  });

  it("fixes the two dates from the tenor, rounded so the chains show only a rough term", () => {
    const blockTime = 1_800_000_000n;
    const dates = loanDates({
      nowMs: 1_800_000_000_000,
      blockTime,
      maxClaimLife: 31_536_000n,
      tenorDays: 90,
      enforceRounding: "week",
    });
    const WEEK = 604_800n;
    // Tenor plus 30 days, up to the next whole week, in block seconds.
    expect(dates.expiresAt % WEEK).toBe(0n);
    expect(dates.expiresAt).toBeGreaterThanOrEqual(blockTime + 120n * 86_400n);
    expect(dates.expiresAt).toBeLessThan(blockTime + 120n * 86_400n + WEEK);
    // The tenor, up to the next whole week, in POSIX milliseconds.
    expect(dates.enforceableAfter % (WEEK * 1000n)).toBe(0n);
    expect(dates.enforceableAfter).toBeGreaterThanOrEqual(1_800_000_000_000n + 90n * 86_400_000n);
    expect(dates.capAt).toBe(blockTime + 31_536_000n);
    // The claim always outlives the date the pledge can be enforced from.
    expect(dates.expiresAt * 1000n).toBeGreaterThan(dates.enforceableAfter);
    // To the hour only when the node is in demo mode.
    const demo = loanDates({
      nowMs: 1_800_000_000_000,
      blockTime,
      maxClaimLife: 31_536_000n,
      tenorDays: 1,
      enforceRounding: "hour",
    });
    expect(demo.enforceableAfter % 3_600_000n).toBe(0n);
    expect(demo.enforceableAfter).toBeLessThan(1_800_000_000_000n + 86_400_000n + 3_600_000n);
  });

  it("approves only a saga that waits for approval, once, with a loan that is one", async () => {
    await expect(approveLoan(world.deps, "00000000-0000-4000-8000-000000000000", LOAN)).rejects.toMatchObject(
      {
        code: "saga_not_found",
      },
    );
    const waiting = await toApproval();
    for (const bad of [
      { ...LOAN, amount: "0" },
      { ...LOAN, amount: "-5" },
      { ...LOAN, amount: "1e6" },
      { ...LOAN, amount: "10.123" },
      { ...LOAN, currency: "usd" },
      { ...LOAN, tenorDays: 0 },
      { ...LOAN, tenorDays: 1.5 },
      { ...LOAN, collateralMethod: "unsecured" as "claim_only" },
      { ...LOAN, clientRef: " " },
    ])
      await expect(approveLoan(world.deps, waiting.id, bad)).rejects.toThrow();
    expect(await loanRow()).toBeUndefined();

    const { loanId } = await approveLoan(world.deps, waiting.id, LOAN, "officer-1");
    expect(await saga()).toMatchObject({ step: 5, state: "running", loan_id: loanId });
    await expect(approveLoan(world.deps, waiting.id, LOAN)).rejects.toBeInstanceOf(ApprovalRefused);
    await expect(approveLoan(world.deps, waiting.id, LOAN)).rejects.toMatchObject({
      code: "not_awaiting_approval",
    });
    expect((await database.pool.query("select id from loans")).rows).toHaveLength(1);
    // The approval is on record under the officer's name, without the loan's terms.
    const approval = (
      await database.pool.query<{ actor: string; detail: unknown }>(
        "select actor, detail from audit_log where subject = $1 and detail->>'approved' = 'true'",
        [waiting.id],
      )
    ).rows;
    expect(approval).toEqual([
      { actor: "officer-1", detail: { fromStep: 4, step: 5, state: "running", approved: true } },
    ]);
  });

  it("disburse_only_after_3_confirmations", async () => {
    const sent = await toWitnessSent();
    const tx = signedTx(sent);
    // On the chain, with no block on top; then one; then two.
    for (const confirmations of [0, 1, 2]) {
      world.chain.land(tx.txHash, confirmations);
      const row = await later();
      expect(row).toMatchObject({ step: 9, state: "running" });
      expect(world.coreBanking.requests).toHaveLength(0);
    }
    world.chain.land(tx.txHash, 3);
    expect(await later()).toMatchObject({ step: 11, state: "completed" });
    expect(world.coreBanking.paid.size).toBe(1);
  });

  it("does not disburse when the chain rolled the pledge back after it was confirmed", async () => {
    const sent = await toWitnessSent();
    const tx = signedTx(sent);
    world.chain.land(tx.txHash, 3);
    // Step 9 sees three confirmations and moves to step 11; before step 11 runs, a rollback.
    world.clock.advance(31_000);
    await world.runner.runOne();
    expect((await saga()).step).toBe(11);
    world.chain.land(tx.txHash, 1);
    await world.runner.runOne();
    expect(await saga()).toMatchObject({ step: 9, state: "running" });
    expect(world.coreBanking.requests).toHaveLength(0);
  });

  it("pays a loan out once, however often step 11 runs", async () => {
    const sent = await toWitnessSent();
    world.chain.land(signedTx(sent).txHash, 3);
    const done = await later();
    // The node stopped after paying and before recording it: step 11 runs again.
    await database.pool.query("update sagas set state = 'running', next_attempt_at = null where id = $1", [
      done.id,
    ]);
    await world.runner.runDue();
    expect(await saga()).toMatchObject({ step: 11, state: "completed" });
    expect(world.coreBanking.requests).toHaveLength(1);
    await database.pool.query("update sagas set state = 'running' where id = $1", [done.id]);
    await database.pool.query("update loans set status = 'approved'");
    await world.runner.runDue();
    // Asked again with the same key: the bank's system pays once.
    expect(world.coreBanking.requests).toHaveLength(2);
    expect(world.coreBanking.paid.size).toBe(1);
  });

  it("claim-only loans (#65): the claim, then the money, and nothing on Cardano", async () => {
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, { ...LOAN, collateralMethod: "claim_only" });
    await world.runner.runDue();

    const done = await saga();
    expect(done).toMatchObject({ step: 11, state: "completed" });
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.coreBanking.paid.size).toBe(1);
    // No one-time key, no nonce, no pledge request, no signature.
    expect((await database.pool.query("select id from one_time_keys")).rows).toHaveLength(0);
    expect(await claimRow()).toMatchObject({ status: "registered", nonce: null, claim_commitment: null });
    expect(world.platform.pledgeRequests).toHaveLength(0);
    expect(world.platform.witnesses).toHaveLength(0);
    expect(done.data.oneTimeKey).toBeUndefined();
    expect((await loanRow())?.enforceable_after).toBeNull();
    expect((await events(done.id)).map((event) => event.to_state)).toEqual([
      "running:2",
      "running:3",
      "awaiting_approval:4",
      "running:5",
      "running:6",
      "running:11",
      "completed:11",
    ]);
  });

  it("claim-only loans (#65): a case from the bank's own loan system needs no title", async () => {
    world = await sagaWorld(database.db, { cardano: null });
    const opened = await database.db.transaction((tx) =>
      openCase(tx, world.deps, {
        source: "loan_system",
        case: { reference: "LN-2027-0042", carrierCode: "demo", blNumber: BL_NUMBER },
      }),
    );
    expect(opened.created).toBe(true);
    // The same reference again opens nothing.
    const again = await database.db.transaction((tx) =>
      openCase(tx, world.deps, {
        source: "loan_system",
        case: { reference: "LN-2027-0042", carrierCode: "DEMO", blNumber: BL_NUMBER },
      }),
    );
    expect(again).toEqual({ sagaId: opened.sagaId, created: false });

    await world.runner.runDue();
    let row = await saga("loan-system:LN-2027-0042");
    expect(row).toMatchObject({ step: 4, state: "awaiting_approval" });
    expect(row.data).toMatchObject({ source: "loan_system", carrierCode: "DEMO", verified: "no_title" });
    expect(world.platform.lookups).toEqual([{ carrierCode: "DEMO", blNumber: normaliseBlNumber(BL_NUMBER) }]);

    // It cannot pledge: there is no verified title.
    await expect(approveLoan(world.deps, row.id, LOAN)).rejects.toMatchObject({
      code: "pledge_not_configured",
    });
    await approveLoan(world.deps, row.id, { ...LOAN, collateralMethod: "claim_only" });
    await world.runner.runDue();
    row = await saga("loan-system:LN-2027-0042");
    expect(row).toMatchObject({ step: 11, state: "completed" });
    expect(world.coreBanking.paid.size).toBe(1);
    // The platform was told nothing about it: it is the bank's own case.
    expect(world.platform.declines).toHaveLength(0);
    expect(world.platform.pledgeRequests).toHaveLength(0);
  });

  it("claim-only loans (#65): the same shipment at a second bank is refused, though no title is pledged", async () => {
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, { ...LOAN, collateralMethod: "claim_only" });
    await world.runner.runDue();
    expect((await saga()).state).toBe("completed");
    // The title is still Active on Cardano: only Midnight knows.
    expect((await world.chain.titleByToken(TITLE_ID))?.datum.status.kind).toBe("Active");

    // The same node sees the same shipment again, as another request.
    world.financingRequest({ id: "2d1e8c74-5b3a-4e9f-8c77-3b4a5f6e7d8c", eventId: "evt-second" });
    await world.runner.pollIntake();
    await world.runner.runDue();
    expect(await saga("2d1e8c74-5b3a-4e9f-8c77-3b4a5f6e7d8c")).toMatchObject({ step: 3, state: "refused" });
  });

  it("a case without a title and without a carrier code is unverified", async () => {
    await database.pool.query(
      "insert into inbox (request_id, source, instrument, bl_number) values ('loan-system:X', 'loan_system', 'bill_of_lading', $1)",
      [BL_NUMBER],
    );
    await database.pool.query(
      `insert into sagas (financing_request_id, step, state, data) values ('loan-system:X', 2, 'running', '{"source":"loan_system"}')`,
    );
    await world.runner.runDue();
    expect((await saga("loan-system:X")).data.refusal?.code).toBe("unverified_needs_carrier_confirmation");
  });

  it("tries again when the platform does not answer, and goes on when it refuses the bill lookup", async () => {
    world = await sagaWorld(database.db, { cardano: null });
    await database.db.transaction((tx) =>
      openCase(tx, world.deps, {
        source: "loan_system",
        case: { reference: "LN-1", carrierCode: "DEMO", blNumber: BL_NUMBER },
      }),
    );
    world.platform.failNext.blLookup = new PlatformUnavailable(4, "HTTP 503");
    await world.runner.runDue();
    expect(await saga("loan-system:LN-1")).toMatchObject({
      step: 2,
      attempts: 1,
      last_error: "platform:unavailable",
    });

    world.platform.failNext.blLookup = new PlatformProblem(404, { title: "Not found" });
    world.clock.advance(6_000);
    await world.runner.runDue();
    const row = await saga("loan-system:LN-1");
    expect(row).toMatchObject({ step: 4, state: "awaiting_approval" });
    expect((await events(row.id)).find((event) => event.detail.verified === "no_title")?.detail.lookup).toBe(
      "unavailable",
    );
  });

  it("a bill the platform knows two titles for is refused: the bank lends against neither", async () => {
    world = await sagaWorld(database.db, { cardano: null });
    await database.db.transaction((tx) =>
      openCase(tx, world.deps, {
        source: "loan_system",
        case: { reference: "LN-2", carrierCode: "DEMO", blNumber: BL_NUMBER },
      }),
    );
    world.platform.failNext.blLookup = new SeveralTitlesForBill(2);
    await world.runner.runDue();
    const row = await saga("loan-system:LN-2");
    expect(row.data.refusal?.code).toBe("several_titles_for_bill");
    expect(row.step).not.toBe(4);
  });

  it("two runners never run the same saga at the same moment", async () => {
    world.financingRequest();
    await world.runner.pollIntake();
    // Two processes of the same bank, on the same database.
    const second = await sagaWorld(database.db);
    const ran = await Promise.all([
      world.runner.runOne(),
      second.runner.runOne(),
      world.runner.runOne(),
      second.runner.runOne(),
    ]);
    // Step 2 ran once: the others found the saga locked, or already past it.
    const trail = await events((await saga()).id);
    expect(trail.filter((event) => event.from_state === "running:2")).toHaveLength(1);
    expect(ran.filter(Boolean).length).toBeGreaterThanOrEqual(1);
    expect(new Set(trail.map((event) => `${event.from_state}>${event.to_state}`)).size).toBe(trail.length);
  });

  it("holds a saga that throws for a retry, with a code and never the error's words", async () => {
    world.financingRequest();
    await world.runner.pollIntake();
    world.chain.titleByToken = () => Promise.reject(new Error(`could not read ${BL_NUMBER} from the chain`));
    await world.runner.runDue();
    const row = await saga();
    expect(row).toMatchObject({ step: 2, state: "running", attempts: 1, last_error: "Error" });
    expect(JSON.stringify([await events(row.id), await audits(row.id), world.log])).not.toContain(BL_NUMBER);
  });

  it("refuses a title that changed between verification and the pledge", async () => {
    const waiting = await toApproval();
    await approveLoan(world.deps, waiting.id, LOAN);
    // Steps 5, 6 and 7; then the holder transfers the title away before the policy runs.
    await world.runner.runOne();
    await world.runner.runOne();
    await world.runner.runOne();
    expect((await saga()).step).toBe(8);
    world.chain.setTitle(
      TITLE_ID,
      titleOnChain({ ...TITLE_DATUM, holder: "0b".repeat(28) }, { txHash: "77".repeat(32), outputIndex: 0 }),
    );
    await world.runner.runOne();
    const row = await saga();
    expect(row.step).toBe(10);
    expect(row.data.refusal).toEqual({
      code: "signing_policy",
      reasons: ["title_changed_since_verification"],
    });
    expect(world.platform.witnesses).toHaveLength(0);
    void TITLE_REF;
    void STRANGER_ADDRESS;
  });
});
