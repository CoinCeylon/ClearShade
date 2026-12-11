/*
 * A bank node with its console API, for tests (#39): the saga world (a fake chain, the contract
 * simulator, a fake platform, a real throwaway database) with the routes on top, and officers
 * who can sign in. Nothing real is behind any of it. TEST VALUES ONLY.
 */
import {
  encodeTitleAction,
  encodeTitleDatum,
  lowerSlotAtOrAfter,
  toCbor,
  type Pledge,
  type SaleTerms,
  type TitleAction,
  type TitleDatum,
} from "@clearshade/cardano/codecs";

import type { LightMyRequestResponse } from "fastify";

import type { AppDeps } from "../src/app.js";
import { addressHex } from "../src/chain/address.js";
import { decodeTx } from "../src/chain/tx-decode.js";
import type { ConsoleDeps, Peer } from "../src/console/context.js";
import type { Db } from "../src/db/client.js";
import { officers } from "../src/db/schema.js";
import {
  PlatformProblem,
  type PendingTransaction,
  type PlatformClient,
  type PlatformListing,
} from "../src/platform/client.js";
import { pledgeOn } from "../src/policy/title-actions.js";
import type { TestApp } from "./helpers.js";
import { testApp } from "./helpers.js";
import {
  burnTxModel,
  DEPOSIT_SCRIPT_REF,
  DEPOSIT_UNIT,
  encodeTx,
  mintTxModel,
  SLOT_CONFIG,
  TITLE_ID,
  titleTxModel,
  type TxModel,
} from "./pledge-fixture.js";
import { FakePlatform, sagaWorld, TITLE_DATUM, titleOnChain, type SagaWorld } from "./saga-world.js";

/** TEST VALUES: the two officers of every test node, and the one password they share. */
export const APPROVER = { email: "approver@bank.clearshade.test", name: "Approver" };
export const OFFICER = { email: "officer@bank.clearshade.test", name: "Officer" };
export const PASSWORD = "test-only-officer-password";
/** TEST VALUE: stands for an argon2id hash; the test apps compare the password itself. */
const FAKE_HASH = "$argon2id$test-only";
/** TEST VALUE: the loan system's API key of a test node. */
export const LOAN_SYSTEM_KEY = "test-only-loan-system-key-0123456789";
export const WEB_ORIGIN = "http://localhost:3000";

/** The fake platform with the listing, enforcement, release and faucet endpoints (#43). */
export class ConsolePlatform extends FakePlatform {
  listings: PlatformListing[] = [];
  /** The key that signs a tUSD-D mint: Bank C's member key hash. */
  mintSigner = "";
  private readonly releases = new Map<string, PendingTransaction>();

  /** Builds a title transaction as a correct platform would, unless `tamper` changes it. */
  private async titleTx(
    call: string,
    titleId: string,
    make: (datum: TitleDatum) => {
      after: TitleDatum;
      action: TitleAction;
      signers: string[];
      start?: number;
    },
  ): Promise<PendingTransaction> {
    this.fail(call);
    const title = await this.chain.titleByToken(titleId);
    if (title === null) throw new PlatformProblem(404, { title: "No such title" });
    const { after, action, signers, start } = make(title.datum);
    const model = titleTxModel({
      title,
      datumAfter: toCbor(encodeTitleDatum(after)),
      redeemer: toCbor(encodeTitleAction(action)),
      signers,
      nowMs: this.clock.now(),
      ...(start === undefined ? {} : { validityStart: start }),
    });
    return this.keep(model, { titleId, datum: after });
  }

  private keep(model: TxModel, after?: { titleId: string; datum: TitleDatum }): PendingTransaction {
    this.tamper?.(model);
    const cbor = encodeTx(model);
    const id = `ptx-${this.built.size + 1}`;
    let txHash = "";
    try {
      txHash = this.hashOf(cbor);
    } catch {
      // A tampered transaction may not decode; then it never lands either.
    }
    this.built.set(id, { cbor, txHash, ...(after ? { after } : {}) });
    return { id, cbor, status: "awaiting_witnesses" };
  }

