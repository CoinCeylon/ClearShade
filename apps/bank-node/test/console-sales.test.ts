/*
 * Sales, enforcement and claims from the console (#39): the lender's approval of a listing, a
 * bank-confirmed (Mode A) sale between two banks' nodes, enforcement on default, releasing a
 * claim through the guard, the demo faucet and the loan-booking API.
 *
 * Everything outside the nodes is a fake (console-world.ts); only the databases are real.
 * TEST VALUES ONLY: every key, secret and reference here is a fixed pattern written in this file.
 */
import { encodeTitleDatum, toCbor, type TitleDatum } from "@clearshade/cardano/codecs";
import { blake2b256, hex, termsHash, utf8, type ModeATerms } from "@clearshade/shared";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { addressHex } from "../src/chain/address.js";
import type { Peer } from "../src/console/context.js";
import { tick } from "../src/console/flow.js";
import { PEER_MAX_AGE_MS, peerSignature } from "../src/console/peers.js";
import { MidnightNotReady } from "../src/midnight/client.js";
import type { Fetch } from "../src/platform/client.js";
import { MAX_MINT } from "../src/routes/demo.js";
import { shipmentKeyOf } from "../src/saga/cases.js";
import {
  APPROVAL,
  bookedLoan,
  consoleWorld,
  lastBuilt,
  LOAN_SYSTEM_KEY,
  testAddress,
  WEB_ORIGIN,
  type Booked,
  type ConsoleWorld,
  type Signed,
} from "./console-world.js";
import { describeWithDatabase, useTestDatabase, type TestDatabase } from "./database.js";
import { expectProblem, TEST_MNEMONIC_KEY_HASH } from "./helpers.js";
import { DEPOSIT_UNIT, IMPORTER_ADDRESS, slotAt, STRANGER_ADDRESS, TITLE_ID } from "./pledge-fixture.js";
import { BL_NUMBER, CARRIER_CODE, TITLE_DATUM, titleOnChain } from "./saga-world.js";
import { witnessesOf } from "./tx.js";

// Each test here builds a whole node on its own database and sends it many requests: up to a
// second on a laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const TRUNCATE =
  "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor";
const DAY_MS = 86_400_000;

/** TEST VALUE: the importer's key hash. */
const BUYER = "b0".repeat(28);
/** TEST VALUE: the secret Bank A and Bank C share for their nodes' messages, 32 bytes of 0x5c. */
const PEER_SECRET = Uint8Array.from(Buffer.alloc(32, 0x5c));
const BANK_C: Peer = {
  id: "bank-c",
  name: "Importer's Bank (Rotterdam)",
  keyHash: TEST_MNEMONIC_KEY_HASH,
  url: "http://bank-c.test",
  secret: PEER_SECRET,
};
const BANK_A: Peer = {
  id: "bank-a",
  name: "Lender (Colombo)",
  url: "http://bank-a.test",
  secret: PEER_SECRET,
};

type TxState = { status: string; txHash: string | null } | null;
type Listing = {
  id: string;
  loanId: string;
  mode: string;
  state: string;
  price: string | null;
  outstanding: string;
  buyerBank: string | null;
  lenderAmount: string | null;
  termsHash: string | null;
  listTx: TxState;
  cancelTx: TxState;
};
type Sale = {
  id: string;
  role: string;
  state: string;
  termsHash: string;
  terms: Record<string, string> | null;
  termsVerified: boolean;
  loanId: string | null;
  exporter: string | null;
  signatures: { importerBank: boolean; holder: boolean; lender: boolean | null };
  tx: TxState;
};
type Enforcement = { cancelTx: TxState; enforceTx: TxState };

const read = async <T>(world: ConsoleWorld, path: string, who: Signed = world.officer): Promise<T> => {
  const response = await world.call(who, "GET", path);
  expect(response.statusCode, path).toBe(200);
  return response.json<T>();
};
const act = (world: ConsoleWorld, path: string, body: unknown = {}) =>
  world.call(world.approver, "POST", path, body);
const calls = (world: ConsoleWorld, from = 0) => world.platform.received.slice(from).map((call) => call.call);

/** Offers the pledged title for sale on the fake platform, and returns the proposal as the lender sees it. */
async function offered(world: ConsoleWorld, mode: "atomic_swap" | "bank_confirmed"): Promise<Listing> {
  world.platform.listings.push({
    id: `lst-${world.platform.listings.length + 1}`,
    titleId: TITLE_ID,
    mode,
    buyer: BUYER,
    expiresAt: world.clock.now() + DAY_MS,
    ...(mode === "atomic_swap" ? { price: 30_000_000 } : { buyerBank: TEST_MNEMONIC_KEY_HASH }),
  });
  const pending = await read<{ items: Listing[] }>(world, "/api/listings/pending");
  const listing = pending.items.at(-1);
  if (listing === undefined) throw new Error("the listing is not pending");
  return listing;
}

/** Lands the transaction the platform built last, with three blocks on top, and lets the node see it. */
async function landed(world: ConsoleWorld, ...nodes: ConsoleWorld[]): Promise<void> {
  world.confirm(lastBuilt(world));
  for (const node of [world, ...nodes]) await tick(node.console);
}

/** A swap listing of the booked loan's title, approved by the lender and on the chain. */
async function listed(world: ConsoleWorld): Promise<Listing> {
  const listing = await offered(world, "atomic_swap");
  const approved = await act(world, `/api/listings/${listing.id}/approve`, {
    mode: "atomic_swap",
    lenderAmount: "250000.00",
  });
  if (approved.statusCode !== 200) throw new Error(`the listing approval answered ${approved.statusCode}`);
  await landed(world);
  return listing;
}

/** Moves the node's clock and the chain's tip to one minute after the pledge can be enforced. */
function reachEnforcementDate(world: ConsoleWorld, booked: Booked): void {
  world.clock.ms = Number(booked.pledge.enforceableAfter) + 60_000;
  world.chain.tip = slotAt(world.clock.ms);
}

