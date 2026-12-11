/*
 * A whole bank node's surroundings for saga tests, with nothing real behind any of it:
 *
 *   FakeCardanoChain   the chain as a ChainReader shows it: titles, outputs, transactions, the tip
 *   FakeMidnight       the financing registry on the contract simulator, with the bank joined
 *   FakePlatform       the event feed, the bill lookup, a Pledge builder and the witness endpoint
 *   FakeClock          the node's own clock
 *   FakeCoreBanking    the bank's own system, which records what it was told to pay
 *
 * Only the database is real (a throwaway one per test file), and the key manager, which derives
 * and signs with the fixed test root. TEST VALUES ONLY: every key, secret and hash here is a
 * fixed byte pattern written in a test file.
 */
import { createPrivateKey, createPublicKey, sign } from "node:crypto";

import {
  encodeTitleDatum,
  toCbor,
  type Pledge,
  type RegistryDatum,
  type TitleDatum,
} from "@clearshade/cardano/codecs";
import { createClaimsReader } from "@clearshade/midnight";
import {
  deployRegistry,
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
} from "@clearshade/midnight/registry";
import { SIMULATED_START, simulatedRegistry, type SimulatedRegistry } from "@clearshade/midnight/testing";
import { blCommitment, canonicalJson, hashCheckReport, hex, type CheckReport } from "@clearshade/shared";

import { createAudit } from "../src/audit.js";
import { refKey, type ChainReader, type ChainUtxo, type TitleUtxo } from "../src/chain/reader.js";
import { decodeTx, type OutRef } from "../src/chain/tx-decode.js";
import type { CoreBankingClient, Disbursement } from "../src/core-banking.js";
import type { Db } from "../src/db/client.js";
import { createKeyManager, type KeyManager } from "../src/keys/key-manager.js";
import { PlatformProblem, type PendingTransaction, type PlatformEvent } from "../src/platform/client.js";
import { createReleaseGuard } from "../src/policy/release-guard.js";
import { createSagaRunner, type SagaRunner } from "../src/saga/runner.js";
import type { CardanoSettings, SagaDeps } from "../src/saga/types.js";
import { createScrubber } from "../src/scrubber.js";
import { loadSecrets } from "../src/secrets.js";
import { loadConfigFor, TEST_SECRETS, writeSecretFiles } from "./helpers.js";
import {
  CARRIER,
  COLLATERAL_REF,
  encodeTx,
  HOLDER,
  pledgeFixture,
  REGISTRY_REF,
  SCRIPT_REF,
  SLOT_CONFIG,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_REF,
  TITLE_UNIT,
  slotAt,
  type TxModel,
} from "./pledge-fixture.js";

/* ---------------------------------------------------------------------------------------------- */
/* The case every test starts from                                                                */
/* ---------------------------------------------------------------------------------------------- */

export const BL_NUMBER = "DEMO-2026-000123";
export const CARRIER_CODE = "DEMO";
/** TEST VALUE: the salt of the bill commitment, shared with the bank by the exporter. */
export const BL_SALT = Buffer.alloc(32, 0x5a);
export const REQUEST_ID = "0b9c6a52-3f1e-4c7d-9a55-1f2e3d4c5b6a";

/** TEST VALUE: the AI checker's signing key seed, 32 bytes of 0x42. Never used anywhere real. */
const CHECKER_SEED = Buffer.alloc(32, 0x42);
const checkerKey = createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), CHECKER_SEED]),
  format: "der",
  type: "pkcs8",
});
export const CHECKER_PUBLIC_KEY = createPublicKey(checkerKey)
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("hex");

export const REPORT: CheckReport = {
  schema: "clearshade.check/v1",
  titleId: TITLE_ID,
  documents: [],
  rules: [
    { id: "R01", result: "pass", detail: "The invoice and the bill of lading name the same consignee." },
  ],
  sanctions: { result: "not_screened", listsVersion: null },
  outcome: "pass",
  model: "test-model",
  rulesetVersion: "test-1",
  createdAt: "2027-01-10T00:00:00.000Z",
};

/** A report as the platform shares it: canonical text, hash and the checker's signature. */
export function signedReport(report: CheckReport = REPORT, key = checkerKey) {
  const hash = hashCheckReport(report);
  return {
    canonical: canonicalJson(report),
    reportHash: hex(hash),
    signature: sign(null, hash, key).toString("hex"),
  };
}

