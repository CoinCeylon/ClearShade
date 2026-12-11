/*
 * An API with everything #32 needs behind it, for tests: the seeded database, custody with two
 * keys made from a fixed byte source, the builders' own chain in memory (the real validators,
 * evaluated on this machine), a fee sponsor that can really sign, and a folder for sealed files.
 *
 * TEST VALUES ONLY. The fee sponsor's and the lender's keys below are Ed25519 keys made from
 * constant seeds (32 bytes of 0x02, 32 bytes of 0x03). They protect nothing and hold nothing on
 * any network. No test reaches a network: `submitTx` is a function of this file.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { enterpriseKeyAddress, PREPROD_SLOT_CONFIG } from "@clearshade/cardano";
import { blake2b224, hex } from "@clearshade/shared";

import {
  adaUtxo,
  contracts,
  FakeChain,
  registryUtxo,
  settle,
  titleReferenceUtxo,
  depositReferenceUtxo,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { registryDatum } from "../../../../packages/cardano/test/fixtures.js";
import { buildApp, type App, type AppDeps } from "../../src/app.js";
import { createCustody, type Custody } from "../../src/custody/index.js";
import { directoryDocumentFiles } from "../../src/documents/files.js";
import type { FeeSponsor } from "../../src/sponsor/sponsor.js";
import { createTitleActions, custodyReaderOver, type TitleActions } from "../../src/titles/actions.js";
import { bodyHashOf, type KeyWitness } from "../../src/transactions/tx-bytes.js";
import { seededDatabase, type Seeded } from "../auth/harness.js";
import { LogCapture, passingChecks, testConfig } from "../helpers.js";

/** The chain fixture's tip is this moment: Thu 10 Dec 2026 12:00:00 UTC. */
export const NOW = new Date("2026-12-10T12:00:00.000Z");
/** A test value: 32 bytes of 0x4d. The master key of nothing. */
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);
/** A test value: 32 bytes of 0x44. Seals the test's own files. */
const TEST_DOCUMENT_KEY = Buffer.alloc(32, 0x44);

export type TestKey = {
  keyHash: string;
  publicKey: string;
  witness(txHash: string): KeyWitness;
  /** This key's Ed25519 signature over any bytes, in hexadecimal. */
  sign(bytes: Uint8Array): string;
};

/** TEST VALUE: the Ed25519 key whose seed is 32 bytes of `seedByte`. */
export function testKey(seedByte: number): TestKey {
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seedByte)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex");
  return {
    publicKey,
    keyHash: hex(blake2b224(Buffer.from(publicKey, "hex"))),
    witness: (txHash) => ({
      publicKey,
      signature: sign(null, Buffer.from(txHash, "hex"), privateKey).toString("hex"),
    }),
    sign: (bytes) => sign(null, bytes, privateKey).toString("hex"),
  };
}

export const SPONSOR_KEY = testKey(0x02);
export const LENDER_KEY = testKey(0x03);
export const STRANGER_KEY = testKey(0x05);

/** A witness set holding these witnesses, as a wallet returns it from a partial signature. */
export function witnessSet(witnesses: KeyWitness[], tagged = false): string {
  const list = witnesses.map((witness) => `825820${witness.publicKey}5840${witness.signature}`).join("");
  return `a100${tagged ? "d90102" : ""}${(0x80 + witnesses.length).toString(16)}${list}`;
}

function fixedSource(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    const bytes = new Uint8Array(size);
    for (let filled = 0, block = 0; filled < size; block += 1) {
      const part = createHash("sha256").update(`title-test-bytes:${call}:${block}`).digest();
      bytes.set(part.subarray(0, Math.min(part.length, size - filled)), filled);
      filled += part.length;
    }
    return bytes;
  };
}

export type World = {
  seeded: Seeded;
  app: App;
  logs: LogCapture;
  chain: FakeChain;
  custody: Custody;
  actions: TitleActions;
  sponsor: FeeSponsor & { signed: number };
  /** Every transaction handed to the node, in order. */
  submitted: string[];
  org: Record<string, string>;
  user: Record<string, string>;
  carrierKey: string;
  holderKey: string;
  /** Applies a transaction to the chain in memory, as if it had landed. */
  land(txCbor: string): void;
  /** The world's clock. It starts at NOW. */
  now(): Date;
  /** Lets time pass: the platform's clock and the chain's tip move together. */
  advance(ms: number): void;
  close(): Promise<void>;
};