  private listing(listingId: string): PlatformListing {
    const listing = this.listings.find((candidate) => candidate.id === listingId);
    if (listing === undefined) throw new PlatformProblem(404, { title: "No such listing" });
    return listing;
  }

  getListings = (): Promise<PlatformListing[]> => {
    this.fail("getListings");
    return Promise.resolve(this.listings);
  };

  approveListing = (
    listingId: string,
    approval: { lenderAmount: number } | { termsHash: string },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "approveListing", id: listingId, body: approval, idempotencyKey });
    const listing = this.listing(listingId);
    return this.titleTx("approveListing", listing.titleId, (datum) => {
      const pledge = pledgeOn(datum.status);
      const terms: SaleTerms = {
        buyer: listing.buyer,
        expiresAt: BigInt(listing.expiresAt),
        settlement:
          "termsHash" in approval
            ? { kind: "BankConfirmed", buyerBank: listing.buyerBank ?? "", termsHash: approval.termsHash }
            : {
                kind: "AtomicSwap",
                price: BigInt(listing.price ?? 0),
                lenderAmount: BigInt(approval.lenderAmount),
              },
      };
      return {
        after: { ...datum, status: { kind: "Listed", pledge, terms } },
        action: { kind: "List", terms },
        signers: [datum.holder, ...(pledge ? [pledge.lender] : [])],
      };
    });
  };

  cancelListing = (listingId: string, idempotencyKey: string): Promise<PendingTransaction> => {
    this.received.push({ call: "cancelListing", id: listingId, body: null, idempotencyKey });
    return this.titleTx("cancelListing", this.listing(listingId).titleId, (datum) => {
      const pledge = pledgeOn(datum.status);
      return {
        after: { ...datum, status: pledge ? { kind: "Pledged", pledge } : { kind: "Active" } },
        action: { kind: "CancelListing" },
        signers: pledge ? [pledge.lender] : [datum.holder],
      };
    });
  };

  requestEnforceTransaction = (
    titleId: string,
    request: { newHolder: string },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "requestEnforceTransaction", id: titleId, body: request, idempotencyKey });
    return this.titleTx("requestEnforceTransaction", titleId, (datum) => {
      const pledge = pledgeOn(datum.status);
      return {
        after: { ...datum, holder: request.newHolder, status: { kind: "Active" } },
        action: { kind: "Enforce", newHolder: request.newHolder },
        signers: pledge ? [pledge.lender] : [],
        start: lowerSlotAtOrAfter(pledge?.enforceableAfter ?? 0n, SLOT_CONFIG),
      };
    });
  };

  requestReleasePledgeTransaction = (
    titleId: string,
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "requestReleasePledgeTransaction", id: titleId, body: null, idempotencyKey });
    return this.titleTx("requestReleasePledgeTransaction", titleId, (datum) => {
      const pledge = pledgeOn(datum.status);
      return {
        after: { ...datum, status: { kind: "Active" } },
        action: { kind: "ReleasePledge" },
        signers: pledge ? [pledge.lender] : [],
      };
    });
  };

  requestReleaseTransaction = async (
    listingId: string,
    request: { paymentRef: string },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "requestReleaseTransaction", id: listingId, body: request, idempotencyKey });
    const listing = this.listing(listingId);
    const pending = await this.titleTx("requestReleaseTransaction", listing.titleId, (datum) => {
      const pledge = pledgeOn(datum.status);
      return {
        after: { ...datum, holder: listing.buyer, status: { kind: "Active" } },
        action: { kind: "ConfirmRelease", paymentRef: request.paymentRef },
        signers: [listing.buyerBank ?? "", datum.holder, ...(pledge ? [pledge.lender] : [])],
      };
    });
    this.releases.set(listingId, pending);
    return pending;
  };

  /** As the real client: null while the importer's bank has not asked for the release. */
  getReleaseTransaction = (listingId: string): Promise<PendingTransaction | null> => {
    this.fail("getReleaseTransaction");
    return Promise.resolve(this.releases.get(listingId) ?? null);
  };

  requestTusdMintTransaction = (
    request: { recipient: string; quantity: number },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "requestTusdMintTransaction", id: "", body: request, idempotencyKey });
    this.fail("requestTusdMintTransaction");
    return Promise.resolve(
      this.keep(
        mintTxModel({
          recipient: addressHex(request.recipient),
          quantity: BigInt(request.quantity),
          signer: this.mintSigner,
          nowMs: this.clock.now(),
        }),
      ),
    );
  };

  /** The in-place burn of what a sale paid a one-time key: built from what the chain shows there. */
  requestTusdBurnTransaction = (
    request: { holder: string },
    idempotencyKey: string,
  ): Promise<PendingTransaction> => {
    this.received.push({ call: "requestTusdBurnTransaction", id: "", body: request, idempotencyKey });
    this.fail("requestTusdBurnTransaction");
    const address = `60${request.holder}`;
    const payment = [...this.chain.outputsByRef.values()].find(
      (output) => !output.spent && output.address === address && (output.assets.get(DEPOSIT_UNIT) ?? 0n) > 0n,
    );
    if (payment === undefined)
      return Promise.reject(new PlatformProblem(404, { title: "Nothing to burn at that key" }));
    return Promise.resolve(
      this.keep(
        burnTxModel({
          payment,
          quantity: payment.assets.get(DEPOSIT_UNIT) ?? 0n,
          signer: request.holder,
          nowMs: this.clock.now(),
        }),
      ),
    );
  };

  /** The ID of a built transaction, as the chain will know it. */
  private hashOf(cbor: string): string {
    return decodeTx(cbor).txHash;
  }
}