export const TITLE_DATUM: TitleDatum = {
  version: 1n,
  carrier: CARRIER,
  blCommitment: hex(blCommitment(BL_SALT, BL_NUMBER)),
  docCommitment: "d0".repeat(32),
  holder: HOLDER,
  status: { kind: "Active" },
};

export const REGISTRY: RegistryDatum = {
  version: 1,
  carriers: [{ keyHash: CARRIER, code: CARRIER_CODE }],
  banks: ["ba".repeat(28)],
  admins: ["ad".repeat(28), "ae".repeat(28), "af".repeat(28)],
  threshold: 2,
};

export const CARDANO: CardanoSettings = {
  titlePolicyId: TITLE_POLICY,
  titleAddress: TITLE_ADDRESS,
  titleScriptRef: SCRIPT_REF,
  feeSponsorAddress: SPONSOR_ADDRESS,
  slotConfig: SLOT_CONFIG,
  explorerTxUrl: "https://preprod.cardanoscan.io/transaction/{hash}",
};

/* ---------------------------------------------------------------------------------------------- */
/* The fakes                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

/** 15 January 2027: where the simulated Midnight chain's clock starts. */
export const START_MS = Number(SIMULATED_START) * 1000;

export class FakeClock {
  ms: number;
  constructor(ms: number = START_MS) {
    this.ms = ms;
  }
  now = (): number => this.ms;
  advance(ms: number): void {
    this.ms += ms;
  }
}

export const titleOnChain = (datum: TitleDatum = TITLE_DATUM, ref: OutRef = TITLE_REF): TitleUtxo => ({
  ref,
  address: TITLE_ADDRESS,
  lovelace: 2_000_000n,
  assets: new Map([[TITLE_UNIT, 1n]]),
  datum,
  datumCbor: toCbor(encodeTitleDatum(datum)),
});

export class FakeCardanoChain implements ChainReader {
  readonly titles = new Map<string, TitleUtxo | "not_a_title">();
  readonly outputsByRef = new Map<string, ChainUtxo & { spent: boolean }>();
  /** Transactions on the chain, with their confirmations. */
  readonly transactions = new Map<string, number>();
  registryDatum: RegistryDatum = REGISTRY;
  tip: number;
  /** Every read, in order: the saga must read the chain, never trust the platform. */
  readonly reads: string[] = [];

  constructor(clock: FakeClock) {
    this.tip = slotAt(clock.now());
    this.setTitle(TITLE_ID, titleOnChain());
    for (const [ref, lovelace] of [
      [SPONSOR_REF, 50_000_000n],
      [COLLATERAL_REF, 5_000_000n],
    ] as const)
      this.outputsByRef.set(refKey(ref), {
        ref,
        address: SPONSOR_ADDRESS,
        lovelace,
        assets: new Map(),
        spent: false,
      });
  }

  setTitle(titleId: string, title: TitleUtxo | null): void {
    const before = this.titles.get(titleId);
    if (before && before !== "not_a_title") {
      const old = this.outputsByRef.get(refKey(before.ref));
      if (old && (title === null || refKey(title.ref) !== refKey(before.ref))) old.spent = true;
    }
    if (title === null) {
      this.titles.delete(titleId);
      return;
    }
    this.titles.set(titleId, title);
    this.outputsByRef.set(refKey(title.ref), { ...title, spent: false });
  }

  /** Puts a transaction on the chain with `confirmations` blocks on top. */
  land(txHash: string, confirmations: number): void {
    this.transactions.set(txHash, confirmations);
  }

  titleByToken(titleId: string): Promise<TitleUtxo | null> {
    this.reads.push(`title:${titleId}`);
    const title = this.titles.get(titleId);
    if (title === "not_a_title")
      return Promise.reject(
        Object.assign(new Error("the token is not at the title script"), { code: "not_a_title" }),
      );
    return Promise.resolve(title ?? null);
  }

  registry(): Promise<{ ref: OutRef; datum: RegistryDatum }> {
    this.reads.push("registry");
    return Promise.resolve({ ref: REGISTRY_REF, datum: this.registryDatum });
  }

  confirmations(txHash: string): Promise<number | null> {
    this.reads.push(`tx:${txHash}`);
    return Promise.resolve(this.transactions.get(txHash) ?? null);
  }