/** How many fee outputs and collateral outputs the test sponsor starts with. */
export const POOL = { fee: 16, collateral: 16 };

export async function titleWorld(
  url: string,
  options: {
    deps?: Partial<AppDeps>;
    env?: Record<string, string>;
    /** Key hashes the registry of this chain lists as banks, besides the fixture's own. */
    banks?: string[];
    /** How long a ConfirmRelease stays valid; the builder's two hours when left out. */
    releaseWindowMs?: number;
  } = {},
): Promise<World> {
  const seeded = await seededDatabase(url);
  const admin = seeded.database.admin;
  const org: Record<string, string> = {};
  const user: Record<string, string> = {};
  for (const row of (await admin.query<{ slug: string; id: string }>("select slug, id from organisations"))
    .rows)
    org[row.slug] = row.id;
  for (const row of (await admin.query<{ email: string; id: string }>("select email, id from users")).rows)
    user[row.email] = row.id;

  // One clock for the platform, custody and the chain's tip. It moves only when a test moves it.
  let at = NOW;
  const now = () => at;
  const sponsorAddress = enterpriseKeyAddress(SPONSOR_KEY.keyHash);
  const txId = (byte: string, last: number) => `${byte.repeat(31)}${last.toString(16).padStart(2, "0")}`;
  const chain = new FakeChain([
    titleReferenceUtxo,
    depositReferenceUtxo,
    ...Array.from({ length: POOL.fee }, (_unused, index) =>
      adaUtxo(sponsorAddress, 20_000_000n, txId("f0", index + 1)),
    ),
    ...Array.from({ length: POOL.collateral }, (_unused, index) =>
      adaUtxo(sponsorAddress, 5_000_000n, txId("f1", index + 1)),
    ),
  ]);
  const random = fixedSource();
  const custody = createCustody({
    db: seeded.db,
    masterKey: { key: TEST_MASTER_KEY, version: 1 },
    chain: custodyReaderOver(chain, contracts),
    titlePolicyId: contracts.title.policyId,
    feeSponsorAddress: sponsorAddress,
    demoMode: false,
    now,
    random,
  });
  const carrierKey = (
    await custody.generateKey({ organisationId: org["demo-ocean-line"] ?? "", purpose: "carrier_member" })
  ).keyHash;
  const holderKey = (
    await custody.generateKey({ organisationId: org["demo-tea-exports"] ?? "", purpose: "holder" })
  ).keyHash;
  // The registry of this chain lists the carrier's custody key under the code of its organisation.
  chain.utxos.push(
    registryUtxo({
      ...registryDatum,
      carriers: [{ keyHash: carrierKey, code: "DEMO" }],
      banks: [...registryDatum.banks, ...(options.banks ?? [])],
    }),
  );

  const sponsor: World["sponsor"] = {
    address: sponsorAddress,
    keyHash: SPONSOR_KEY.keyHash,
    signed: 0,
    witness(txCbor) {
      sponsor.signed += 1;
      // Signs the hash of the body it is given, as a wallet does.
      return Promise.resolve(SPONSOR_KEY.witness(bodyHashOf(txCbor)));
    },
  };
  const actions = createTitleActions({
    db: seeded.db,
    chain,
    contracts,
    slotConfig: PREPROD_SLOT_CONFIG,
    sponsor,
    custody,
    demoMode: false,
    ...(options.releaseWindowMs === undefined ? {} : { releaseWindowMs: options.releaseWindowMs }),
    now,
    random,
  });

  const folder = mkdtempSync(join(tmpdir(), "cs-titles-"));
  const logs = new LogCapture();
  const app = await buildApp(
    testConfig({
      LOG_LEVEL: "trace",
      DOCUMENT_ENCRYPTION_KEY: TEST_DOCUMENT_KEY.toString("base64"),
      ...options.env,
    }),
    {
      pool: { query: (text) => seeded.database.app.query(text), end: () => Promise.resolve() },
      db: seeded.db,
      readiness: passingChecks(),
      logStream: logs,
      now,
      random,
      documentFiles: directoryDocumentFiles(folder),
      titleActions: actions,
      ...options.deps,
    },
  );
  const submitted: string[] = [];
  return {
    seeded,
    app,
    logs,
    chain,
    custody,
    actions,
    sponsor,
    submitted,
    org,
    user,
    carrierKey,
    holderKey,
    land: (txCbor) => settle(chain, txCbor),
    now,
    advance: (ms) => {
      at = new Date(at.getTime() + ms);
      // A slot is a second on this network.
      chain.tip += Math.floor(ms / 1000);
    },
    close: async () => {
      await app.close();
      rmSync(folder, { recursive: true, force: true });
      await seeded.database.drop();
    },
  };
}

