/*
 * What the worker's platform tests share (issue #33): a real PostgreSQL database with the
 * platform's migrations, a chain that exists only in memory, and a log that keeps its lines.
 *
 * No test here reaches a network. `FakeChain` is a `ChainReader` over blocks the test adds and
 * removes; it is not Koios and holds no answer Koios sent.
 */
import type {
  AssetTx,
  ChainOutput,
  ChainReader,
  ChainTip,
  ChainTx,
  PolicyAsset,
} from "@clearshade/api/chain";
import { createDb, runMigrations, type Db } from "@clearshade/api/db";
import {
  encodeRegistryDatum,
  encodeTitleDatum,
  toCbor,
  type RegistryDatum,
  type TitleDatum,
} from "@clearshade/cardano/codecs";

import { createTestDatabase, findTestDatabase, type TestDatabase } from "../../../api/test/db/harness.js";
import type { IndexTargets } from "../../src/indexer/targets.js";
import type { Log } from "../../src/runtime/logger.js";

/** Whether the database tests can run: skipped with a line on stderr locally, an error on CI. */
export const findDatabase = () =>
  findTestDatabase(process.env, (line) =>
    process.stderr.write(`${line.replace("[@clearshade/api]", "[@clearshade/worker]")}\n`),
  );

export const hex = (byte: number, bytes: number) => byte.toString(16).padStart(2, "0").repeat(bytes);

export const REGISTRY_POLICY = hex(0xba, 28);
export const TITLE_POLICY = hex(0x1e, 28);
export const REGISTRY_ADDRESS = "addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g";
/** A made-up address for the title script in tests: any text, the indexer compares it and nothing more. */
export const TITLE_ADDRESS = "addr_test1_title_script_of_the_tests";
export const ELSEWHERE = "addr_test1_some_wallet_of_the_tests";
export const REGISTRY_NAME = "7265676973747279";

export const TARGETS: IndexTargets = {
  network: "preprod",
  registry: { policyId: REGISTRY_POLICY, assetName: REGISTRY_NAME, address: REGISTRY_ADDRESS },
  title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
};

export const CARRIER_KEY = hex(0x0c, 28);
export const EXPORTER_KEY = hex(0x0e, 28);
export const IMPORTER_KEY = hex(0x1a, 28);
export const LENDER_KEY = hex(0x1f, 28);

export const registryDatum = (version = 1): RegistryDatum => ({
  version,
  carriers: [{ keyHash: CARRIER_KEY, code: "DEMO" }],
  banks: [hex(0xb1, 28)],
  admins: [hex(0xad, 28)],
  threshold: 1,
});

export const pledge = () => ({
  lender: LENDER_KEY,
  claimCommitment: hex(0xc1, 32),
  reportHash: hex(0xe7, 32),
  enforceableAfter: 1_800_000_000_000n,
});

export const titleDatum = (
  status: TitleDatum["status"] = { kind: "Active" },
  holder = EXPORTER_KEY,
): TitleDatum => ({
  version: 1n,
  carrier: CARRIER_KEY,
  blCommitment: hex(0xb1, 32),
  docCommitment: hex(0xd1, 32),
  holder,
  status,
});

export type OutputSpec = {
  address: string;
  assets?: { policyId: string; assetName: string; quantity: bigint }[];
  /** A datum to encode, raw CBOR in hexadecimal, or nothing. */
  title?: TitleDatum;
  registry?: RegistryDatum;
  rawDatum?: string;
};
/** `hash` is given only to put a transaction that was rolled back into a later block again. */
export type TxSpec = {
  hash?: string;
  spends?: { txHash: string; outputIndex: number }[];
  outputs: OutputSpec[];
};

type Block = {
  hash: string;
  height: number;
  slot: number;
  txs: (ChainTx & { spends: { txHash: string; outputIndex: number }[] })[];
};

/** A chain in memory: blocks of transactions that a test adds, and removes to stage a rollback. */
export class FakeChain implements ChainReader {
  private blocks: Block[] = [];
  private counter = 0;
  /** How many times each method was asked: a test can see that nothing was read needlessly. */
  readonly asked: Record<string, number> = {};

  private next(): string {
    this.counter += 1;
    return this.counter.toString(16).padStart(64, "0");
  }

  get height(): number {
    return 1000 + this.blocks.length;
  }