  outputs(refs: OutRef[]): Promise<(ChainUtxo & { spent: boolean })[]> {
    this.reads.push("outputs");
    return Promise.resolve(
      refs.flatMap((ref) => {
        const output = this.outputsByRef.get(refKey(ref));
        return output ? [output] : [];
      }),
    );
  }

  tipSlot(): Promise<number> {
    this.reads.push("tip");
    return Promise.resolve(this.tip);
  }
}

export class FakeCoreBanking implements CoreBankingClient {
  readonly requests: Disbursement[] = [];
  /** Loans actually paid: one per idempotency key, however often it was asked. */
  readonly paid = new Map<string, Disbursement>();

  disburse(disbursement: Disbursement): Promise<{ reference: string }> {
    this.requests.push(disbursement);
    if (!this.paid.has(disbursement.idempotencyKey)) this.paid.set(disbursement.idempotencyKey, disbursement);
    return Promise.resolve({ reference: `core-${this.paid.size}` });
  }
}

export class FakePlatform {
  readonly feed: PlatformEvent[] = [];
  readonly cursorsAsked: (string | null)[] = [];
  readonly lookups: { carrierCode: string; blNumber: string }[] = [];
  /** Bills the platform knows a title for: normalised bill number to title ID. */
  readonly titlesByBill = new Map<string, string>();
  readonly pledgeRequests: { titleId: string; request: Record<string, unknown>; idempotencyKey: string }[] =
    [];
  readonly witnesses: { transactionId: string; witness: string; idempotencyKey: string }[] = [];
  readonly declines: { requestId: string; reasonCode: string; idempotencyKey: string }[] = [];
  /** Changes the Pledge transaction before it is handed to the bank: an untrusted platform. */
  tamper: ((model: TxModel) => void) | undefined;
  /** What happens when the witness arrives. By default the transaction lands, unconfirmed. */
  onWitness: ((txHash: string) => void) | undefined;
  /** Thrown by the next call of that name, once. */
  failNext: Partial<Record<string, Error>> = {};
  /** Every body this platform was sent, by call: what a platform request log would hold. */
  readonly received: { call: string; id: string; body: unknown; idempotencyKey: string }[] = [];
  /** The transactions this platform built, by its own ID. */
  readonly built = new Map<
    string,
    { cbor: string; txHash: string; after?: { titleId: string; datum: TitleDatum } }
  >();

  constructor(
    protected readonly chain: FakeCardanoChain,
    protected readonly clock: FakeClock,
  ) {}

  protected fail(name: string): void {
    const error = this.failNext[name];
    if (error) {
      delete this.failNext[name];
      throw error;
    }
  }

  getEvents = (cursor: string | null): Promise<{ events: PlatformEvent[]; nextCursor: string | null }> => {
    this.cursorsAsked.push(cursor);
    this.fail("getEvents");
    const from = cursor === null ? 0 : this.feed.findIndex((event) => event.id === cursor) + 1;
    return Promise.resolve({ events: this.feed.slice(from), nextCursor: null });
  };

  blLookup = (input: { carrierCode: string; blNumber: string }): Promise<string | null> => {
    this.lookups.push(input);
    this.fail("blLookup");
    return Promise.resolve(this.titlesByBill.get(input.blNumber) ?? null);
  };

  requestPledgeTransaction = async (
    titleId: string,
    request: { lender: string; claimCommitment: string; reportHash: string; enforceableAfter: number },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.pledgeRequests.push({ titleId, request, idempotencyKey });
    this.received.push({ call: "requestPledgeTransaction", id: titleId, body: request, idempotencyKey });
    this.fail("requestPledgeTransaction");
    const title = await this.chain.titleByToken(titleId);
    if (title === null) throw new PlatformProblem(404, { title: "No such title" });
    const pledge: Pledge = {
      lender: request.lender,
      claimCommitment: request.claimCommitment,
      reportHash: request.reportHash,
      enforceableAfter: BigInt(request.enforceableAfter),
    };
    const { model } = pledgeFixture({ pledge, title, nowMs: this.clock.now() });
    this.tamper?.(model);
    const cbor = encodeTx(model);
    const id = `ptx-${this.built.size + 1}`;
    let txHash = "";
    try {
      txHash = decodeTx(cbor).txHash;
    } catch {
      // A tampered transaction may not decode at all; then it never lands either.
    }
    this.built.set(id, { cbor, txHash });
    return { id, cbor, status: "awaiting_witnesses" };
  };

