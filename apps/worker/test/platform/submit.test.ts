import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { jobDefinitions, SUBMIT_EVERY_SECONDS } from "../../src/runtime/jobs.js";
import { runSubmit, type Submitter } from "../../src/submit/submit.js";
import {
  collectLog,
  FakeChain,
  findDatabase,
  hex,
  TARGETS,
  workerDatabase,
  type WorkerDatabase,
} from "./harness.js";

const found = await findDatabase();

/*
 * The worker's `tx-submit`. The node is a function of this file. The rows are written directly,
 * as the platform's transaction service (#32) leaves them when a transaction is signed: a
 * transaction's bytes with one made-up witness, which nothing here verifies.
 */
describe.skipIf(!found.ok)("tx-submit", () => {
  let base: WorkerDatabase;
  let serial = 0;
  const sent: string[] = [];
  let node: (txCbor: string) => Promise<string>;
  let tip = 1_000;

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
  });
  afterAll(async () => {
    await base?.drop();
  });
  beforeEach(async () => {
    await base.database.admin.query("truncate events, transactions cascade");
    sent.length = 0;
    tip = 1_000;
    node = (txCbor) => {
      sent.push(txCbor);
      return Promise.resolve(hex(0x7a, 32));
    };
  });

  const submitter = (): Submitter => ({
    submitTx: (txCbor) => node(txCbor),
    tipSlot: () => Promise.resolve(tip),
    isOutage: (error) => error instanceof Error && error.message === "the provider is down",
  });
  const run = () =>
    runSubmit({
      db: base.db,
      submitter: submitter(),
      log: collectLog(),
      now: () => new Date("2026-12-11T00:00:00Z"),
    });

  /** The smallest transaction there is: an empty body, an empty witness set, valid, no auxiliary data. */
  const UNSIGNED = "84a0a0f5f6";
  async function signed(validToSlot: number | null = 2_000, status = "signed") {
    serial += 1;
    const keyHash = hex(serial, 28);
    const inserted = await base.database.admin.query<{ id: string }>(
      `insert into transactions (purpose, cbor_unsigned, body_hash, tx_hash, status, valid_to_slot, created_by_org, signers, witnesses)
       values ('transfer', $1, $2, $2, $3::transaction_status, $4, $5, $6, $7) returning id`,
      [
        UNSIGNED,
        hex(0x80 + serial, 32),
        status,
        validToSlot,
        base.org["bank-a"],
        JSON.stringify([{ keyHash, role: "feeSponsor", source: "sponsor" }]),
        JSON.stringify({ [keyHash]: { publicKey: hex(0x11, 32), signature: hex(0x22, 64) } }),
      ],
    );
    return inserted.rows[0]?.id ?? "";
  }
  const row = async (id: string) =>
    (
      await base.database.admin.query<{
        status: string;
        error: string | null;
        submitted_at: Date | null;
        history: unknown[];
      }>("select status, error, submitted_at, history from transactions where id = $1", [id])
    ).rows[0];

  it("hands a signed transaction to the node with its stored witness, and marks it submitted once", async () => {
    const id = await signed();
    expect(await run()).toMatchObject({ submitted: 1, failed: 0, retry: 0 });
    // The stored body, with the stored witness written into the witness set.
    expect(sent).toEqual([
      `84a0a100d90102818258 20${hex(0x11, 32)}5840${hex(0x22, 64)}f5f6`.replace(" ", ""),
    ]);
    expect(await row(id)).toMatchObject({ status: "submitted", error: null });
    expect((await row(id))?.submitted_at).not.toBeNull();
    expect((await row(id))?.history).toMatchObject([{ from: "signed", to: "submitted", event: "accepted" }]);
    expect(await base.feed()).toMatchObject([
      { audience: "bank-a", type: "transaction.submitted", subjectId: id },
    ]);
    // A second run finds nothing to send.
    expect(await run()).toMatchObject({ submitted: 0 });
    expect(sent).toHaveLength(1);
  });

  it("leaves it for the next run when the provider is down, and gives up only when the window has passed", async () => {
    const id = await signed(2_000);
    node = () => Promise.reject(new Error("the provider is down"));
    expect(await run()).toMatchObject({ retry: 1 });
    expect(await row(id)).toMatchObject({ status: "signed", error: null });
    // The window passes with the provider still down: it can never be included now.
    tip = 2_000;
    expect(await run()).toMatchObject({ expired: 1 });
    expect(await row(id)).toMatchObject({ status: "expired" });
    expect((await base.feed()).map((event) => event.type)).toEqual(["transaction.expired"]);
  });

  it("takes a node's refusal as final, in the node's own words, and never sends it again", async () => {
    const id = await signed();
    let calls = 0;
    node = () => {
      calls += 1;
      return Promise.reject(new Error("ScriptFailure: the validator said no"));
    };
    expect(await run()).toMatchObject({ failed: 1 });
    expect(await row(id)).toMatchObject({ status: "failed", error: "ScriptFailure: the validator said no" });
    expect(await run()).toMatchObject({ failed: 0, submitted: 0, retry: 0 });
    expect(calls).toBe(1);
  });

  it("does not touch a transaction that is not signed", async () => {
    const built = await signed(2_000, "built");
    const done = await signed(2_000, "submitted");
    expect(await run()).toEqual({ submitted: 0, failed: 0, expired: 0, retry: 0, "not-signed": 0 });
    expect(sent).toEqual([]);
    expect(await row(built)).toMatchObject({ status: "built" });
    expect(await row(done)).toMatchObject({ status: "submitted" });
  });

  it("is a job of the worker only when a node is given, every five seconds", () => {
    const deps = {
      db: base.db,
      chain: new FakeChain(),
      targets: TARGETS,
      log: collectLog(),
      rollbackWindowBlocks: 20,
      organisationOfKeyHash: () => Promise.resolve(null),
      confirmationDepth: 3,
      pollSeconds: 20,
      // No job here sends another: the AI check, which does, is left out.
      queue: { send: () => Promise.resolve(null) },
    };
    expect(jobDefinitions(deps).map((job) => job.name)).toEqual(["cardano-indexer", "tx-confirmations"]);
    const withNode = jobDefinitions({ ...deps, submitter: submitter() });
    expect(withNode.map((job) => job.name)).toEqual(["cardano-indexer", "tx-confirmations", "tx-submit"]);
    expect(withNode.at(-1)?.everySeconds).toBe(SUBMIT_EVERY_SECONDS);
    expect(SUBMIT_EVERY_SECONDS).toBe(5);
  });
});
