import type { TitleDatum } from "@clearshade/cardano/codecs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runIndexer } from "../../src/indexer/run.js";
import {
  collectLog,
  ELSEWHERE,
  EXPORTER_KEY,
  FakeChain,
  findDatabase,
  hex,
  IMPORTER_KEY,
  LENDER_KEY,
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

const ACTIVE: TitleDatum["status"] = { kind: "Active" };
const PLEDGED: TitleDatum["status"] = { kind: "Pledged", pledge: pledge() };
const terms = (buyer = IMPORTER_KEY) => ({
  buyer,
  expiresAt: 1_800_000_000_000n,
  settlement: { kind: "BankConfirmed" as const, buyerBank: hex(0xb3, 28), termsHash: hex(0x7e, 32) },
});
const listed = (withPledge: boolean): TitleDatum["status"] => ({
  kind: "Listed",
  pledge: withPledge ? pledge() : null,
  terms: terms(),
});

describe.skipIf(!found.ok)("indexing titles", () => {
  let base: WorkerDatabase;
  let chain: FakeChain;
  let log: ReturnType<typeof collectLog>;
  let serial = 0;
  let titleId = "";

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
  });
  afterAll(async () => {
    await base?.drop();
  });
  beforeEach(async () => {
    // A new title for each test, on a chain of its own, with nothing left of the test before.
    await base.database.admin.query("truncate events, titles cascade");
    serial += 1;
    titleId = hex(0xa0 + serial, 32);
    await base.issueTitle(titleId, `DEMO 0001${String(serial).padStart(2, "0")}`);
    chain = new FakeChain();
    log = collectLog();
  });

  const run = () =>
    runIndexer({
      db: base.db,
      chain,
      // Titles only: the registry has tests of its own.
      targets: { ...TARGETS, registry: null },
      log,
      rollbackWindowBlocks: 20,
      organisationOfKeyHash: organisationOfKeyHash(base.org),
    });
  const title = async (id = titleId) =>
    (
      await base.database.admin.query<Record<string, unknown>>("select * from titles where title_id = $1", [
        id,
      ])
    ).rows[0];
  const kinds = async (id = titleId) =>
    (
      await base.database.admin.query<{ kind: string }>(
        "select kind from title_events where title_id = $1 order by block_height, tx_index",
        [id],
      )
    ).rows.map((row) => row.kind);
  const feed = async (id = titleId) => (await base.feed()).filter((event) => event.titleId === id);

  /** Moves the title: spends the output it is in and makes a new one with this datum. */
  let at = { txHash: "", outputIndex: 0 };
  const mint = (datum = titleDatum()) => {
    const [txHash] = chain.addBlock({
      outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: datum }],
    });
    at = { txHash: txHash ?? "", outputIndex: 0 };
    return at.txHash;
  };
  const move = (datum: TitleDatum) => {
    const [txHash] = chain.addBlock({
      spends: [at],
      outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: datum }],
    });
    at = { txHash: txHash ?? "", outputIndex: 0 };
    return at.txHash;
  };
  const burn = () => chain.addBlock({ spends: [at], outputs: [{ address: ELSEWHERE }] })[0] ?? "";

  it("a new title: the row gets the chain's state, and the carrier and the exporter hear title.issued", async () => {
    const txHash = mint();
    const report = await run();
    expect(report.titles).toMatchObject({ reconciled: 1, unknown: 0 });
    const tx = await chain.tx(txHash);
    expect(await title()).toMatchObject({
      status: "active",
      holder_key_hash: EXPORTER_KEY,
      utxo_tx_hash: txHash,
      utxo_index: 0,
      last_tx_hash: txHash,
      block_hash: tx?.blockHash,
      block_height: String(tx?.blockHeight),
      datum: { version: "1", holder: EXPORTER_KEY, status: { kind: "Active" } },
    });
    expect(await kinds()).toEqual(["issued"]);
    expect(await feed()).toEqual([
      {
        audience: "carrier",
        type: "title.issued",
        titleId,
        subjectId: txHash,
        data: { txHash, status: "active" },
      },
      {
        audience: "exporter",
        type: "title.issued",
        titleId,
        subjectId: txHash,
        data: { txHash, status: "active" },
      },
    ]);
  });

  it("names each change of the issue's table from the datum before and the datum after", async () => {
    const steps: [TitleDatum, string][] = [
      [titleDatum(ACTIVE, EXPORTER_KEY), "issued"],
      [titleDatum(PLEDGED, EXPORTER_KEY), "pledged"],
      [titleDatum(ACTIVE, EXPORTER_KEY), "pledge_released"],
      [titleDatum(PLEDGED, EXPORTER_KEY), "pledged"],
      [titleDatum(listed(true), EXPORTER_KEY), "listed"],
      [titleDatum(PLEDGED, EXPORTER_KEY), "listing_cancelled"],
      [titleDatum(ACTIVE, LENDER_KEY), "enforced"],
      [titleDatum(ACTIVE, EXPORTER_KEY), "transferred"],
      [titleDatum(listed(false), EXPORTER_KEY), "listed"],
      [titleDatum(ACTIVE, IMPORTER_KEY), "sold"],
    ];
    const seen: string[] = [];
    for (const [index, [datum, kind]] of steps.entries()) {
      if (index === 0) mint(datum);
      else move(datum);
      await run();
      seen.push((await kinds()).at(-1) ?? "");
      expect(seen.at(-1), `step ${index}`).toBe(kind);
    }
    expect(await title()).toMatchObject({ status: "active", holder_key_hash: IMPORTER_KEY });
    burn();
    await run();
    expect(await kinds()).toEqual([...steps.map(([, kind]) => kind), "surrendered"]);
    expect(await title()).toMatchObject({ status: "surrendered", utxo_tx_hash: null, utxo_index: null });
    expect(log.alerts()).toEqual([]);
  });

  it("two changes between two polls give two events, in chain order", async () => {
    mint();
    await run();
    const pledgedIn = move(titleDatum(PLEDGED));
    const releasedIn = move(titleDatum(ACTIVE));
    await run();
    expect(await kinds()).toEqual(["issued", "pledged", "pledge_released"]);
    const carrier = (await feed()).filter((event) => event.audience === "carrier");
    expect(carrier.map((event) => [event.type, event.subjectId])).toEqual([
      ["title.issued", expect.any(String)],
      ["title.pledged", pledgedIn],
      ["title.pledge_released", releasedIn],
    ]);
    expect(await title()).toMatchObject({ status: "active", last_tx_hash: releasedIn });
  });

  it("two changes in one block are told apart by their place in the block", async () => {
    const minted = mint();
    await run();
    // Pledged and released in the same block: the second transaction spends the first one's output.
    const [first, second] = chain.addBlock(
      {
        hash: hex(0x71, 32),
        spends: [at],
        outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: titleDatum(PLEDGED) }],
      },
      {
        hash: hex(0x72, 32),
        spends: [{ txHash: hex(0x71, 32), outputIndex: 0 }],
        outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], title: titleDatum(ACTIVE) }],
      },
    );
    await run();
    expect(await kinds()).toEqual(["issued", "pledged", "pledge_released"]);
    expect(await title()).toMatchObject({ status: "active", last_tx_hash: second });
    expect(first).not.toBe(minted);
  });

  it("never indexes an output at the title address with a copied datum and no title token", async () => {
    const minted = mint();
    // Forged: the same datum, no token. And one with a token of another policy named like the title.
    chain.addBlock({
      outputs: [
        { address: TITLE_ADDRESS, title: titleDatum(PLEDGED, LENDER_KEY) },
        {
          address: TITLE_ADDRESS,
          assets: [{ policyId: hex(0x66, 28), assetName: titleId, quantity: 1n }],
          title: titleDatum(ACTIVE, LENDER_KEY),
        },
      ],
    });
    await run();
    expect(await title()).toMatchObject({
      status: "active",
      holder_key_hash: EXPORTER_KEY,
      utxo_tx_hash: minted,
    });
    expect(await kinds()).toEqual(["issued"]);
    expect((await feed()).map((event) => event.type)).toEqual(["title.issued", "title.issued"]);
    // And a forged output for a title that was never minted leaves its row as it was.
    const other = hex(0x99, 32);
    await base.issueTitle(other, "DEMO 000999");
    chain.addBlock({ outputs: [{ address: TITLE_ADDRESS, title: titleDatum() }] });
    await run();
    expect(await title(other)).toMatchObject({ status: "issuing", utxo_tx_hash: null, datum: null });
  });

  it("records a datum that does not decode as invalid_datum, writes no event for it, and guesses nothing", async () => {
    mint();
    await run();
    const [bad] = chain.addBlock({
      spends: [at],
      outputs: [{ address: TITLE_ADDRESS, assets: [token(titleId)], rawDatum: "d87980" }],
    });
    at = { txHash: bad ?? "", outputIndex: 0 };
    await run();
    expect(await title()).toMatchObject({
      status: "invalid_datum",
      last_tx_hash: bad,
      datum: null,
      // The last holder that was read stays: no holder is made up.
      holder_key_hash: EXPORTER_KEY,
    });
    expect(await kinds()).toEqual(["issued"]);
    expect(log.alerts()).toEqual(["title-datum-invalid"]);
    const events = (await feed()).length;

    // A readable datum afterwards does not make the title readable again: what happened in between is unknown.
    move(titleDatum(PLEDGED));
    await run();
    expect(await title()).toMatchObject({ status: "invalid_datum" });
    expect(await kinds()).toEqual(["issued"]);
    expect((await feed()).length).toBe(events);
  });

  it("raises title-escaped when the token is outside the title script, and one for a second token beside it", async () => {
    mint();
    await run();
    chain.addBlock({
      spends: [at],
      outputs: [{ address: ELSEWHERE, assets: [token(titleId)], title: titleDatum() }],
    });
    await run();
    expect(await title()).toMatchObject({ status: "invalid_datum" });
    expect(log.alerts()).toEqual(["title-escaped"]);

    serial += 1;
    titleId = hex(0xa0 + serial, 32);
    await base.issueTitle(titleId, "DEMO 000777");
    chain = new FakeChain();
    log = collectLog();
    chain.addBlock({
      outputs: [
        { address: TITLE_ADDRESS, assets: [token(titleId), token(hex(0x55, 32))], title: titleDatum() },
      ],
    });
    await run();
    expect(await title()).toMatchObject({ status: "invalid_datum" });
    expect(log.alerts()).toContain("title-with-other-tokens");
  });

  it("does not index a title the platform did not issue, and says so once", async () => {
    const stranger = hex(0x44, 32);
    chain.addBlock({ outputs: [{ address: TITLE_ADDRESS, assets: [token(stranger)], title: titleDatum() }] });
    expect((await run()).titles).toMatchObject({ unknown: 1, reconciled: 0 });
    await run();
    expect(await title(stranger)).toBeUndefined();
    expect(log.alerts()).toEqual(["title-unknown"]);
  });

  it("writes nothing twice when it runs again, or starts again with nothing in memory", async () => {
    mint();
    move(titleDatum(PLEDGED));
    await run();
    const before = { title: await title(), kinds: await kinds(), feed: await feed() };
    const asked = chain.asked.assetTxs ?? 0;
    await run();
    await run();
    // Nothing changed on chain: the history is not read again, and nothing is written.
    expect(chain.asked.assetTxs ?? 0).toBe(asked);
    expect({ title: await title(), kinds: await kinds(), feed: await feed() }).toEqual(before);

    // A restart: what the worker knows is what the database holds. Forcing a full read finds nothing to add.
    await base.database.admin.query("update titles set utxo_tx_hash = null where title_id = $1", [titleId]);
    await run();
    expect(await kinds()).toEqual(before.kinds);
    expect(await feed()).toEqual(before.feed);
    expect(await title()).toMatchObject({ utxo_tx_hash: at.txHash, status: "pledged" });
  });

  describe("who hears of a title", () => {
    const request = (bank: string, status: string) =>
      base.database.admin.query(
        `with c as (insert into users (email, password_hash, display_name) values ($1, '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'Demo clerk') returning id),
              k as (insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json, report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
                    select $2, id, $4, 'completed', 'pass', '{}', '{}', '{}', $3, repeat('5b', 64), repeat('5c', 32), 'test', 'test', now() from c returning id)
         insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) select $2, $4, $5, id, $6::financing_request_status from k`,
        [
          `clerk-${bank}-${titleId.slice(0, 6)}@demo.clearshade.test`,
          titleId,
          hex(0xe7, 32),
          base.org.exporter,
          base.org[bank],
          status,
        ],
      );

    it("bank B hears nothing of a title bank A financed, and bank A hears of it from then on", async () => {
      mint();
      await run();
      // The exporter asked both banks. Bank A accepted; Bank B's request stays open.
      await request("bank-a", "accepted");
      await request("bank-b", "open");
      const pledgedIn = move(titleDatum(PLEDGED));
      await run();
      const all = await feed();
      expect(
        all
          .filter((event) => event.type === "title.pledged")
          .map((event) => event.audience)
          .sort(),
      ).toEqual(["bank-a", "carrier", "exporter"]);
      expect(all.filter((event) => event.audience === "bank-b")).toEqual([]);
      // No event names the lender or carries its key: an event has the transaction and the status.
      for (const event of all) {
        expect(Object.keys(event.data).sort()).toEqual(["status", "txHash"]);
        expect(JSON.stringify(event)).not.toContain(LENDER_KEY);
        expect(JSON.stringify(event)).not.toMatch(/Bank A|amount|salt/i);
      }
      expect(all.find((event) => event.audience === "bank-a")).toMatchObject({ subjectId: pledgedIn });
    });

    it("tells the buyer of a listing and of the sale, and the holders before and after a sale", async () => {
      mint();
      move(titleDatum(listed(false)));
      move(titleDatum(ACTIVE, IMPORTER_KEY));
      await run();
      const heard = (type: string) =>
        feed().then((all) =>
          all
            .filter((event) => event.type === type)
            .map((event) => event.audience)
            .sort(),
        );
      expect(await heard("title.issued")).toEqual(["carrier", "exporter"]);
      expect(await heard("title.listed")).toEqual(["carrier", "exporter", "importer"]);
      expect(await heard("title.sold")).toEqual(["carrier", "exporter", "importer"]);
    });
  });
});