  postWitness = (
    transactionId: string,
    witness: string,
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.fail("postWitness");
    this.witnesses.push({ transactionId, witness, idempotencyKey });
    this.received.push({ call: "postWitness", id: transactionId, body: { witness }, idempotencyKey });
    this.onWitness?.(transactionId);
    return Promise.resolve({ id: transactionId, status: "submitted" });
  };

  declineFinancingRequest = (
    requestId: string,
    reasonCode: string,
    idempotencyKey: string,
  ): Promise<void> => {
    this.declines.push({ requestId, reasonCode, idempotencyKey });
    this.received.push({
      call: "declineFinancingRequest",
      id: requestId,
      body: { reasonCode },
      idempotencyKey,
    });
    return Promise.resolve();
  };
}

/** TEST VALUE: the consortium's admin secret on the simulated registry. */
const ADMIN_SECRET = Uint8Array.from(Buffer.alloc(32, 0xe5));
/** TEST VALUE: another member bank's secret, for a rival's claim. */
const RIVAL_SECRET = Uint8Array.from(Buffer.alloc(32, 0xb7));

export type FakeMidnight = {
  simulated: SimulatedRegistry;
  address: string;
  /** The bank under test, joined with the member secret of the test secret files. */
  bank: FinancingRegistryClient;
  /** Another member bank. */
  rival: FinancingRegistryClient;
  /** How often the bank's `registerClaim`, `renewClaim` and `releaseClaim` were called. */
  calls: { registerClaim: number; renewClaim: number; releaseClaim: number };
  /** Thrown by the next `registerClaim`, `renewClaim` or `releaseClaim`, once each, in order. */
  failures: { registerClaim: Error[]; renewClaim: Error[]; releaseClaim: Error[] };
  /** Run just before a claim is sent: what the database holds at that moment. */
  beforeRegister: (() => Promise<void>) | undefined;
};

export async function fakeMidnight(memberSecret: Uint8Array): Promise<FakeMidnight> {
  const simulated = simulatedRegistry();
  const { client: admin } = await deployRegistry(simulated.deps, {
    maxClaimLife: 31_536_000n,
    adminSecret: ADMIN_SECRET,
  });
  await admin.addMember(memberLeafOf(memberSecret));
  await admin.addMember(memberLeafOf(RIVAL_SECRET));
  const joined = await joinRegistry(simulated.deps, admin.address, { memberSecret });
  const rival = await joinRegistry(simulated.deps, admin.address, { memberSecret: RIVAL_SECRET });

  const midnight: FakeMidnight = {
    simulated,
    address: admin.address,
    rival,
    calls: { registerClaim: 0, renewClaim: 0, releaseClaim: 0 },
    failures: { registerClaim: [], renewClaim: [], releaseClaim: [] },
    beforeRegister: undefined,
    bank: {
      address: joined.address,
      addMember: joined.addMember,
      removeMember: joined.removeMember,
      async renewClaim(input) {
        midnight.calls.renewClaim += 1;
        const failure = midnight.failures.renewClaim.shift();
        if (failure) throw failure;
        return joined.renewClaim(input);
      },
      async registerClaim(input) {
        midnight.calls.registerClaim += 1;
        await midnight.beforeRegister?.();
        const failure = midnight.failures.registerClaim.shift();
        if (failure) throw failure;
        return joined.registerClaim(input);
      },
      async releaseClaim(input) {
        midnight.calls.releaseClaim += 1;
        const failure = midnight.failures.releaseClaim.shift();
        if (failure) throw failure;
        return joined.releaseClaim(input);
      },
    },
  };
  return midnight;
}

/* ---------------------------------------------------------------------------------------------- */
/* The world                                                                                      */
/* ---------------------------------------------------------------------------------------------- */