/** A small PDF: the first bytes of one, and nothing a reader would open. Made up. */
export const TEST_PDF = Buffer.from("%PDF-1.7\n% a bill of lading that exists only in this test\n%%EOF\n");

export const ISSUE_DATA = {
  blNumber: "DEMO 000321",
  vessel: { name: "MV Demo Trader", imo: "9000001" },
  voyage: "012E",
  portOfLoading: "LKCMB",
  portOfDischarge: "DEHAM",
  shipper: { name: "Demo Tea Exports (Colombo)" },
  consignee: { name: "Demo Imports (Hamburg)" },
  containers: ["MSKU1234565"],
  shippedOnBoardDate: "2026-12-09",
};

/** A multipart body with a `data` part and a `document` part, as the web app's FormData makes it. */
export function multipartBody(
  data: unknown,
  document: Uint8Array | null,
  boundary = "----clearshade-test-boundary",
) {
  const parts: Buffer[] = [];
  if (data !== undefined)
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="data"\r\n\r\n${typeof data === "string" ? data : JSON.stringify(data)}\r\n`,
      ),
    );
  if (document !== null)
    parts.push(
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="document"; filename="bill.pdf"\r\ncontent-type: application/pdf\r\n\r\n`,
      ),
      Buffer.from(document),
      Buffer.from("\r\n"),
    );
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

/** TEST VALUE: the importer's own wallet in these tests, the Ed25519 key whose seed is 32 bytes of 0x06. */
export const WALLET_KEY = testKey(0x06);

/**
 * What a CIP-30 wallet returns from `signData(address, message)`: a COSE_Sign1 and a COSE_Key, in
 * hexadecimal, made here with a test key. `change` alters the proof to make a refused one.
 */
export function walletProof(
  key: TestKey,
  addressHex: string,
  message: string,
  change: { payload?: string; headerAddressHex?: string; hashed?: boolean } = {},
): { signature: string; key: string } {
  const bstr = (bytes: Uint8Array) =>
    Buffer.concat([
      bytes.length < 24 ? Uint8Array.of(0x40 | bytes.length) : Uint8Array.of(0x58, bytes.length),
      bytes,
    ]);
  const address = Buffer.from(change.headerAddressHex ?? addressHex, "hex");
  // { 1: -8 (EdDSA), "address": <the address bytes> }
  const protectedHeaders = Buffer.concat([
    Uint8Array.of(0xa2, 0x01, 0x27, 0x67),
    Buffer.from("address"),
    bstr(address),
  ]);
  const payload = Buffer.from(change.payload ?? message, "utf8");
  const structure = Buffer.concat([
    Uint8Array.of(0x84, 0x6a),
    Buffer.from("Signature1"),
    bstr(protectedHeaders),
    Uint8Array.of(0x40),
    bstr(payload),
  ]);
  const signature = Buffer.from(key.sign(structure), "hex");
  const sign1 = Buffer.concat([
    Uint8Array.of(0x84),
    bstr(protectedHeaders),
    // { "hashed": false }
    Uint8Array.of(0xa1, 0x66),
    Buffer.from("hashed"),
    Uint8Array.of(change.hashed === true ? 0xf5 : 0xf4),
    bstr(payload),
    bstr(signature),
  ]);
  // { 1: 1 (OKP), 3: -8, -1: 6 (Ed25519), -2: <the public key> }
  const coseKey = Buffer.concat([
    Uint8Array.of(0xa4, 0x01, 0x01, 0x03, 0x27, 0x20, 0x06, 0x21),
    bstr(Buffer.from(key.publicKey, "hex")),
  ]);
  return { signature: sign1.toString("hex"), key: coseKey.toString("hex") };
}
