import { readTransaction } from "@clearshade/cardano";
import { termsHash } from "@clearshade/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LIFE_CYCLE_LIMIT_MS, SET_UP_LIMIT_MS } from "../../../../packages/cardano/test/chain-fixture.js";
import { keyHashOf, witnessesOf } from "../../src/transactions/tx-bytes.js";
import { EMAIL, signIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { LENDER_KEY, SPONSOR_KEY, STRANGER_KEY, testKey, WALLET_KEY, witnessSet } from "./harness.js";
import { DAY, issuedScene, pledgedScene, type IssuedScene, type PledgedScene } from "./pledged-scene.js";

const found = await findTestDatabase();
const MINUTE = 60_000;

/** A fixed test key: the importer's bank's key in the registry of the chain in memory. */
const BUYER_BANK_KEY = testKey(0x07);
/** Hashes of made-up payment references. The references themselves exist nowhere. */
const PAYMENT_REF = "9a".repeat(32);
const TERMS_HASH = "74".repeat(32);
/** Made-up terms of a sale of a title that is not pledged. The account is no account. */
const TERMS = {
  price: 5_000_000,
  lender_amount: 0,
  currency: "USD",
  remittance_account: "TEST-ACCOUNT-0001",
};

type Pending = {
  id: string;
  status: string;
  txHash: string;
  cbor?: string;
  requiredSigners: { role: string; signed: boolean }[];
};

/** A pledged title listed for a bank-confirmed sale to the importer, confirmed by Bank B: built, signed, landed. */
async function listedForBanks(scene: PledgedScene): Promise<string> {
  const proposal = {
    settlement: "bank_confirmed",
    buyerOrganisationId: scene.world.org["demo-imports-hamburg"],
    buyerBankOrganisationId: scene.world.org["bank-b"],
    buyerBankKeyHash: BUYER_BANK_KEY.keyHash,
    expiresAt: scene.world.now().getTime() + 3 * DAY,
  };
  // The terms of a pledged title, however well-formed, are refused and kept nowhere.
  for (const terms of [TERMS, { ...TERMS, lender_amount: 35_000 }]) {
    const refused = await scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/listings`, {
      ...proposal,
      terms,
    });
    expectProblem(refused, 400, "validation-error");
    expect(refused.body).not.toContain("TEST-ACCOUNT");
  }
  expect((await scene.world.seeded.database.admin.query("select 1 from listings")).rowCount).toBe(0);
  const proposed = await scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/listings`, proposal);
  expect(proposed.statusCode, proposed.body).toBe(201);
  const { listingId, status } = proposed.json<{ listingId: string; status: string }>();
  expect(status).toBe("awaiting_lender");
  // The lender's node approves with the hash of the terms it agreed with the buyer's bank: nothing else.
  const approved = await scene
    .nodeClient(scene.world.seeded.keys["bank-a/bank-node"])
    .approveListing(listingId, { termsHash: TERMS_HASH }, `list:${listingId}`);
  expect((await scene.lenderSigns(approved)).statusCode).toBe(200);
  await scene.landAs("listed", "listed");
  expect(scene.titleOnChain()).toMatchObject({
    status: {
      kind: "Listed",
      terms: {
        buyer: WALLET_KEY.keyHash,
        settlement: { kind: "BankConfirmed", buyerBank: BUYER_BANK_KEY.keyHash, termsHash: TERMS_HASH },
      },
    },
  });
  return listingId;
}

/*
 * Item 11 of #43, the release of a bank-confirmed sale of a pledged title, with its three
 * witnesses: the buyer's bank, the holder in custody, the lender. Built by the real builder on the
 * chain in memory; the two banks are fixed test keys that really sign, through the bank node's own
 * client.
 */
describe.skipIf(!found.ok)("releasing a bank-confirmed sale: the bank asks first", () => {
  let scene: PledgedScene;
  let listingId = "";
  let first: Pending;
  const bankBWitness = (pending: { id: string; txHash?: string }, signer = BUYER_BANK_KEY) =>
    scene.post(scene.bankB(), `/v1/transactions/${pending.id}/witnesses`, {
      witness: witnessSet([signer.witness(pending.txHash ?? "")]),
    });
  const nodeA = () => scene.nodeClient(scene.world.seeded.keys["bank-a/bank-node"]);
  const nodeB = () => scene.nodeClient(scene.world.seeded.keys["bank-b/bank-node"]);
  const custodySignatures = async () =>
    (
      await scene.world.seeded.database.admin.query(
        "select 1 from custody_intents where action = 'confirm_release'",
      )
    ).rowCount;

  beforeAll(async () => {
    if (!found.ok) return;
    scene = await pledgedScene(found.url, { banks: [BUYER_BANK_KEY.keyHash] });
    listingId = await listedForBanks(scene);
  }, SET_UP_LIMIT_MS + LIFE_CYCLE_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  it("shows the buyer's bank the sale it confirms, and keeps every amount away from the platform", async () => {
    // By its ID: the list a node reads holds only what waits for its approval as a lender.
    expect((await scene.get(scene.bankB(), `/v1/listings/${listingId}`)).json()).toMatchObject({
      id: listingId,
      titleId: scene.titleId,
      settlement: "bank_confirmed",
      status: "open",
      termsHash: TERMS_HASH,
    });
    expect(await nodeB().getListings()).toEqual([]);
    // Approved and on Cardano: it no longer waits for Bank A either.
    expect(await nodeA().getListings()).toEqual([]);
    // Acceptance criterion 5, as a question to the database: no Mode A amount of a pledged title.
    const amounts = await scene.world.seeded.database.admin.query(
      `select 1 from listings
        where pledged and mode = 'bank_confirmed'
          and (price is not null or lender_amount is not null or mode_a_terms is not null or terms_salt is not null)`,
    );
    expect(amounts.rowCount).toBe(0);
    const row = await scene.world.seeded.database.admin.query<Record<string, unknown>>(
      "select terms_hash, price, lender_amount, mode_a_terms from listings where id = $1",
      [listingId],
    );
    expect(row.rows[0]).toEqual({
      terms_hash: TERMS_HASH,
      price: null,
      lender_amount: null,
      mode_a_terms: null,
    });
    // Nor can anyone send one: a price with a bank-confirmed sale, an amount with a terms hash.
    expectProblem(
      await scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/listings`, {
        settlement: "bank_confirmed",
        buyerOrganisationId: scene.world.org["demo-imports-hamburg"],
        buyerBankOrganisationId: scene.world.org["bank-b"],
        buyerBankKeyHash: BUYER_BANK_KEY.keyHash,
        expiresAt: scene.world.now().getTime() + DAY,
        price: "50000",
      }),
      400,
      "validation-error",
    );
    expectProblem(
      await scene.post(scene.bankA(), `/v1/listings/${listingId}/approve`, {
        termsHash: TERMS_HASH,
        lenderAmount: 35_000,
      }),
      400,
      "validation-error",
    );
  });

  it("builds the release for the buyer's bank only, for two hours, and tells the lender", async () => {
    const release = (headers: Record<string, string>, body: object = { paymentRef: PAYMENT_REF }) =>
      scene.post(headers, `/v1/listings/${listingId}/release-transaction`, body);
    // The lender's bank is not the buyer's bank; a person is not a node; a reference is not a hash.
    expectProblem(await release(scene.bankA()), 404, "not-found");
    expectProblem(await release(scene.exporter.headers), 403, "forbidden");
    expectProblem(await release(scene.bankB(), { paymentRef: "INV-2026-0042" }), 400, "validation-error");
    expect(await nodeB().getReleaseTransaction(listingId)).toBeNull();

    first = (await nodeB().requestReleaseTransaction(
      listingId,
      { paymentRef: PAYMENT_REF },
      "release:listing-1",
    )) as unknown as Pending;
    expect(first.status).toBe("built");
    expect(first.requiredSigners).toEqual([
      { role: "bank", signed: false },
      { role: "holder", signed: false },
      { role: "lender", signed: false },
      { role: "feeSponsor", signed: false },
    ]);
    const view = readTransaction(first.cbor ?? "");
    expect([...view.requiredSigners].sort()).toEqual(
      [BUYER_BANK_KEY.keyHash, scene.world.holderKey, LENDER_KEY.keyHash].sort(),
    );
    // Two hours, the builder's window for a release, and no more.
    expect((view.validToSlot ?? 0) - scene.world.chain.tip).toBe(120 * 60);

    // The lender is asked for its signature: which listing, which transaction, and nothing of the payment.
    const asked = await scene.world.seeded.database.admin.query<{ audience_org_id: string; data: unknown }>(
      "select audience_org_id, data from events where type = 'release.signature_requested'",
    );
    expect(asked.rows).toEqual([
      { audience_org_id: scene.world.org["bank-a"], data: { listingId, transactionId: first.id } },
    ]);
    // Both banks read the same transaction; nobody else reads it; a second one is not built beside it.
    expect((await nodeA().getReleaseTransaction(listingId))?.id).toBe(first.id);
    expect((await nodeB().getReleaseTransaction(listingId))?.cbor).toBe(first.cbor);
    expectProblem(
      await scene.get(scene.exporter.headers, `/v1/listings/${listingId}/release-transaction`),
      404,
      "not-found",
    );
    expectProblem(await release(scene.bankB(), { paymentRef: "9b".repeat(32) }), 409, "conflict");
  });

  it("does not let custody sign for the holder until its member has confirmed the funds", async () => {
    // Each bank's key signs only from its own node.
    expectProblem(await bankBWitness(first, LENDER_KEY), 422, "invalid-witness");
    expectProblem(await scene.lenderSigns(first, BUYER_BANK_KEY), 422, "invalid-witness");
    expectProblem(await bankBWitness(first, STRANGER_KEY), 422, "invalid-witness");
    expect((await bankBWitness(first)).json()).toMatchObject({ status: "built" });
    const afterBoth = (await scene.lenderSigns(first)).json<Pending>();
    // Both banks have signed. The holder has not said the money arrived: custody signs nothing.
    expect(afterBoth.status).toBe("built");
    expect(afterBoth.requiredSigners).toEqual([
      { role: "bank", signed: true },
      { role: "holder", signed: false },
      { role: "lender", signed: true },
      { role: "feeSponsor", signed: false },
    ]);
    expect(await custodySignatures()).toBe(0);
    expect(await scene.submitAll()).toEqual([]);
    expect(scene.titleOnChain().status.kind).toBe("Listed");
    // The importer cannot confirm for the seller, and a bank's node cannot either.
    const confirm = (headers: Record<string, string>) =>
      scene.post(headers, `/v1/listings/${listingId}/confirm-funds`, { confirmed: true });
    expectProblem(await confirm(scene.importer.headers), 404, "not-found");
    expectProblem(await confirm(scene.bankB()), 403, "forbidden");
    expectProblem(
      await scene.post(scene.exporter.headers, `/v1/listings/${listingId}/confirm-funds`, {}),
      400,
      "validation-error",
    );
    expect(await custodySignatures()).toBe(0);
  });

  it(
    "builds a new release when the first has lapsed, and releases the title once all three have signed",
    async () => {
      // Two hours pass. The first release can no longer land; its validity is never extended.
      scene.world.advance(121 * MINUTE);
      const second = (await nodeB().requestReleaseTransaction(
        listingId,
        { paymentRef: PAYMENT_REF },
        "release:listing-1:again",
      )) as unknown as Pending;
      expect(second.id).not.toBe(first.id);
      expect(second.txHash).not.toBe(first.txHash);
      expect((await bankBWitness(second)).json()).toMatchObject({ status: "built" });
      const lenderPending = await nodeA().getReleaseTransaction(listingId);
      expect(lenderPending?.id).toBe(second.id);
      expect((await scene.lenderSigns(second)).json()).toMatchObject({ status: "built" });

      // Twenty minutes later (longer than any other custody intent lives) the seller confirms.
      scene.world.advance(20 * MINUTE);
      const exporter = await signIn(scene.world.app, EMAIL.exporter);
      const confirmed = await scene.post(exporter.headers, `/v1/listings/${listingId}/confirm-funds`, {
        confirmed: true,
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      expect(confirmed.json()).toEqual({ fundsConfirmedAt: scene.world.now().toISOString() });
      // Custody signed against that confirmation, for exactly this payment reference; the sponsor last.
      const intents = await scene.world.seeded.database.admin.query<{ expected: { spend?: unknown } }>(
        "select expected from custody_intents where action = 'confirm_release'",
      );
      expect(intents.rowCount).toBe(1);
      expect(JSON.stringify(intents.rows[0]?.expected)).toContain(PAYMENT_REF);
      const done = await nodeB().getReleaseTransaction(listingId);
      expect(done).toMatchObject({ id: second.id, status: "signed" });

      const landed = await scene.landAs("released", "active");
      expect(
        witnessesOf(landed)
          .map((witness) => keyHashOf(witness.publicKey))
          .sort(),
      ).toEqual(
        [BUYER_BANK_KEY.keyHash, scene.world.holderKey, LENDER_KEY.keyHash, SPONSOR_KEY.keyHash].sort(),
      );
      // The title is the buyer's, and the pledge is gone.
      expect(scene.titleOnChain()).toMatchObject({ holder: WALLET_KEY.keyHash, status: { kind: "Active" } });
      const listing = await scene.get({ cookie: exporter.cookie }, `/v1/listings/${listingId}`);
      expect(listing.json()).toMatchObject({
        status: "sold",
        releaseTransactionId: second.id,
        fundsConfirmedAt: scene.world.now().toISOString(),
      });
      // Saying it again changes nothing.
      const again = await scene.post(exporter.headers, `/v1/listings/${listingId}/confirm-funds`, {
        confirmed: true,
      });
      expect(again.json()).toEqual(confirmed.json());
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it("kept the payment reference's hash only, and named no lender and no amount in any event", async () => {
    const events = await scene.world.seeded.database.admin.query<{ type: string; data: unknown }>(
      "select type, data from events",
    );
    for (const event of events.rows) expect(JSON.stringify(event.data)).not.toMatch(/Bank A|amount|price/i);
    expect(scene.world.logs.text).not.toContain(PAYMENT_REF);
    expect(scene.world.logs.text).not.toContain("DEMO 000");
  });
});

describe.skipIf(!found.ok)("releasing a bank-confirmed sale: the seller confirms first", () => {
  let scene: PledgedScene;
  let listingId = "";

  beforeAll(async () => {
    if (!found.ok) return;
    // A platform set to a ten-minute release: RELEASE_WINDOW_MINUTES may be shorter than two hours.
    scene = await pledgedScene(found.url, { banks: [BUYER_BANK_KEY.keyHash], releaseWindowMs: 10 * MINUTE });
    listingId = await listedForBanks(scene);
  }, SET_UP_LIMIT_MS + LIFE_CYCLE_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  it(
    "records the confirmation without a transaction, then signs for the holder as soon as the banks have",
    async () => {
      const confirmed = await scene.post(scene.exporter.headers, `/v1/listings/${listingId}/confirm-funds`, {
        confirmed: true,
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      // Nothing is built and nothing is signed by a confirmation alone.
      const before = await scene.world.seeded.database.admin.query(
        "select 1 from transactions where purpose = 'confirmRelease'",
      );
      expect(before.rowCount).toBe(0);

      const nodeB = scene.nodeClient(scene.world.seeded.keys["bank-b/bank-node"]);
      const pending = await nodeB.requestReleaseTransaction(
        listingId,
        { paymentRef: PAYMENT_REF },
        "release:listing-2",
      );
      const view = readTransaction(pending.cbor ?? "");
      expect((view.validToSlot ?? 0) - scene.world.chain.tip).toBe(10 * 60);

      // The holder's key does not sign before both banks have: it is never the first signature on a release.
      const bank = await scene.post(scene.bankB(), `/v1/transactions/${pending.id}/witnesses`, {
        witness: witnessSet([BUYER_BANK_KEY.witness(pending.txHash ?? "")]),
      });
      expect(bank.json()).toMatchObject({ status: "built" });
      const lender = await scene.lenderSigns(pending);
      expect(lender.json<Pending>()).toMatchObject({
        status: "signed",
        requiredSigners: [
          { role: "bank", signed: true },
          { role: "holder", signed: true },
          { role: "lender", signed: true },
          { role: "feeSponsor", signed: true },
        ],
      });
      await scene.landAs("released", "active");
      expect(scene.titleOnChain()).toMatchObject({ holder: WALLET_KEY.keyHash, status: { kind: "Active" } });
    },
    LIFE_CYCLE_LIMIT_MS,
  );
});

describe.skipIf(!found.ok)("a bank-confirmed sale of a title that is not pledged", () => {
  let scene: IssuedScene;

  beforeAll(async () => {
    if (!found.ok) return;
    scene = await issuedScene(found.url, { banks: [BUYER_BANK_KEY.keyHash] });
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  it(
    "hashes the seller's terms, shows them to the buyer's bank only, and releases with two witnesses",
    async () => {
      const propose = (changes: Record<string, unknown> = {}) =>
        scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/listings`, {
          settlement: "bank_confirmed",
          buyerOrganisationId: scene.world.org["demo-imports-hamburg"],
          buyerBankOrganisationId: scene.world.org["bank-b"],
          buyerBankKeyHash: BUYER_BANK_KEY.keyHash,
          expiresAt: scene.world.now().getTime() + 3 * DAY,
          terms: TERMS,
          ...changes,
        });
      // No terms, a lender's share where there is no lender, a bank that is not in the registry.
      expectProblem(await propose({ terms: undefined }), 400, "validation-error");
      expectProblem(await propose({ terms: { ...TERMS, lender_amount: 1 } }), 400, "validation-error");
      expectProblem(await propose({ buyerBankKeyHash: STRANGER_KEY.keyHash }), 400, "validation-error");
      expect(
        (await scene.world.seeded.database.admin.query("select 1 from listings where status <> 'withdrawn'"))
          .rowCount,
      ).toBe(0);

      const proposed = await propose();
      expect(proposed.statusCode, proposed.body).toBe(201);
      const { listingId, transactionId } = proposed.json<{ listingId: string; transactionId: string }>();
      expect(transactionId).toBeTruthy();
      await scene.landAs("listed", "listed");

      // The hash on Cardano is the hash of the stored terms under the stored salt.
      const row = (
        await scene.world.seeded.database.admin.query<{
          mode_a_terms: typeof TERMS;
          terms_salt: string;
          terms_hash: string;
          pledged: boolean;
        }>("select mode_a_terms, terms_salt, terms_hash, pledged from listings where id = $1", [listingId])
      ).rows[0];
      expect(row).toMatchObject({ mode_a_terms: TERMS, pledged: false });
      const expected = Buffer.from(termsHash(Buffer.from(row?.terms_salt ?? "", "hex"), TERMS)).toString(
        "hex",
      );
      expect(row?.terms_hash).toBe(expected);
      expect(scene.titleOnChain()).toMatchObject({
        status: {
          kind: "Listed",
          pledge: null,
          terms: {
            settlement: { kind: "BankConfirmed", buyerBank: BUYER_BANK_KEY.keyHash, termsHash: expected },
          },
        },
      });

      // The buyer's bank reads the terms and the salt, and can check the hash. The buyer's portal gets neither.
      const forBank = (await scene.get(scene.bankB(), `/v1/listings/${listingId}`)).json<{
        terms?: unknown;
        termsSalt?: string;
      }>();
      expect(forBank).toMatchObject({ terms: TERMS, termsSalt: row?.terms_salt, termsHash: expected });
      const forBuyer = (await scene.get({ cookie: scene.importer.cookie }, `/v1/listings/${listingId}`)).json<
        Record<string, unknown>
      >();
      expect(forBuyer.terms).toBeUndefined();
      expect(forBuyer.termsSalt).toBeUndefined();
      expectProblem(await scene.get(scene.bankA(), `/v1/listings/${listingId}`), 404, "not-found");
      // No event carries any of it.
      const events = await scene.world.seeded.database.admin.query<{ data: unknown }>(
        "select data from events",
      );
      for (const event of events.rows)
        expect(JSON.stringify(event.data)).not.toMatch(/5000000|TEST-ACCOUNT|price|amount/i);
      expect(scene.world.logs.text).not.toContain("TEST-ACCOUNT");

      // The release: the buyer's bank and the holder. There is no lender to ask.
      const confirmed = await scene.post(scene.exporter.headers, `/v1/listings/${listingId}/confirm-funds`, {
        confirmed: true,
      });
      expect(confirmed.statusCode, confirmed.body).toBe(200);
      const pending = await scene
        .nodeClient(scene.world.seeded.keys["bank-b/bank-node"])
        .requestReleaseTransaction(listingId, { paymentRef: PAYMENT_REF }, "release:listing-3");
      expect(readTransaction(pending.cbor ?? "").requiredSigners.sort()).toEqual(
        [BUYER_BANK_KEY.keyHash, scene.world.holderKey].sort(),
      );
      expect(
        (
          await scene.world.seeded.database.admin.query(
            "select 1 from events where type = 'release.signature_requested'",
          )
        ).rowCount,
      ).toBe(0);
      const signed = await scene.post(scene.bankB(), `/v1/transactions/${pending.id}/witnesses`, {
        witness: witnessSet([BUYER_BANK_KEY.witness(pending.txHash ?? "")]),
      });
      expect(signed.json()).toMatchObject({ status: "signed" });
      await scene.landAs("released", "active", WALLET_KEY.keyHash);
      expect(scene.titleOnChain()).toMatchObject({ holder: WALLET_KEY.keyHash, status: { kind: "Active" } });
    },
    LIFE_CYCLE_LIMIT_MS,
  );
});