export type SagaWorld = {
  deps: SagaDeps;
  runner: SagaRunner;
  clock: FakeClock;
  chain: FakeCardanoChain;
  midnight: FakeMidnight;
  platform: FakePlatform;
  coreBanking: FakeCoreBanking;
  keys: KeyManager;
  log: { level: string; fields: Record<string, unknown>; message: string }[];
  /** Puts a financing request for the standard case into the platform's feed. */
  financingRequest(overrides?: {
    id?: string;
    eventId?: string;
    blNumber?: string;
    blSalt?: Buffer;
    holderKeyHash?: string;
    titleId?: string;
    report?: ReturnType<typeof signedReport> | null;
    reportHash?: string;
  }): void;
};

/** TEST VALUES: where the saga's "random" secrets come from: a counter, so each is distinct and known. */
export function countingRandom(): (bytes: number) => Uint8Array {
  let count = 0;
  return (bytes) => {
    count += 1;
    return Uint8Array.from(Buffer.alloc(bytes, 0x80 + count));
  };
}

/** Makes the fake platform of a world. The console tests give one that knows more endpoints. */
export type PlatformFactory = (chain: FakeCardanoChain, clock: FakeClock) => FakePlatform;

export async function sagaWorld(
  db: Db,
  options: { cardano?: CardanoSettings | null; bank?: "bank-a" | "bank-c"; platform?: PlatformFactory } = {},
): Promise<SagaWorld> {
  const clock = new FakeClock();
  const chain = new FakeCardanoChain(clock);
  const platform = options.platform ? options.platform(chain, clock) : new FakePlatform(chain, clock);
  const coreBanking = new FakeCoreBanking();
  const scrubber = createScrubber();
  const audit = createAudit(db, scrubber);
  const bank = options.bank ?? "bank-a";
  const secrets = loadSecrets(loadConfigFor(writeSecretFiles({ bankC: bank === "bank-c" }), bank), scrubber);
  const keys = createKeyManager({ bankId: bank, secrets, db, audit });
  const midnight = await fakeMidnight(Uint8Array.from(Buffer.from(TEST_SECRETS.memberSecret, "hex")));
  // The simulated chain's clock and the node's clock tell the same time.
  midnight.simulated.clock.seconds = BigInt(Math.floor(clock.now() / 1000));
  const reader = createClaimsReader(midnight.simulated.source, midnight.address);
  const log: SagaWorld["log"] = [];
  const logger = (level: string) => (fields: Record<string, unknown>, message: string) => {
    log.push({ level, fields, message });
  };

  const deps: SagaDeps = {
    db,
    audit,
    scrubber,
    keys,
    platform,
    chain,
    midnight: {
      reader,
      registry: () => midnight.bank,
      maxClaimLife: async () => (await reader.readRegistry()).maxClaimLife,
    },
    release: createReleaseGuard({ chain, registry: () => midnight.bank }),
    coreBanking,
    cardano: options.cardano === undefined ? CARDANO : options.cardano,
    checkerPublicKey: CHECKER_PUBLIC_KEY,
    enforceRounding: "week",
    clock: clock.now,
    random: countingRandom(),
    log: { info: logger("info"), warn: logger("warn"), error: logger("error") },
  };

  // A witness that reaches the platform puts the transaction on the chain, with no block on top.
  platform.onWitness = (transactionId) => {
    const built = platform.built.get(transactionId);
    if (built) chain.land(built.txHash, 0);
  };

  return {
    deps,
    runner: createSagaRunner(deps),
    clock,
    chain,
    midnight,
    platform,
    coreBanking,
    keys,
    log,
    financingRequest(overrides = {}) {
      const report = overrides.report === undefined ? signedReport() : overrides.report;
      const id = overrides.id ?? REQUEST_ID;
      platform.feed.push({
        id: overrides.eventId ?? `evt-${platform.feed.length + 1}`,
        type: "financing_request.received",
        request: {
          id,
          titleId: overrides.titleId ?? TITLE_ID,
          checkId: "7d3f5c1e-8a2b-4e6f-9c0d-2b4a6c8e0f1a",
          reportHash: overrides.reportHash ?? report?.reportHash ?? "a9".repeat(32),
          blNumber: overrides.blNumber ?? BL_NUMBER,
          blSalt: (overrides.blSalt ?? BL_SALT).toString("hex"),
          holderKeyHash: overrides.holderKeyHash ?? HOLDER,
          createdAt: "2027-01-12T08:00:00.000Z",
        },
        ...(report ? { report: { canonical: report.canonical, signature: report.signature } } : {}),
      });
    },
  };
}