describeWithDatabase("the lender's listings, enforcement and claims", () => {
  const testDatabase = useTestDatabase("sales");
  let database: TestDatabase;
  let world: ConsoleWorld;

  beforeAll(() => {
    database = testDatabase();
  });
  beforeEach(async () => {
    await database.pool.query(TRUNCATE);
    world = await consoleWorld(database.db);
  });
  afterEach(async () => {
    await world.close();
  });

  const rows = async <T extends Record<string, unknown>>(sql: string) =>
    (await database.pool.query<T>(sql)).rows;
  const loanState = async (loanId: string) =>
    (
      await read<{ loan: { state: string; titleState: string; claimState: string } }>(
        world,
        `/api/loans/${loanId}`,
      )
    ).loan;
  const claimId = async () =>
    String((await read<{ items: { id: string }[] }>(world, "/api/claims")).items[0]?.id);

  it("approves a swap listing for exactly what is owed, signs the List transaction, and cancels it", async () => {
    const booked = await bookedLoan(world);
    const listing = await offered(world, "atomic_swap");
    expect(listing).toMatchObject({
      loanId: booked.loanId,
      mode: "atomic_swap",
      state: "awaiting_approval",
      price: "300000.00",
      outstanding: "250000.00",
      buyerBank: null,
      lenderAmount: null,
      listTx: null,
    });

    // The bank's share is what is owed: no more, no less.
    const before = world.platform.received.length;
    for (const lenderAmount of ["1.00", "249999.99", "300000.00"])
      expectProblem(
        await act(world, `/api/listings/${listing.id}/approve`, { mode: "atomic_swap", lenderAmount }),
        409,
        "conflict",
      );
    // A listing of one kind is not approved as the other.
    expectProblem(
      await act(world, `/api/listings/${listing.id}/approve`, {
        mode: "bank_confirmed",
        price: "300000.00",
        lenderAmount: "250000.00",
        currency: "USD",
        remittanceAccount: "ACC-1",
      }),
      409,
      "conflict",
    );
    expect(world.platform.received).toHaveLength(before);

    const approved = await act(world, `/api/listings/${listing.id}/approve`, {
      mode: "atomic_swap",
      lenderAmount: "250000.00",
    });
    expect(approved.statusCode).toBe(200);
    expect(approved.json<Listing>()).toMatchObject({ state: "listing", lenderAmount: "250000.00" });
    expect(approved.json<Listing>().listTx?.status).toBe("submitted");
    // The platform is told the share, which Cardano shows by design, and is sent one witness.
    expect(calls(world, before)).toEqual(["approveListing", "postWitness"]);
    expect(world.platform.received[before]?.body).toEqual({ lenderAmount: 25_000_000 });
    expect(witnessesOf(world.platform.witnesses.at(-1)?.witness ?? "")).toHaveLength(1);
    // Decided once.
    expectProblem(
      await act(world, `/api/listings/${listing.id}/approve`, {
        mode: "atomic_swap",
        lenderAmount: "250000.00",
      }),
      409,
      "conflict",
    );

    await landed(world);
    expect((await read<{ items: Listing[] }>(world, "/api/listings/pending")).items[0]).toMatchObject({
      state: "listed",
      listTx: { status: "confirmed" },
    });
    expect(await loanState(booked.loanId)).toMatchObject({ state: "listed", titleState: "listed" });

    // The lender cancels: the title is Pledged again, with the same pledge.
    const cancelled = await act(world, `/api/listings/${listing.id}/cancel`);
    expect(cancelled.statusCode).toBe(200);
    expect(cancelled.json<Listing>()).toMatchObject({
      state: "cancelling",
      cancelTx: { status: "submitted" },
    });
    await landed(world);
    expect((await read<{ items: Listing[] }>(world, "/api/listings/pending")).items).toEqual([]);
    expect(await loanState(booked.loanId)).toMatchObject({ state: "active", titleState: "pledged" });
    const title = await world.chain.titleByToken(TITLE_ID);
    expect(title?.datum.status).toEqual({ kind: "Pledged", pledge: booked.pledge });

    // From the first request to the last, the platform saw no loan amount, client, tenor or terms.
    const log = JSON.stringify(world.platform.received);
    for (const hidden of ["250000.00", APPROVAL.clientRef, "9.5 percent", "tenor", "USD"])
      expect(log).not.toContain(hidden);
    const fields = new Set(world.platform.received.flatMap((call) => Object.keys(call.body ?? {})));
    expect([...fields].sort()).toEqual([
      "claimCommitment",
      "enforceableAfter",
      "lender",
      "lenderAmount",
      "reportHash",
      "witness",
    ]);
  });

  it("does not sign a List transaction that is not the one it approved", async () => {
    const booked = await bookedLoan(world);
    const tampers: [string, (typeof world.platform)["tamper"]][] = [
      // A payment to somebody else rides along.
      [
        "extra_payment_output",
        (model) => void model.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n }),
      ],
      // The listing gives the bank one unit instead of what is owed.
      [
        "datum_bytes_differ",
        (model) => {
          const datum: TitleDatum = {
            ...TITLE_DATUM,
            status: {
              kind: "Listed",
              pledge: booked.pledge,
              terms: {
                buyer: BUYER,
                expiresAt: BigInt(world.clock.now() + DAY_MS),
                settlement: { kind: "AtomicSwap", price: 30_000_000n, lenderAmount: 1n },
              },
            },
          };
          const [title] = model.outputs;
          if (title) title.datum = toCbor(encodeTitleDatum(datum));
        },
      ],
      // The pledge is dropped on the way.
      [
        "datum_bytes_differ",
        (model) => {
          const [title] = model.outputs;
          if (title) title.datum = toCbor(encodeTitleDatum({ ...TITLE_DATUM, status: { kind: "Active" } }));
        },
      ],
      ["missing_upper_bound", (model) => void (model.ttl = undefined)],
    ];
    const listing = await offered(world, "atomic_swap");
    const witnesses = world.platform.witnesses.length;
    for (const [reason, tamper] of tampers) {
      world.platform.tamper = tamper;
      const refused = await act(world, `/api/listings/${listing.id}/approve`, {
        mode: "atomic_swap",
        lenderAmount: "250000.00",
      });
      const problem = expectProblem(refused, 409, "conflict");
      expect(problem.detail, reason).toContain(reason);
    }
    // Nothing was signed, nothing is on record as signed, and each refusal is in the audit log.
    expect(world.platform.witnesses).toHaveLength(witnesses);
    expect(await rows("select 1 from chain_txs")).toEqual([]);
    expect(await rows("select 1 from audit_log where action = 'signing_policy.refused.list'")).toHaveLength(
      tampers.length,
    );
    // The listing still waits; an honest transaction is then signed.
    world.platform.tamper = undefined;
    expect(
      (
        await act(world, `/api/listings/${listing.id}/approve`, {
          mode: "atomic_swap",
          lenderAmount: "250000.00",
        })
      ).statusCode,
    ).toBe(200);
  });

  it("enforce_refused_before_enforceable_after", async () => {
    const booked = await bookedLoan(world);
    const enforce = () => act(world, `/api/loans/${booked.loanId}/enforce`);
    const before = world.platform.received.length;
    const date = Number(booked.pledge.enforceableAfter);

    // Today: months before the date.
    expectProblem(await enforce(), 409, "conflict");
    // The node's own clock says the date has passed; the chain does not. The chain decides.
    world.clock.ms = date + DAY_MS;
    expectProblem(await enforce(), 409, "conflict");
    // One slot short.
    world.chain.tip = slotAt(date) - 1;
    const short = expectProblem(await enforce(), 409, "conflict");
    expect(short.detail).toMatch(/cannot be enforced yet/);
    // Nothing was asked of the platform, and no key was set aside for the title.
    expect(world.platform.received).toHaveLength(before);
    expect(await rows("select 1 from one_time_keys where used_for = 'enforce_holder'")).toEqual([]);
    expect(await rows("select 1 from chain_txs")).toEqual([]);

    // The chain reaches the date.
    world.clock.ms = date + 60_000;
    world.chain.tip = slotAt(date);
    const started = await enforce();
    expect(started.statusCode).toBe(200);
    expect(started.json<Enforcement>()).toMatchObject({ cancelTx: null, enforceTx: { status: "submitted" } });
    expect(calls(world, before)).toEqual(["requestEnforceTransaction", "postWitness"]);
    // The title goes to a key of its own, made for this: not the pledge's key, and no amount goes along.
    const request = world.platform.received[before]?.body as { newHolder: string };
    expect(Object.keys(request)).toEqual(["newHolder"]);
    expect(request.newHolder).toMatch(/^[0-9a-f]{56}$/);
    expect(request.newHolder).not.toBe(booked.pledge.lender);
    // Asked again while the transaction is on its way: the same answer, and nothing new is signed.
    expect((await enforce()).json<Enforcement>().enforceTx?.status).toBe("submitted");
    expect(calls(world, before)).toHaveLength(2);

    await landed(world);
    expect(await loanState(booked.loanId)).toMatchObject({
      state: "enforced",
      titleState: "active",
      claimState: "live",
    });
    expect((await world.chain.titleByToken(TITLE_ID))?.datum).toMatchObject({
      holder: request.newHolder,
      status: { kind: "Active" },
    });
    // The claim stays until an officer releases it.
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expectProblem(await enforce(), 409, "conflict");
  });

  it("does not sign an Enforce that could be valid before the date, or that moves the title elsewhere", async () => {
    const booked = await bookedLoan(world);
    reachEnforcementDate(world, booked);
    const witnesses = world.platform.witnesses.length;

    world.platform.tamper = (model) =>
      void (model.validityStart = slotAt(Number(booked.pledge.enforceableAfter)) - 1);
    const early = expectProblem(await act(world, `/api/loans/${booked.loanId}/enforce`), 409, "conflict");
    expect(early.detail).toContain("starts_before_enforceable_after");

    world.platform.tamper = (model) => {
      const [title] = model.outputs;
      if (title)
        title.datum = toCbor(
          encodeTitleDatum({ ...TITLE_DATUM, holder: "0d".repeat(28), status: { kind: "Active" } }),
        );
    };
    const elsewhere = expectProblem(await act(world, `/api/loans/${booked.loanId}/enforce`), 409, "conflict");
    expect(elsewhere.detail).toContain("datum_bytes_differ");

    expect(world.platform.witnesses).toHaveLength(witnesses);
    expect(await rows("select 1 from chain_txs")).toEqual([]);
    expect(await loanState(booked.loanId)).toMatchObject({ state: "active", titleState: "pledged" });
  });

  it("has no demo bypass for Enforce: demo mode changes nothing about the date", async () => {
    await world.close();
    world = await consoleWorld(database.db, { demoMode: true });
    expect(world.node.config.DEMO_MODE).toBe(true);
    const booked = await bookedLoan(world);
    const before = world.platform.received.length;
    for (const body of [
      {},
      { force: true },
      { demo: true },
      { enforceableAfter: "2020-01-01T00:00:00.000Z" },
    ]) {
      const refused = await act(world, `/api/loans/${booked.loanId}/enforce`, body);
      expect([400, 409]).toContain(refused.statusCode);
    }
    expectProblem(await act(world, `/api/loans/${booked.loanId}/enforce`), 409, "conflict");
    expect(world.platform.received).toHaveLength(before);
  });

  it("enforce_cancels_open_listing_first", async () => {
    const booked = await bookedLoan(world);
    await listed(world);
    reachEnforcementDate(world, booked);
    const before = world.platform.received.length;

    const started = await act(world, `/api/loans/${booked.loanId}/enforce`);
    expect(started.statusCode).toBe(200);
    // The listing is cancelled first. No Enforce exists yet.
    expect(started.json<Enforcement>()).toMatchObject({ cancelTx: { status: "submitted" }, enforceTx: null });
    expect(calls(world, before)).toEqual(["cancelListing", "postWitness"]);
    // Pressed again while the cancel is on its way: nothing more is asked or signed.
    await act(world, `/api/loans/${booked.loanId}/enforce`);
    expect(calls(world, before)).toHaveLength(2);

    // The cancel is confirmed: the Enforce the officer asked for follows by itself.
    await landed(world);
    expect(calls(world, before)).toEqual([
      "cancelListing",
      "postWitness",
      "requestEnforceTransaction",
      "postWitness",
    ]);
    const detail = await read<{ enforcement: Enforcement }>(world, `/api/loans/${booked.loanId}`);
    expect(detail.enforcement).toMatchObject({
      cancelTx: { status: "confirmed" },
      enforceTx: { status: "submitted" },
    });

    await landed(world);
    expect(await loanState(booked.loanId)).toMatchObject({ state: "enforced", titleState: "active" });
  });

  it("releases the pledge on early repayment: checked, signed with the loan's key, then the loan is repaid and the claim given up", async () => {
    const booked = await bookedLoan(world);
    const release = () => act(world, `/api/loans/${booked.loanId}/release-pledge`);
    const before = world.platform.received.length;

    const started = await release();
    expect(started.statusCode, started.body).toBe(200);
    expect(started.json<{ releaseTx: { status: string } }>()).toMatchObject({
      releaseTx: { status: "submitted" },
    });
    expect(calls(world, before)).toEqual(["requestReleasePledgeTransaction", "postWitness"]);
    // Nothing about the loan goes to the platform: the title's ID and an idempotency key.
    expect(world.platform.received[before]).toMatchObject({ id: TITLE_ID, body: null });
    expect(await rows("select kind, status from chain_txs")).toEqual([
      { kind: "release_pledge", status: "submitted" },
    ]);
    // Asked again while it is on its way: the same answer, and nothing new is signed.
    expect((await release()).json<{ releaseTx: { status: string } }>().releaseTx.status).toBe("submitted");
    expect(calls(world, before)).toHaveLength(2);
    // Not landed yet: the loan is still active, the claim still stands.
    expect(await loanState(booked.loanId)).toMatchObject({ state: "active", claimState: "live" });
    expect(world.midnight.calls.releaseClaim).toBe(0);

    await landed(world);
    // The title is Active again with the same holder; the loan is repaid; the claim was released
    // through the guard, once.
    expect((await world.chain.titleByToken(TITLE_ID))?.datum).toMatchObject({
      holder: TITLE_DATUM.holder,
      status: { kind: "Active" },
    });
    expect(await loanState(booked.loanId)).toMatchObject({
      state: "repaid",
      titleState: "active",
      claimState: "released",
    });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    const detail = await read<{ timeline: { kind: string }[] }>(world, `/api/loans/${booked.loanId}`);
    expect(detail.timeline.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(["pledge_released", "repaid", "claim_released"]),
    );
    // Asked once more after it landed: the transaction that did it, and nothing new.
    expect((await release()).json<{ releaseTx: { status: string } }>().releaseTx.status).toBe("confirmed");
    expect(calls(world, before)).toHaveLength(2);
  });

  it("does not sign a ReleasePledge that does anything else, and does not release a listed title", async () => {
    const booked = await bookedLoan(world);
    const release = () => act(world, `/api/loans/${booked.loanId}/release-pledge`);
    const witnesses = world.platform.witnesses.length;

    // The platform answers with a transaction that moves the title to another holder.
    world.platform.tamper = (model) => {
      const [title] = model.outputs;
      if (title)
        title.datum = toCbor(
          encodeTitleDatum({ ...TITLE_DATUM, holder: "0d".repeat(28), status: { kind: "Active" } }),
        );
    };
    const elsewhere = expectProblem(await release(), 409, "conflict");
    expect(elsewhere.detail).toContain("datum_bytes_differ");
    // One that stays valid for an hour: the two-hour limit is a Mode A release's only.
    world.platform.tamper = (model) => void (model.ttl = (model.ttl ?? 0) + 3600);
    const long = expectProblem(await release(), 409, "conflict");
    expect(long.detail).toContain("validity_too_long");
    world.platform.tamper = undefined;
    expect(world.platform.witnesses).toHaveLength(witnesses);
    expect(await rows("select 1 from chain_txs")).toEqual([]);

    // Listed: the listing is cancelled first. Nothing is asked of the platform.
    await listed(world);
    const before = world.platform.received.length;
    const listedProblem = expectProblem(await release(), 409, "conflict");
    expect(listedProblem.detail).toMatch(/cancel the listing first/);
    expect(world.platform.received).toHaveLength(before);
    expect(await loanState(booked.loanId)).toMatchObject({ state: "listed", claimState: "live" });
    expect(world.midnight.calls.releaseClaim).toBe(0);
  });

  it("claim_release_refused_while_pledged", async () => {
    const booked = await bookedLoan(world);
    const id = await claimId();
    const release = () => act(world, `/api/claims/${id}/release`);

    // Pledged: the claim is what stops a second loan on these goods, and stays.
    const pledged = expectProblem(await release(), 409, "conflict");
    expect(pledged.detail).toMatch(/still pledged/);
    // Listed with the pledge inside: the same.
    await listed(world);
    expectProblem(await release(), 409, "conflict");
    expect(world.midnight.calls.releaseClaim).toBe(0);
    expect(await rows("select status from claims")).toEqual([{ status: "registered" }]);

    // After the title was taken on default the pledge is over, and the officer may release.
    reachEnforcementDate(world, booked);
    await act(world, `/api/loans/${booked.loanId}/enforce`);
    await landed(world);
    await landed(world);
    expect(await loanState(booked.loanId)).toMatchObject({ state: "enforced", claimState: "live" });
    const released = await release();
    expect(released.statusCode).toBe(200);
    expect(released.json<{ txHash: string }>().txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect(await loanState(booked.loanId)).toMatchObject({ claimState: "released" });
    expectProblem(await release(), 409, "conflict");
    expect(world.midnight.calls.releaseClaim).toBe(1);
  });

  it("renews a claim from the console: the registry moves the expiry, in whole weeks and within the cap", async () => {
    const WEEK_S = 7n * 86_400n;
    const booked = await bookedLoan(world);
    const id = await claimId();
    const renew = (expiresAt: string, who = world.approver) =>
      world.call(who, "POST", `/api/claims/${id}/renew`, { expiresAt });
    type ClaimView = { id: string; expiresAt: string; lifetimeCapAt: string; lastRenewedAt: string | null };
    const shown = async () => (await read<{ items: ClaimView[] }>(world, "/api/claims")).items[0];
    const [row] = await rows<{ key: Buffer; expires_at: string }>("select key, expires_at from claims");
    if (row === undefined) throw new Error("there is no claim");
    const onRegistry = async () => (await world.deps.midnight.reader.readClaim(row.key))?.expiresAt;
    const before = BigInt(row.expires_at);
    const isoOf = (seconds: bigint) => new Date(Number(seconds) * 1000).toISOString();
    expect(await onRegistry()).toBe(before);
    expect((await shown())?.lastRenewedAt).toBeNull();

    // An officer who is not an approver may not; and a date that is not one is refused.
    expectProblem(await renew(isoOf(before + WEEK_S), world.officer), 403, "forbidden");
    expectProblem(await renew("next month"), 400, "validation-error");
    // Not after the present expiry, or past the claim's one year: refused before anything is sent.
    expect(expectProblem(await renew(isoOf(before)), 409, "conflict").detail).toMatch(
      /after the present expiry/,
    );
    expect(expectProblem(await renew(isoOf(before - WEEK_S)), 409, "conflict").detail).toMatch(
      /after the present expiry/,
    );
    const cap = Date.parse((await shown())?.lifetimeCapAt ?? "") / 1000;
    expect(expectProblem(await renew(isoOf(BigInt(cap) + 1n)), 409, "conflict").detail).toMatch(
      /one year at most/,
    );
    expect(world.midnight.calls.renewClaim).toBe(0);
    expect(await onRegistry()).toBe(before);

    // Ten days on, as an approver: the node rounds up to a whole week, and says what it asked for.
    const asked = before + 10n * 86_400n;
    const renewed = await renew(isoOf(asked));
    expect(renewed.statusCode).toBe(200);
    const result = renewed.json<{ txHash: string; expiresAt: string }>();
    const after = BigInt(Date.parse(result.expiresAt) / 1000);
    expect(after).toBeGreaterThanOrEqual(asked);
    expect(after - asked).toBeLessThan(WEEK_S);
    expect(after % WEEK_S).toBe(0n);
    expect(result.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.keys(result).sort()).toEqual(["expiresAt", "txHash"]);
    expect(world.midnight.calls.renewClaim).toBe(1);
    // The registry, the node's record and the console agree.
    expect(await onRegistry()).toBe(after);
    expect(await rows("select expires_at, status from claims")).toEqual([
      { expires_at: after.toString(), status: "registered" },
    ]);
    expect(await shown()).toMatchObject({ expiresAt: result.expiresAt });
    expect((await shown())?.lastRenewedAt).not.toBeNull();
    const detail = await read<{ loan: { claimExpiresAt: string }; timeline: { kind: string }[] }>(
      world,
      `/api/loans/${booked.loanId}`,
    );
    expect(detail.loan.claimExpiresAt).toBe(result.expiresAt);
    expect(detail.timeline.map((event) => event.kind)).toContain("claim_renewed");
    // Recorded under the approver, with the loan and the transaction and nothing else.
    const audit = await rows<{ actor: string; subject: string; detail: Record<string, unknown> }>(
      `select actor, subject, detail from audit_log where action = 'claim.renewed' and subject = '${id}'`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.actor).not.toBe("system");
    expect(audit[0]?.subject).toBe(id);
    expect(Object.keys(audit[0]?.detail ?? {}).sort()).toEqual(["loanId", "midnightTx"]);

    // The wallet is still syncing: nothing is changed, and the answer says to come back.
    world.midnight.failures.renewClaim.push(new MidnightNotReady("syncing"));
    expectProblem(await renew(isoOf(after + WEEK_S)), 503, "dependency-unavailable");
    expect(await onRegistry()).toBe(after);
    expect(await rows("select expires_at from claims")).toEqual([{ expires_at: after.toString() }]);

    // To the cap itself, which falls between weeks: accepted as it is, and nothing later exists.
    const capped = await renew(isoOf(BigInt(cap)));
    expect(capped.statusCode).toBe(200);
    expect(capped.json<{ expiresAt: string }>().expiresAt).toBe(isoOf(BigInt(cap)));
    expect(await onRegistry()).toBe(BigInt(cap));
    expectProblem(await renew(isoOf(BigInt(cap) + 1n)), 409, "conflict");

    // A claim that no one has: 404.
    expectProblem(
      await world.call(world.approver, "POST", "/api/claims/3f0a9d52-7c1e-4b8a-9d2f-6e5c4b3a2f10/renew", {
        expiresAt: isoOf(after + WEEK_S),
      }),
      404,
      "not-found",
    );
  });

  it("does not renew a claim that has expired, or one whose loan is over", async () => {
    const booked = await bookedLoan(world);
    const id = await claimId();
    const [row] = await rows<{ key: Buffer; expires_at: string }>("select key, expires_at from claims");
    if (row === undefined) throw new Error("there is no claim");
    const expiresAt = BigInt(row.expires_at);
    const later = new Date(Number(expiresAt + 14n * 86_400n) * 1000).toISOString();
    const renew = () => world.call(world.approver, "POST", `/api/claims/${id}/renew`, { expiresAt: later });

    // The registry cannot be read: nothing is assumed about the claim.
    const reader = world.deps.midnight.reader;
    world.deps.midnight.reader = { ...reader, readClaim: () => Promise.reject(new Error("indexer down")) };
    expectProblem(await renew(), 503, "dependency-unavailable");
    world.deps.midnight.reader = reader;

    // The registry's own time has reached the expiry: the key is free, and renewing is over.
    const now = world.midnight.simulated.clock.seconds;
    world.midnight.simulated.clock.seconds = expiresAt;
    expect(expectProblem(await renew(), 409, "conflict").detail).toMatch(/has expired in the registry/);
    world.midnight.simulated.clock.seconds = now;
    expect(world.midnight.calls.renewClaim).toBe(0);

    // The loan is taken on default and its claim released: there is nothing left to renew.
    reachEnforcementDate(world, booked);
    await act(world, `/api/loans/${booked.loanId}/enforce`);
    await landed(world);
    expect((await act(world, `/api/claims/${id}/release`)).statusCode).toBe(200);
    expect(expectProblem(await renew(), 409, "conflict").detail).toMatch(/has been released/);

    // A loan that is repaid while its claim still stands: the claim is released, not renewed.
    await database.pool.query("update claims set status = 'registered'");
    await database.pool.query("update loans set status = 'repaid'");
    expect(expectProblem(await renew(), 409, "conflict").detail).toMatch(/loan of this claim is closed/);
    expect(world.midnight.calls.renewClaim).toBe(0);
  });

  it("books and closes a claim-only loan for the bank's own loan system", async () => {
    const key = { authorization: `Bearer ${LOAN_SYSTEM_KEY}` };
    const system = (method: "GET" | "POST", path: string, body?: unknown) =>
      world.call(null, method, `/api/booking${path}`, body, key);
    const shipment = { carrierCode: CARRIER_CODE, blNumber: BL_NUMBER };
    const booking = {
      reference: "LN-2027-0001",
      ...shipment,
      client: "Ceylon Tea Exports",
      amount: "120000.00",
      currency: "USD",
      tenorDays: 60,
    };

    const free = await system("POST", "/shipments/check", shipment);
    expect(free.statusCode).toBe(200);
    expect(Object.keys(free.json<object>()).sort()).toEqual(["checkedAt", "result"]);
    expect(free.json()).toMatchObject({ result: "free" });

    const booked = await system("POST", "/loans", booking);
    expect(booked.statusCode).toBe(201);
    expect(booked.json()).toMatchObject({
      reference: booking.reference,
      status: "registering",
      reason: null,
    });
    await world.runner.runDue();
    expect((await system("GET", `/loans/${booking.reference}`)).json()).toMatchObject({ status: "booked" });
    expect(world.midnight.calls.registerClaim).toBe(1);
    expect(world.coreBanking.paid.size).toBe(1);
    // The same reference again is the same booking.
    const again = await system("POST", "/loans", booking);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ status: "booked" });
    expect(await rows("select collateral_method, status from loans")).toEqual([
      { collateral_method: "claim_only", status: "active" },
    ]);
    // Nothing was built or signed on Cardano, and the platform was sent no body at all.
    expect(world.platform.received).toEqual([]);
    expect((await system("POST", "/shipments/check", shipment)).json()).toMatchObject({
      result: "already_financed",
    });

    // Repaid in the bank's own system: the claim is given up, and the shipment is free again.
    const closed = await system("POST", `/loans/${booking.reference}/close`);
    expect(closed.statusCode).toBe(200);
    expect(closed.json()).toMatchObject({ status: "closed" });
    expect(world.midnight.calls.releaseClaim).toBe(1);
    expect((await system("POST", "/shipments/check", shipment)).json()).toMatchObject({ result: "free" });

    // A shipment another member bank has a claim on is refused, in the registry's own words.
    const other = "DEMO-2026-000777";
    const blockTime = await world.deps.midnight.reader.latestBlockTime();
    await world.midnight.rival.registerClaim({
      key: shipmentKeyOf(world.deps, CARRIER_CODE, other),
      registeredAt: blockTime,
      expiresAt: blockTime + 8_000_000n,
      claimSecret: Uint8Array.from(Buffer.alloc(32, 0x77)),
    });
    const refused = await system("POST", "/loans", {
      ...booking,
      reference: "LN-2027-0002",
      blNumber: other,
    });
    const problem = expectProblem(refused, 409, "conflict");
    expect(problem.detail).toBe("Already financed by a member bank");
    expect(world.coreBanking.paid.size).toBe(1);
  });
});