  /** Adds a block with these transactions, in this order. Returns their hashes. */
  addBlock(...specs: TxSpec[]): string[] {
    const height = this.height + 1;
    const block: Block = { hash: this.next().replace(/^00/, "bb"), height, slot: height * 20, txs: [] };
    for (const [txIndex, spec] of specs.entries()) {
      const hash = spec.hash ?? this.next();
      block.txs.push({
        hash,
        blockHash: block.hash,
        blockHeight: height,
        slot: block.slot,
        txIndex,
        blockTime: new Date(Date.UTC(2026, 11, 10) + height * 20_000),
        spends: spec.spends ?? [],
        outputs: spec.outputs.map((output, outputIndex) => ({
          txHash: hash,
          outputIndex,
          address: output.address,
          lovelace: 2_000_000n,
          assets: output.assets ?? [],
          inlineDatum:
            output.rawDatum ??
            (output.title !== undefined
              ? toCbor(encodeTitleDatum(output.title))
              : output.registry !== undefined
                ? toCbor(encodeRegistryDatum(output.registry))
                : null),
        })),
      });
    }
    this.blocks.push(block);
    return block.txs.map((tx) => tx.hash);
  }

  /** Adds empty blocks: time passes. */
  advance(blocks: number): void {
    for (let n = 0; n < blocks; n += 1) this.addBlock();
  }

  /** Removes the latest blocks, as a rollback does. Returns the transactions that were in them. */
  rollback(blocks: number): TxSpec[] {
    const removed = this.blocks.splice(this.blocks.length - blocks, blocks);
    return removed.flatMap((block) =>
      block.txs.map((tx) => ({
        hash: tx.hash,
        spends: tx.spends,
        outputs: tx.outputs.map((output) => ({
          address: output.address,
          assets: output.assets,
          ...(output.inlineDatum === null ? {} : { rawDatum: output.inlineDatum }),
        })),
      })),
    );
  }

  private all() {
    return this.blocks.flatMap((block) => block.txs);
  }
  private spent(): Set<string> {
    return new Set(this.all().flatMap((tx) => tx.spends.map((ref) => `${ref.txHash}#${ref.outputIndex}`)));
  }
  private unspent(): ChainOutput[] {
    const spent = this.spent();
    return this.all()
      .flatMap((tx) => tx.outputs)
      .filter((output) => !spent.has(`${output.txHash}#${output.outputIndex}`));
  }
  private count(method: string) {
    this.asked[method] = (this.asked[method] ?? 0) + 1;
  }

  tip(): Promise<ChainTip> {
    this.count("tip");
    const last = this.blocks.at(-1);
    return Promise.resolve({ hash: last?.hash ?? hex(0, 32), height: this.height, slot: this.height * 20 });
  }

  policyAssets(policyId: string): Promise<PolicyAsset[]> {
    this.count("policyAssets");
    const supply = new Map<string, bigint>();
    for (const tx of this.all())
      for (const output of tx.outputs)
        for (const asset of output.assets) if (asset.policyId === policyId) supply.set(asset.assetName, 0n);
    for (const output of this.unspent())
      for (const asset of output.assets)
        if (asset.policyId === policyId)
          supply.set(asset.assetName, (supply.get(asset.assetName) ?? 0n) + asset.quantity);
    return Promise.resolve([...supply].map(([assetName, quantity]) => ({ assetName, quantity })));
  }

  scriptUtxos(address: string): Promise<ChainOutput[]> {
    this.count("scriptUtxos");
    return Promise.resolve(this.unspent().filter((output) => output.address === address));
  }

  assetTxs(policyId: string, assetName: string): Promise<AssetTx[]> {
    this.count("assetTxs");
    const holds = (output: ChainOutput) =>
      output.assets.some((asset) => asset.policyId === policyId && asset.assetName === assetName);
    const byRef = new Map(
      this.all()
        .flatMap((tx) => tx.outputs)
        .map((output) => [`${output.txHash}#${output.outputIndex}`, output]),
    );
    return Promise.resolve(
      this.all()
        .filter(
          (tx) =>
            tx.outputs.some(holds) ||
            tx.spends.some((ref) => {
              const output = byRef.get(`${ref.txHash}#${ref.outputIndex}`);
              return output !== undefined && holds(output);
            }),
        )
        .map((tx) => ({ txHash: tx.hash, blockHeight: tx.blockHeight })),
    );
  }