export type Signed = { cookie: string; csrf: string };

export type ConsoleWorld = SagaWorld & {
  platform: ConsolePlatform;
  console: ConsoleDeps;
  node: TestApp;
  approver: Signed;
  officer: Signed;
  /** A request as a signed-in officer, with the CSRF token on anything that is not a GET. */
  call(
    who: Signed | null,
    method: "GET" | "POST",
    url: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<LightMyRequestResponse>;
  /** Puts a built transaction on the chain with `confirmations` blocks, and its new title datum. */
  confirm(platformTxId: string, confirmations?: number): void;
  close(): Promise<void>;
};

export type ConsoleWorldOptions = {
  bank?: "bank-a" | "bank-c";
  peers?: Peer[];
  demoMode?: boolean;
  loanSystemKey?: string | undefined;
  /** Another world's chain, platform, clock and registry, for a second bank in the same story. */
  shared?: SagaWorld;
  peerFetch?: ConsoleDeps["peerFetch"];
  env?: Record<string, string>;
};

export async function signIn(node: TestApp, email: string): Promise<Signed> {
  // A node that is given the console's own origin signs officers in on that host only.
  const origin = node.config.CONSOLE_ORIGIN;
  const response = await node.app.inject({
    method: "POST",
    url: "/api/auth/sign-in",
    ...(origin === undefined ? {} : { headers: { host: new URL(origin).host } }),
    payload: { email, password: PASSWORD },
  });
  if (response.statusCode !== 200) throw new Error(`sign-in answered ${response.statusCode}`);
  const cookie = String(response.headers["set-cookie"]).split(";")[0] ?? "";
  return { cookie, csrf: response.json<{ csrfToken: string }>().csrfToken };
}

export async function consoleWorld(db: Db, options: ConsoleWorldOptions = {}): Promise<ConsoleWorld> {
  const bank = options.bank ?? "bank-a";
  const world = await sagaWorld(db, { bank, platform: (chain, clock) => new ConsolePlatform(chain, clock) });
  const platform = (options.shared?.platform ?? world.platform) as ConsolePlatform;
  if (options.shared) {
    // A second bank of the same story: one chain, one platform, one clock, one registry.
    Object.assign(world.deps, {
      chain: options.shared.chain,
      platform,
      midnight: options.shared.deps.midnight,
      release: options.shared.deps.release,
      clock: options.shared.clock.now,
    });
  }
  try {
    platform.mintSigner = world.keys.cardanoMemberKey().keyHash;
  } catch {
    // Only Bank C has a Cardano member key; no other bank's faucet is ever asked.
  }

  const demoMode = options.demoMode ?? false;
  const consoleDeps: ConsoleDeps = {
    bankId: bank,
    saga: world.deps,
    runner: world.runner,
    keys: world.keys,
    platform: platform as unknown as PlatformClient,
    peers: options.peers ?? [],
    ...(options.peerFetch ? { peerFetch: options.peerFetch } : {}),
    feedReachable: () => world.runner.feedReachable(),
    demoMode,
    webOrigin: WEB_ORIGIN,
    loanSystemKey: "loanSystemKey" in options ? options.loanSystemKey : LOAN_SYSTEM_KEY,
    deposit: { unit: DEPOSIT_UNIT, scriptRef: DEPOSIT_SCRIPT_REF },
    // As on a node: the registry client's own renewClaim, here over the contract simulator.
    reconcile: { renewClaim: (input) => (options.shared?.midnight ?? world.midnight).bank.renewClaim(input) },
  };
  const deps: Partial<AppDeps> = {
    console: consoleDeps,
    // Sign-in is not what these tests are about: the password is compared as it is.
    auth: {
      verifyPassword: (hash, password) => Promise.resolve(hash === FAKE_HASH && password === PASSWORD),
    },
  };
  const node = await testApp({
    db,
    bankC: bank === "bank-c",
    env: {
      ...(bank === "bank-c" ? { BANK_ROLES: "importer-bank" } : {}),
      ...(demoMode ? { DEMO_MODE: "true" } : {}),
      WEB_ORIGIN,
      ...options.env,
    },
    deps,
  });

  await db
    .insert(officers)
    .values([
      { email: APPROVER.email, name: APPROVER.name, passwordHash: FAKE_HASH, role: "approver" },
      { email: OFFICER.email, name: OFFICER.name, passwordHash: FAKE_HASH, role: "officer" },
    ])
    .onConflictDoNothing();
  const approver = await signIn(node, APPROVER.email);
  const officer = await signIn(node, OFFICER.email);
  const chain = options.shared?.chain ?? world.chain;

  return {
    ...world,
    // A second bank's request comes through the one platform both banks read.
    financingRequest: (overrides) => (options.shared ?? world).financingRequest(overrides),
    chain,
    clock: options.shared?.clock ?? world.clock,
    midnight: options.shared?.midnight ?? world.midnight,
    platform,
    console: consoleDeps,
    node,
    approver,
    officer,
    call(who, method, url, body, headers = {}) {
      return node.app.inject({
        method,
        url,
        headers: {
          ...(who ? { cookie: who.cookie } : {}),
          ...(who && method !== "GET" ? { "x-csrf-token": who.csrf } : {}),
          ...headers,
        },
        ...(body === undefined ? {} : { payload: body as object }),
      });
    },
    confirm(platformTxId, confirmations = 3) {
      const built = platform.built.get(platformTxId);
      if (!built) throw new Error("the platform built no such transaction");
      chain.land(built.txHash, confirmations);
      if (built.after)
        chain.setTitle(
          built.after.titleId,
          titleOnChain(built.after.datum, { txHash: built.txHash, outputIndex: 0 }),
        );
    },
    close: () => node.app.close(),
  };
}

/* ---------------------------------------------------------------------------------------------- */
/* The standard story, up to a loan with a pledged title                                          */
/* ---------------------------------------------------------------------------------------------- */

/** TEST VALUES: a loan as an approver enters it. Each value is one a test can look for. */
export const APPROVAL = {
  collateral: "claim_and_pledge",
  amount: "250000.00",
  currency: "USD",
  tenorDays: 90,
  clientRef: "client-7-colombo-tea",
  terms: "9.5 percent a year, repaid at maturity",
} as const;

/** Intake and saga steps 2 and 3: the request then waits for the officer. Returns its inbox ID. */
export async function toDecision(world: ConsoleWorld): Promise<string> {
  world.financingRequest();
  await world.runner.pollIntake();
  await world.runner.runDue();
  const inbox = await world.call(world.officer, "GET", "/api/inbox");
  const [item] = inbox.json<{ items: { id: string }[] }>().items;
  if (item === undefined) throw new Error("the inbox is empty");
  return item.id;
}

/** The ID of the transaction the platform built last. */
export function lastBuilt(world: ConsoleWorld): string {
  const id = [...world.platform.built.keys()].at(-1);
  if (id === undefined) throw new Error("the platform built nothing");
  return id;
}

export type Booked = { requestId: string; sagaId: string; loanId: string; pledge: Pledge };

/** The standard case, approved from the console and run to a confirmed pledge and a paid-out loan. */
export async function bookedLoan(
  world: ConsoleWorld,
  approval: Record<string, unknown> = APPROVAL,
): Promise<Booked> {
  const requestId = await toDecision(world);
  const approved = await world.call(world.approver, "POST", `/api/inbox/${requestId}/approve`, approval, {
    "idempotency-key": `approve-${requestId}`,
  });
  if (approved.statusCode !== 200) throw new Error(`approve answered ${approved.statusCode}`);
  const { sagaId } = approved.json<{ sagaId: string }>();
  await world.runner.runDue();

  // The Pledge lands with three blocks on top, and the title is Pledged as the bank asked.
  const request = world.platform.pledgeRequests.at(-1)?.request as
    { lender: string; claimCommitment: string; reportHash: string; enforceableAfter: number } | undefined;
  const built = world.platform.built.get(lastBuilt(world));
  if (request === undefined || built === undefined) throw new Error("no Pledge was built");
  const pledge: Pledge = {
    lender: request.lender,
    claimCommitment: request.claimCommitment,
    reportHash: request.reportHash,
    enforceableAfter: BigInt(request.enforceableAfter),
  };
  world.chain.land(built.txHash, 3);
  world.chain.setTitle(
    TITLE_ID,
    titleOnChain(
      { ...TITLE_DATUM, status: { kind: "Pledged", pledge } },
      { txHash: built.txHash, outputIndex: 0 },
    ),
  );
  world.clock.advance(31_000);
  await world.runner.runDue();

  const saga = (await world.call(world.officer, "GET", `/api/sagas/${sagaId}`)).json<{
    state: string;
    loanId: string | null;
  }>();
  if (saga.state !== "completed" || saga.loanId === null) throw new Error(`the saga is ${saga.state}`);
  return { requestId, sagaId, loanId: saga.loanId, pledge };
}

/* ---------------------------------------------------------------------------------------------- */
/* bech32, for a test address                                                                     */
/* ---------------------------------------------------------------------------------------------- */

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

function polymod(values: number[]): number {
  let chk = 1;
  for (const value of values) {
    const top = chk >>> 25;
    chk = ((chk & 0x1ffffff) << 5) ^ value;
    [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((generator, bit) => {
      if ((top >>> bit) & 1) chk ^= generator;
    });
  }
  return chk;
}

/** A test-network address (`addr_test1…`) for address bytes in hexadecimal. */
export function testAddress(hexAddress: string): string {
  const hrp = "addr_test";
  const words: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const byte of Buffer.from(hexAddress, "hex")) {
    acc = ((acc << 8) | byte) & 0xfff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((acc >>> bits) & 31);
    }
  }
  if (bits > 0) words.push((acc << (5 - bits)) & 31);
  const expanded = [...hrp]
    .map((c) => c.charCodeAt(0) >>> 5)
    .concat(
      0,
      [...hrp].map((c) => c.charCodeAt(0) & 31),
    );
  const mod = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, index) => (mod >>> (5 * (5 - index))) & 31);
  return `${hrp}1${[...words, ...checksum].map((word) => BECH32[word]).join("")}`;
}
