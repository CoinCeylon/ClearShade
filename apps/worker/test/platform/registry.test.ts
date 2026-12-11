import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runIndexer } from "../../src/indexer/run.js";
import {
  collectLog,
  FakeChain,
  findDatabase,
  hex,
  organisationOfKeyHash,
  REGISTRY_ADDRESS,
  REGISTRY_NAME,
  REGISTRY_POLICY,
  registryDatum,
  TARGETS,
  workerDatabase,
  type WorkerDatabase,
} from "./harness.js";

const found = await findDatabase();
const NFT = { policyId: REGISTRY_POLICY, assetName: REGISTRY_NAME, quantity: 1n };

describe.skipIf(!found.ok)("indexing the registry", () => {
  let base: WorkerDatabase;
  let chain: FakeChain;
  let log: ReturnType<typeof collectLog>;

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
  });
  afterAll(async () => {
    await base?.drop();
  });
  beforeEach(async () => {
    await base.database.admin.query("delete from registry_state");
    chain = new FakeChain();
    log = collectLog();
  });

  // The registry only: the state of deployments/preprod.json today, where `title` is null.
  const run = () =>
    runIndexer({
      db: base.db,
      chain,
      targets: { ...TARGETS, title: null },
      log,
      rollbackWindowBlocks: 20,
      organisationOfKeyHash: organisationOfKeyHash(base.org),
    });
  const stored = async () =>
    (await base.database.admin.query<Record<string, unknown>>("select * from registry_state")).rows;

  it("stores the datum, the output and the block of the output that holds the auth NFT", async () => {
    const [txHash] = chain.addBlock({
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum() }],
    });
    const report = await run();
    expect(report).toMatchObject({ registry: "indexed", titles: "not-deployed", tipHeight: chain.height });
    const tx = await chain.tx(txHash ?? "");
    expect(await stored()).toMatchObject([
      {
        network: "preprod",
        policy_id: REGISTRY_POLICY,
        utxo_tx_hash: txHash,
        utxo_index: 0,
        datum: registryDatum(),
        datum_version: 1,
        block_hash: tx?.blockHash,
        block_height: String(tx?.blockHeight),
        undecodable_utxo: null,
      },
    ]);
  });

  it("ignores an output at the registry address that does not hold the NFT, whatever its datum", async () => {
    // A copied datum with no token, and one with a token of another policy under the same name.
    chain.addBlock({
      outputs: [
        { address: REGISTRY_ADDRESS, registry: registryDatum(7) },
        {
          address: REGISTRY_ADDRESS,
          assets: [{ policyId: hex(0x66, 28), assetName: REGISTRY_NAME, quantity: 1n }],
          registry: registryDatum(8),
        },
      ],
    });
    expect((await run()).registry).toBe("not-found");
    expect(await stored()).toEqual([]);
    expect(log.alerts()).toEqual(["registry-not-found"]);

    // The real one arrives beside them: it alone is indexed.
    chain.addBlock({ outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(1) }] });
    expect((await run()).registry).toBe("indexed");
    expect(await stored()).toMatchObject([{ datum_version: 1 }]);
  });

  it("follows an update to the new output, and asks the chain for nothing more once it is old", async () => {
    const [first] = chain.addBlock({
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(1) }],
    });
    await run();
    chain.addBlock({
      spends: [{ txHash: first ?? "", outputIndex: 0 }],
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(2) }],
    });
    expect((await run()).registry).toBe("indexed");
    expect(await stored()).toMatchObject([{ datum_version: 2, datum: registryDatum(2) }]);

    expect((await run()).registry).toBe("unchanged");
    chain.advance(25);
    const before = chain.asked.tx ?? 0;
    expect((await run()).registry).toBe("unchanged");
    // Past the rollback window the transaction is not looked up again.
    expect(chain.asked.tx ?? 0).toBe(before);
  });

  it("goes back to the earlier output when the update is rolled back", async () => {
    const [first] = chain.addBlock({
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(1) }],
    });
    chain.addBlock({
      spends: [{ txHash: first ?? "", outputIndex: 0 }],
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(2) }],
    });
    await run();
    expect(await stored()).toMatchObject([{ datum_version: 2 }]);
    chain.rollback(1);
    expect((await run()).registry).toBe("indexed");
    expect(await stored()).toMatchObject([{ datum_version: 1, utxo_tx_hash: first }]);
  });

  it("records an NFT output whose datum does not decode, keeps the last good datum, and guesses nothing", async () => {
    const [first] = chain.addBlock({
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(1) }],
    });
    await run();
    const [bad] = chain.addBlock({
      spends: [{ txHash: first ?? "", outputIndex: 0 }],
      // A list where the registry datum's constructor should be.
      outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT], rawDatum: "9f0102ff" }],
    });
    expect((await run()).registry).toBe("undecodable");
    expect(await stored()).toMatchObject([
      { datum_version: 1, datum: registryDatum(1), utxo_tx_hash: first, undecodable_utxo: `${bad}#0` },
    ]);
    expect(log.alerts()).toEqual(["registry-datum-invalid"]);
    // Said once, not on every run.
    expect((await run()).registry).toBe("undecodable");
    expect(log.alerts()).toEqual(["registry-datum-invalid"]);

    // With no datum at all, and with nothing stored before: nothing is written.
    await base.database.admin.query("delete from registry_state");
    chain = new FakeChain();
    chain.addBlock({ outputs: [{ address: REGISTRY_ADDRESS, assets: [NFT] }] });
    expect((await run()).registry).toBe("undecodable");
    expect(await stored()).toEqual([]);
  });

  it("does not choose between two outputs that both hold an auth NFT", async () => {
    chain.addBlock({
      outputs: [
        { address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(1) },
        { address: REGISTRY_ADDRESS, assets: [NFT], registry: registryDatum(2) },
      ],
    });
    expect((await run()).registry).toBe("ambiguous");
    expect(await stored()).toEqual([]);
  });
});