  tx(hash: string): Promise<ChainTx | null> {
    this.count("tx");
    const found = this.all().find((tx) => tx.hash === hash);
    if (found === undefined) return Promise.resolve(null);
    const { spends: _spends, ...tx } = found;
    void _spends;
    return Promise.resolve(tx);
  }

  async txUtxos(hash: string): Promise<ChainOutput[] | null> {
    return (await this.tx(hash))?.outputs ?? null;
  }
}

/** One title token. */
export const token = (titleId: string, quantity = 1n) => ({
  policyId: TITLE_POLICY,
  assetName: titleId,
  quantity,
});

export type Line = { level: "info" | "warn" | "error"; message: string } & Record<string, unknown>;

/** A log that keeps its lines. */
export function collectLog(): Log & { lines: Line[]; alerts(): string[] } {
  const lines: Line[] = [];
  const at =
    (level: Line["level"]) =>
    (fields: Record<string, unknown>, message: string): void => {
      lines.push({ ...fields, level, message });
    };
  return {
    lines,
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    alerts: () => lines.flatMap((line) => (typeof line.alert === "string" ? [line.alert] : [])),
  };
}

export type WorkerDatabase = {
  database: TestDatabase;
  /** As the role the worker runs as. */
  db: Db;
  /** Organisation IDs by slug: carrier, exporter, importer, bank-a, bank-b. */
  org: Record<string, string>;
  /** The platform's row for a title the carrier issued through the API: status `issuing`, nothing of the chain yet. */
  issueTitle(titleId: string, blNumber: string): Promise<void>;
  feed(): Promise<
    {
      audience: string;
      type: string;
      titleId: string | null;
      subjectId: string | null;
      data: Record<string, unknown>;
    }[]
  >;
  drop(): Promise<void>;
};

/** A fresh, migrated database with a carrier, an exporter, an importer and two banks. Every name is made up. */
export async function workerDatabase(url: string): Promise<WorkerDatabase> {
  const database = await createTestDatabase(url);
  await runMigrations(database.owner);
  const admin = database.admin;
  const org: Record<string, string> = {};
  for (const [slug, name, kind, code] of [
    ["carrier", "Demo Ocean Line", "carrier", "DEMO"],
    ["exporter", "Demo Tea Exports", "exporter", null],
    ["importer", "Demo Imports", "importer", null],
    ["bank-a", "Bank A (Colombo)", "bank", null],
    ["bank-b", "Bank B (Colombo)", "bank", null],
  ] as const) {
    const inserted = await admin.query<{ id: string }>(
      "insert into organisations (slug, name, kind, carrier_code) values ($1, $2, $3, $4) returning id",
      [slug, name, kind, code],
    );
    org[slug] = inserted.rows[0]?.id ?? "";
  }
  let salt = 0x50;
  return {
    database,
    db: createDb(database.app),
    org,
    issueTitle: async (titleId, blNumber) => {
      salt += 1;
      await admin.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $4, $5, 'DEMO', $6, '{}', $7, $8, $9)`,
        [
          titleId,
          org.carrier,
          CARRIER_KEY,
          EXPORTER_KEY,
          blNumber,
          blNumber.replace(/[^A-Z0-9]/g, ""),
          hex(salt, 32),
          hex(salt + 0x40, 32),
          hex(0xc2, 32),
        ],
      );
    },
    feed: async () => {
      const slugOf = Object.fromEntries(Object.entries(org).map(([slug, id]) => [id, slug]));
      const rows = await admin.query<{
        audience_org_id: string;
        type: string;
        title_id: string | null;
        subject_id: string | null;
        data: Record<string, unknown>;
      }>("select audience_org_id, type, title_id, subject_id, data from events order by id");
      return rows.rows.map((row) => ({
        audience: slugOf[row.audience_org_id] ?? row.audience_org_id,
        type: row.type,
        titleId: row.title_id,
        subjectId: row.subject_id,
        data: row.data,
      }));
    },
    drop: () => database.drop(),
  };
}

/** Who holds which key in these tests. The real answer comes from custody's records. */
export const organisationOfKeyHash = (org: Record<string, string>) => (keyHash: string) =>
  Promise.resolve(
    keyHash === EXPORTER_KEY
      ? (org.exporter ?? null)
      : keyHash === IMPORTER_KEY
        ? (org.importer ?? null)
        : null,
  );
