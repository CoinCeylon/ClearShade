import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runIndexer } from "../../src/indexer/run.js";
import {
  collectLog,
  FakeChain,
  findDatabase,
  hex,
  organisationOfKeyHash,
  pledge,
  TARGETS,
  TITLE_ADDRESS,
  titleDatum,
  token,
  workerDatabase,
  type WorkerDatabase,
} from "./harness.js";

const found = await findDatabase();

/*
 * Rollbacks (threat T20): a transaction the indexer has seen leaves the chain, or comes back in
 * another block. The chain here is in memory; `rollback(n)` removes its latest blocks.
 */
describe.skipIf(!found.ok)("rollbacks", () => {
  let base: WorkerDatabase;
  let chain: FakeChain;
  let log: ReturnType<typeof collectLog>;
  let titleId = "";
  let serial = 0;
  let at = { txHash: "", outputIndex: 0 };

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
  });
  afterAll(async () => {
    await base?.drop();
  });
  beforeEach(async () => {
    await base.database.admin.query("truncate events, titles cascade");
    serial += 1;
    titleId = hex(0xc0 + serial, 32);
    await base.issueTitle(titleId, `DEMO 0002${String(serial).padStart(2, "0")}`);
    chain = new FakeChain();
    log = collectLog();
    const [txHash] = chain.addBlock({
      outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: titleDatum() }],
    });
    at = { txHash: txHash ?? "", outputIndex: 0 };
  });

  const run = (rollbackWindowBlocks = 20) =>
    runIndexer({
      db: base.db,
      chain,
      targets: { ...TARGETS, registry: null },
      log,
      rollbackWindowBlocks,
      organisationOfKeyHash: organisationOfKeyHash(base.org),
    });
  const pledgeIt = () => {
    const [txHash] = chain.addBlock({
      spends: [at],
      outputs: [
        {
          address: TITLE_ADDRESS,
          assets: [token(titleId)],
          title: titleDatum({ kind: "Pledged", pledge: pledge() }),
        },
      ],
    });
    return txHash ?? "";
  };
  const title = async () =>
    (
      await base.database.admin.query<Record<string, unknown>>("select * from titles where title_id = $1", [
        titleId,
      ])
    ).rows[0];
  const stored = async () =>
    (
      await base.database.admin.query<{ kind: string; tx_hash: string; block_hash: string }>(
        "select kind, tx_hash, block_hash from title_events where title_id = $1 order by block_height, tx_index",
        [titleId],
      )
    ).rows;
  const carrierFeed = async () =>
    (await base.feed())
      .filter((event) => event.audience === "carrier")
      .map((event) => [event.type, event.subjectId, event.data]);

  it("a transaction that was indexed and is gone: its event is removed, the title is as before, title.resynced is sent", async () => {
    await run();
    const pledgedIn = pledgeIt();
    await run();
    expect(await title()).toMatchObject({ status: "pledged", last_tx_hash: pledgedIn });
    expect((await stored()).map((event) => event.kind)).toEqual(["issued", "pledged"]);

    chain.rollback(1);
    await run();
    expect(await title()).toMatchObject({
      status: "active",
      last_tx_hash: at.txHash,
      utxo_tx_hash: at.txHash,
      datum: { status: { kind: "Active" } },
    });
    expect((await stored()).map((event) => event.kind)).toEqual(["issued"]);
    // The feed keeps what was said and adds the correction: the pledge is withdrawn, the title is active.
    expect(await carrierFeed()).toEqual([
      ["title.issued", at.txHash, { txHash: at.txHash, status: "active" }],
      ["title.pledged", pledgedIn, { txHash: pledgedIn, status: "pledged" }],
      ["title.resynced", null, { status: "active", withdrawn: [pledgedIn] }],
    ]);
    expect(
      (await base.feed()).filter((event) => event.type === "title.resynced").map((event) => event.audience),
    ).toEqual(["carrier", "exporter"]);
  });

  it("the same transaction confirms again in another block: one event, with the new block, and it is not announced twice", async () => {
    await run();
    const pledgedIn = pledgeIt();
    await run();
    const before = (await stored())[1];

    // The block is replaced: an empty block first, then the same transaction one block later.
    const removed = chain.rollback(1);
    chain.advance(1);
    chain.addBlock(...removed);
    const again = await chain.tx(pledgedIn);
    expect(again?.blockHash).not.toBe(before?.block_hash);

    await run();
    const events = await stored();
    expect(events.map((event) => event.kind)).toEqual(["issued", "pledged"]);
    expect(events[1]).toEqual({ kind: "pledged", tx_hash: pledgedIn, block_hash: again?.blockHash });
    expect(await title()).toMatchObject({
      status: "pledged",
      block_hash: again?.blockHash,
      last_tx_hash: pledgedIn,
    });
    // Nothing was withdrawn in the end, and title.pledged is in the feed once.
    expect(await carrierFeed()).toEqual([
      ["title.issued", at.txHash, expect.anything()],
      ["title.pledged", pledgedIn, expect.anything()],
      ["title.resynced", null, { status: "pledged", withdrawn: [] }],
    ]);
  });

  it("sees the rollback at the next poll even if it was not running in between, then the later confirmation", async () => {
    await run();
    const pledgedIn = pledgeIt();
    await run();
    const removed = chain.rollback(1);
    // First poll after the rollback: the transaction is nowhere.
    await run();
    expect(await title()).toMatchObject({ status: "active" });
    // It confirms later, under another block.
    chain.advance(2);
    chain.addBlock(...removed);
    await run();
    expect(await title()).toMatchObject({ status: "pledged", last_tx_hash: pledgedIn });
    expect((await stored()).map((event) => event.kind)).toEqual(["issued", "pledged"]);
    // Announced once, withdrawn once; the second confirmation is the same transaction and is not announced again.
    expect((await carrierFeed()).map(([type]) => type)).toEqual([
      "title.issued",
      "title.pledged",
      "title.resynced",
    ]);
  });

  it("a mint that is rolled back leaves the title as it was before it was seen: issuing", async () => {
    await run();
    expect(await title()).toMatchObject({ status: "active" });
    chain.rollback(1);
    await run();
    expect(await title()).toMatchObject({
      status: "issuing",
      utxo_tx_hash: null,
      last_tx_hash: null,
      block_hash: null,
      datum: null,
    });
    expect(await stored()).toEqual([]);
    expect((await carrierFeed()).map(([type]) => type)).toEqual(["title.issued", "title.resynced"]);
  });

  it("starts again where the database is: after a restart nothing is repeated and the rollback check still runs", async () => {
    await run();
    const pledgedIn = pledgeIt();
    await run();
    const feed = await base.feed();

    // A new process: a new reader, a new log, nothing in memory. The database is the cursor.
    log = collectLog();
    await run();
    expect(await base.feed()).toEqual(feed);
    expect((await stored()).map((event) => event.tx_hash)).toEqual([at.txHash, pledgedIn]);

    // The rollback happens while the worker is down; the first run after the restart corrects it.
    chain.rollback(1);
    await run();
    expect(await title()).toMatchObject({ status: "active", last_tx_hash: at.txHash });
  });

  it("checks only titles whose latest transaction is within the window", async () => {
    await run();
    chain.advance(30);
    const before = chain.asked.tx ?? 0;
    await run(20);
    expect(chain.asked.tx ?? 0).toBe(before);
    await run(40);
    expect(chain.asked.tx ?? 0).toBe(before + 1);
  });
});