describeWithDatabase("a bank-confirmed sale between two banks' nodes", () => {
  const lenderDatabase = useTestDatabase("mode_a_lender");
  const importerDatabase = useTestDatabase("mode_a_importer");
  /** Bank A, the lender. */
  let a: ConsoleWorld;
  /** Bank C, the importer's bank. Its own database; the same chains and platform. */
  let c: ConsoleWorld;
  /** Every message Bank A's node sent to another bank's node. */
  let delivered: { url: string; body: string }[];
  let peerDown: boolean;

  const TERMS = {
    mode: "bank_confirmed",
    price: "310000.00",
    lenderAmount: "255000.00",
    currency: "EUR",
    remittanceAccount: "LK-REMIT-0042",
  } as const;
  const PAYMENT_REFERENCE = "SWIFT-REF-2027-0099";

  beforeAll(() => undefined);
  beforeEach(async () => {
    await lenderDatabase().pool.query(TRUNCATE);
    await importerDatabase().pool.query(TRUNCATE);
    delivered = [];
    peerDown = false;
    // Bank A's messages go straight into Bank C's node, as the network would carry them.
    const deliver: Fetch = async (url, init) => {
      const sent = typeof init.body === "string" ? init.body : "";
      delivered.push({ url, body: sent });
      if (peerDown) throw new TypeError("fetch failed");
      const response = await c.node.app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: init.headers as Record<string, string>,
        payload: sent,
      });
      return new Response(response.statusCode === 204 ? null : response.body, {
        status: response.statusCode,
      });
    };
    a = await consoleWorld(lenderDatabase().db, { peers: [BANK_C], peerFetch: deliver });
    c = await consoleWorld(importerDatabase().db, { bank: "bank-c", shared: a, peers: [BANK_A] });
  });
  afterEach(async () => {
    await a.close();
    await c.close();
  });

  const importerRows = async () =>
    (await importerDatabase().pool.query<Record<string, unknown>>("select * from listings")).rows;
  const sales = async (world: ConsoleWorld) => (await read<{ items: Sale[] }>(world, "/api/mode-a")).items;

  /** A message as Bank A's node would send it: terms that hash to their hash, signed. */
  function message(
    change: Partial<{ terms: ModeATerms; termsSalt: string; termsHash: string; listingId: string }> = {},
  ) {
    const terms: ModeATerms = {
      price: 31_000_000,
      lender_amount: 25_500_000,
      currency: "EUR",
      remittance_account: "LK-REMIT-0042",
    };
    const salt = "5a".repeat(32);
    return {
      listingId: "lst-1",
      titleId: TITLE_ID,
      buyer: BUYER,
      expiresAt: c.clock.now() + DAY_MS,
      terms,
      termsSalt: salt,
      termsHash: hex(termsHash(Buffer.from(salt, "hex"), terms)),
      ...change,
    };
  }
  const signedBy = (body: unknown, at: number, secret: Uint8Array = PEER_SECRET, id = "bank-a") => ({
    "x-peer-id": id,
    "x-peer-timestamp": String(at),
    "x-peer-signature": peerSignature(secret, id, at, body),
  });
  const post = (body: unknown, headers: Record<string, string>) =>
    c.call(null, "POST", "/api/peer/mode-a-terms", body, headers);

  it("mode_a_platform_receives_only_terms_hash, and the sale runs to the release of the claim", async () => {
    const booked = await bookedLoan(a);
    const listing = await offered(a, "bank_confirmed");
    expect(listing).toMatchObject({ mode: "bank_confirmed", price: null, buyerBank: BANK_C.name });
    const before = a.platform.received.length;

    // The importer's bank's node is down: nothing is signed, and the platform is told nothing.
    peerDown = true;
    expectProblem(await act(a, `/api/listings/${listing.id}/approve`, TERMS), 503, "dependency-unavailable");
    expect(a.platform.received).toHaveLength(before);
    peerDown = false;

    const approved = await act(a, `/api/listings/${listing.id}/approve`, TERMS);
    expect(approved.statusCode).toBe(200);
    const hash = String(approved.json<Listing>().termsHash);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // The platform got the hash of the terms. Not the price, the share, the currency or the account.
    expect(calls(a, before)).toEqual(["approveListing", "postWitness"]);
    expect(a.platform.received[before]?.body).toEqual({ termsHash: hash });
    const salt = (
      await lenderDatabase().pool.query<{ terms_salt: Buffer }>("select terms_salt from listings")
    ).rows[0]?.terms_salt;
    const platformLog = () => JSON.stringify(a.platform.received);
    const hiddenFromPlatform = [
      "31000000",
      "25500000",
      "310000.00",
      "255000.00",
      "EUR",
      "LK-REMIT-0042",
      "remittance",
      String(salt?.toString("hex")),
      "250000.00",
      APPROVAL.clientRef,
    ];
    for (const hidden of hiddenFromPlatform) expect(platformLog()).not.toContain(hidden);
    // The same terms were sent to the other node twice (once while it was down) under one salt.
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.body).toBe(delivered[0]?.body);
    expect(delivered[1]?.url).toBe("http://bank-c.test/api/peer/mode-a-terms");

    // The importer's bank holds the terms, and knows nothing of the loan behind them.
    await landed(a, c);
    const [held] = await sales(c);
    expect(held).toMatchObject({
      role: "importer_bank",
      state: "awaiting_payment",
      termsHash: hash,
      terms: {
        price: "310000.00",
        lenderAmount: "255000.00",
        currency: "EUR",
        remittanceAccount: "LK-REMIT-0042",
      },
      termsVerified: true,
      loanId: null,
      exporter: null,
    });
    const importerScreen = (await c.call(c.officer, "GET", "/api/mode-a")).body;
    for (const hidden of [
      booked.loanId,
      APPROVAL.clientRef,
      "250000",
      "bank-a",
      BANK_A.name,
      "Bank A",
      "9.5 percent",
    ])
      expect(importerScreen).not.toContain(hidden);
    // Nor do its other screens show a loan, a listing to approve or a claim.
    expect((await read<{ items: unknown[] }>(c, "/api/portfolio")).items).toEqual([]);
    expect((await read<{ items: unknown[] }>(c, "/api/listings/pending")).items).toEqual([]);
    expect((await read<{ items: unknown[] }>(c, "/api/claims")).items).toEqual([]);

    const [lent] = await sales(a);
    expect(lent).toMatchObject({
      role: "lender",
      state: "awaiting_payment",
      loanId: booked.loanId,
      termsVerified: true,
    });

    // Each bank does its own part only.
    expectProblem(
      await act(a, `/api/mode-a/${lent?.id}/confirm-payment`, { paymentReference: "X" }),
      403,
      "forbidden",
    );
    expectProblem(
      await act(c, `/api/mode-a/${held?.id}/sign-release`, { fundsReceived: true, remainderSent: true }),
      403,
      "forbidden",
    );
    // The lender has nothing to sign until the importer's bank has confirmed the payment.
    const tooSoon = expectProblem(
      await act(a, `/api/mode-a/${lent?.id}/sign-release`, { fundsReceived: true, remainderSent: true }),
      409,
      "conflict",
    );
    expect(tooSoon.detail).toMatch(/has not confirmed the payment/);

    // The importer's bank confirms the payment. Cardano and the platform get the hash of its reference.
    const mark = a.platform.received.length;
    const confirmed = await act(c, `/api/mode-a/${held?.id}/confirm-payment`, {
      paymentReference: PAYMENT_REFERENCE,
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.json<Sale>()).toMatchObject({
      state: "awaiting_signatures",
      signatures: { importerBank: true },
    });
    expect(calls(a, mark)).toEqual(["requestReleaseTransaction", "postWitness"]);
    expect(a.platform.received[mark]?.body).toEqual({ paymentRef: hex(blake2b256(utf8(PAYMENT_REFERENCE))) });
    expect(platformLog()).not.toContain(PAYMENT_REFERENCE);
    const release = lastBuilt(a);

    // The lender signs only when the officer says the funds arrived and the remainder went on.
    for (const body of [{ fundsReceived: false, remainderSent: true }, { fundsReceived: true }, {}])
      expectProblem(await act(a, `/api/mode-a/${lent?.id}/sign-release`, body), 400, "validation-error");
    const signed = await act(a, `/api/mode-a/${lent?.id}/sign-release`, {
      fundsReceived: true,
      remainderSent: true,
    });
    expect(signed.statusCode).toBe(200);
    expect(signed.json<Sale>().signatures.lender).toBe(true);
    // Two witnesses on the one transaction: the importer's bank's member key, the loan's one-time key.
    const witnesses = a.platform.witnesses.filter((witness) => witness.transactionId === release);
    expect(witnesses).toHaveLength(2);
    const keys = witnesses.map((witness) => witnessesOf(witness.witness)[0]?.publicKey);
    expect(new Set(keys).size).toBe(2);

    // The release lands: the title is the importer's, the loan is repaid, the claim is given up.
    expect(a.midnight.calls.releaseClaim).toBe(0);
    await landed(a, c);
    expect((await a.chain.titleByToken(TITLE_ID))?.datum).toMatchObject({
      holder: BUYER,
      status: { kind: "Active" },
    });
    expect(
      (await read<{ loan: Record<string, string> }>(a, `/api/loans/${booked.loanId}`)).loan,
    ).toMatchObject({
      state: "repaid",
      claimState: "released",
    });
    expect(a.midnight.calls.releaseClaim).toBe(1);
    expect((await sales(a))[0]?.state).toBe("released");
    expect((await sales(c))[0]?.state).toBe("released");

    // The whole run, as the platform's request log would hold it.
    for (const hidden of hiddenFromPlatform) expect(platformLog()).not.toContain(hidden);
    const fields = new Set(a.platform.received.flatMap((call) => Object.keys(call.body ?? {})));
    expect([...fields].sort()).toEqual([
      "claimCommitment",
      "enforceableAfter",
      "lender",
      "paymentRef",
      "reportHash",
      "termsHash",
      "witness",
    ]);
  });

  it("peer_terms_rejects_bad_hmac_or_stale_timestamp", async () => {
    const body = message();
    const now = c.clock.now();
    const good = signedBy(body, now);
    const flipped = good["x-peer-signature"].replace(/.$/, (last) => (last === "0" ? "1" : "0"));
    const refused: [string, unknown, Record<string, string>][] = [
      ["no headers at all", body, {}],
      ["no signature", body, { "x-peer-id": "bank-a", "x-peer-timestamp": String(now) }],
      ["a signature with one character changed", body, { ...good, "x-peer-signature": flipped }],
      [
        "a signature under another secret",
        body,
        signedBy(body, now, Uint8Array.from(Buffer.alloc(32, 0x5d))),
      ],
      ["a bank this node does not know", body, signedBy(body, now, PEER_SECRET, "bank-b")],
      ["this node's own ID", body, signedBy(body, now, PEER_SECRET, "bank-c")],
      ["a body changed after it was signed", { ...body, buyer: "0d".repeat(28) }, good],
      ["a time changed after it was signed", body, { ...good, "x-peer-timestamp": String(now + 1) }],
      ["older than five minutes", body, signedBy(body, now - PEER_MAX_AGE_MS - 1)],
      ["dated more than five minutes ahead", body, signedBy(body, now + PEER_MAX_AGE_MS + 1)],
      ["a time that is not a time", body, { ...good, "x-peer-timestamp": "now" }],
    ];
    for (const [name, payload, headers] of refused) {
      const response = await post(payload, headers);
      expect(response.statusCode, name).toBe(401);
      expectProblem(response, 401, "unauthenticated");
    }
    // An officer's session does not stand in for the HMAC.
    expectProblem(await c.call(c.approver, "POST", "/api/peer/mode-a-terms", body), 401, "unauthenticated");
    expect(await importerRows()).toEqual([]);

    // The message as it was signed is taken, once, and again without a second row.
    expect((await post(body, good)).statusCode).toBe(204);
    expect((await post(body, good)).statusCode).toBe(204);
    expect(await importerRows()).toHaveLength(1);
    // A recording of it, played after five minutes, is refused.
    c.clock.advance(PEER_MAX_AGE_MS + 1_000);
    expectProblem(await post(body, good), 401, "unauthenticated");
  });

  it("peer_terms_hash_mismatch_rejected", async () => {
    const now = c.clock.now();
    const honest = message();
    const wrong = [
      message({ termsHash: "0f".repeat(32) }),
      message({ termsSalt: "5b".repeat(32), termsHash: honest.termsHash }),
      message({ terms: { ...honest.terms, lender_amount: 25_500_001 }, termsHash: honest.termsHash }),
      message({
        terms: { ...honest.terms, remittance_account: "LK-REMIT-0043" },
        termsHash: honest.termsHash,
      }),
    ];
    for (const body of wrong) {
      // Signed correctly by the bank this node knows: it is the content that is wrong.
      const refused = await post(body, signedBy(body, now));
      const problem = expectProblem(refused, 400, "validation-error");
      expect(problem.detail).toMatch(/do not hash/);
    }
    expect(await importerRows()).toEqual([]);

    expect((await post(honest, signedBy(honest, now))).statusCode).toBe(204);
    const [row] = await importerRows();
    expect(row).toMatchObject({
      role: "importer_bank",
      loan_id: null,
      terms_hash: honest.termsHash,
      peer_id: "bank-a",
    });
  });

  it("confirm_release_refuses_wrong_terms_hash: the listing on the chain is not the one this bank holds terms for", async () => {
    // Bank C holds terms for the listing, received from the lender.
    const held = message();
    expect((await post(held, signedBy(held, c.clock.now()))).statusCode).toBe(204);
    // On Cardano the listing carries another hash: other terms than the ones the two banks agreed.
    a.platform.listings.push({
      id: held.listingId,
      titleId: TITLE_ID,
      mode: "bank_confirmed",
      buyer: BUYER,
      buyerBank: TEST_MNEMONIC_KEY_HASH,
      expiresAt: held.expiresAt,
    });
    a.chain.setTitle(
      TITLE_ID,
      titleOnChain({
        ...TITLE_DATUM,
        status: {
          kind: "Listed",
          pledge: null,
          terms: {
            buyer: BUYER,
            expiresAt: BigInt(held.expiresAt),
            settlement: {
              kind: "BankConfirmed",
              buyerBank: TEST_MNEMONIC_KEY_HASH,
              termsHash: "0f".repeat(32),
            },
          },
        },
      }),
    );
    const [sale] = await sales(c);
    expect(sale).toMatchObject({ termsHash: held.termsHash, termsVerified: false });

    const refused = await act(c, `/api/mode-a/${sale?.id}/confirm-payment`, {
      paymentReference: PAYMENT_REFERENCE,
    });

    const problem = expectProblem(refused, 409, "conflict");
    expect(problem.detail).toContain("wrong_title_status");
    // Bank C's key signed nothing, and nothing is on record as signed.
    expect(a.platform.witnesses).toEqual([]);
    expect((await importerDatabase().pool.query("select 1 from chain_txs")).rowCount).toBe(0);
    expect((await sales(c))[0]).toMatchObject({
      state: "awaiting_payment",
      signatures: { importerBank: false },
    });
    expect((await a.chain.titleByToken(TITLE_ID))?.datum.status.kind).toBe("Listed");
  });
});

describeWithDatabase("the demo faucet", () => {
  const testDatabase = useTestDatabase("faucet");
  let world: ConsoleWorld | undefined;

  beforeEach(async () => {
    await testDatabase().pool.query(TRUNCATE);
  });
  afterEach(async () => {
    await world?.close();
    world = undefined;
  });

  const recipient = testAddress(IMPORTER_ADDRESS);
  const mint = (
    node: ConsoleWorld,
    body: unknown = { recipient, quantity: 250_000 },
    origin: string | null = WEB_ORIGIN,
  ) => node.call(null, "POST", "/api/demo/tusd-mint", body, origin === null ? {} : { origin });

  it("tusd_mint_only_bank_c_in_demo_mode", async () => {
    expect(addressHex(recipient)).toBe(IMPORTER_ADDRESS);

    // Bank A, even in demo mode: the route does not exist.
    world = await consoleWorld(testDatabase().db, { demoMode: true });
    expectProblem(await mint(world), 404, "not-found");
    expect(world.node.app.apiRoutes.map((route) => route.url)).not.toContain("/api/demo/tusd-mint");
    await world.close();

    // Bank C with demo mode off: it does not exist either.
    world = await consoleWorld(testDatabase().db, { bank: "bank-c" });
    expectProblem(await mint(world), 404, "not-found");
    await world.close();

    // Bank C in demo mode.
    world = await consoleWorld(testDatabase().db, { bank: "bank-c", demoMode: true });
    const node = world;
    // Only the web app's origin is answered; a page of another origin, or none, is refused.
    for (const origin of [null, "https://elsewhere.example", `${WEB_ORIGIN}.elsewhere.example`, "null"]) {
      const refused = await mint(node, undefined, origin);
      expectProblem(refused, 403, "forbidden");
      expect(refused.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect(node.platform.received).toEqual([]);

    const minted = await mint(node);
    expect(minted.statusCode).toBe(200);
    expect(minted.headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
    expect(minted.headers.vary).toContain("Origin");
    expect(minted.json()).toMatchObject({ quantity: 250_000 });
    expect(minted.json<{ txHash: string }>().txHash).toBe(node.platform.built.get(lastBuilt(node))?.txHash);
    expect(calls(node)).toEqual(["requestTusdMintTransaction", "postWitness"]);
    expect(node.platform.received[0]?.body).toEqual({ recipient, quantity: 250_000 });
    // Signed by Bank C's member key, and by nothing else.
    expect(witnessesOf(node.platform.witnesses[0]?.witness ?? "")).toHaveLength(1);

    // The preflight a browser sends first is answered for the web app only.
    const preflight = (origin: string) =>
      node.node.app.inject({ method: "OPTIONS", url: "/api/demo/tusd-mint", headers: { origin } });
    expect((await preflight(WEB_ORIGIN)).headers["access-control-allow-origin"]).toBe(WEB_ORIGIN);
    expect(
      (await preflight("https://elsewhere.example")).headers["access-control-allow-origin"],
    ).toBeUndefined();

    // Not a quantity, too much, or not a test-network address: refused before anything is built.
    for (const body of [
      { recipient, quantity: 0 },
      { recipient, quantity: MAX_MINT + 1 },
      { recipient, quantity: 1.5 },
      {
        recipient: "addr1qxy2k7y9l2rq0wd6q0d4c9z8x7v6b5n4m3l2k1j0h9g8f7d6s5a4p3o2i1u0y9t8r7e6w5q4",
        quantity: 1,
      },
      { recipient, quantity: 1, policy: "anything" },
    ])
      expectProblem(await mint(node, body), 400, "validation-error");
    expect(calls(node)).toHaveLength(2);

    // A mint the platform built differently is not signed: more tokens, or tokens for somebody else.
    for (const tamper of [
      (model: Parameters<NonNullable<typeof node.platform.tamper>>[0]) => {
        model.mint = new Map([[DEPOSIT_UNIT, 250_001n]]);
        const [first] = model.outputs;
        if (first) first.assets = new Map([[DEPOSIT_UNIT, 250_001n]]);
      },
      (model: Parameters<NonNullable<typeof node.platform.tamper>>[0]) => {
        const [first] = model.outputs;
        if (first) first.address = STRANGER_ADDRESS;
      },
    ]) {
      node.platform.tamper = tamper;
      expectProblem(await mint(node), 409, "conflict");
    }
    node.platform.tamper = undefined;
    expect(node.platform.witnesses).toHaveLength(1);

    // A few times a minute, and then no more.
    const answers: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) answers.push((await mint(node)).statusCode);
    expect(answers.filter((status) => status === 200)).toHaveLength(3);
    expect(answers.slice(3)).toEqual([429, 429, 429]);
  });
});
