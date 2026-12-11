// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  addWitness,
  buildBuy,
  chainTitle,
  findOffer,
  listOffers,
  STAND_IN_CHAIN,
} from "@/app/mock-api/importer";
import { findTransaction, listTitles, resetStore, store } from "@/app/mock-api/store";
import { cancelListing, createListing, listBanks, listOwnListings } from "@/app/mock-api/trade";
import { linkWallet, walletChallenge } from "@/app/mock-api/wallet";
import { buyBody, BuyTransactionSchema, OfferSchema } from "@/lib/api/offers";
import { bytesToHex, decodeCbor, hexToBytes } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { decodeTransaction } from "@/lib/cardano/tx";
import { cbor } from "@/lib/cardano/write";
import { decodeTitleDatum } from "@/lib/chain/title-datum";
import { checkBuyTx, TxCheckError } from "@/lib/wallet/check-buy-tx";

import { OTHER_ADDRESS, OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS } from "./fake-cip30";

/*
 * The stand-in for the importer's offers and its Buy (issue #47). It does not verify a signature
 * and it has no chain (its header says so). What it does hold is tested here; above all, that the
 * Buy it builds is one the importer's own check lets through, so the screens are tried against a
 * transaction of the shape the real builder is asked for.
 */

const IMPORTER = { organisationId: "5e7e0d1b-0003-4000-8000-000000000003", role: "importer" };
const OTHER_IMPORTER = { organisationId: "5e7e0d1b-0009-4000-8000-000000000009", role: "importer" };
const EXPORTER = { organisationId: "5e7e0d1b-0002-4000-8000-000000000002", role: "exporter" };
const SIGNED = { signature: "5a".repeat(70), key: "6b".repeat(42) };
const SWAP_BILL = "SOLU2612050023";

/** A witness set with one key and one signature of the right lengths. The bytes are made up. */
const WITNESS_SET = bytesToHex(
  cbor.map([
    [cbor.uint(0), cbor.array([cbor.array([cbor.bytes("7c".repeat(32)), cbor.bytes("8d".repeat(64))])])],
  ]),
);

function link(viewer = IMPORTER, address = TEST_ADDRESS): void {
  const challenge = walletChallenge(viewer, address);
  if (!challenge.ok) throw new Error(challenge.detail);
  const linked = linkWallet(viewer, { address, nonce: challenge.answer.nonce, ...SIGNED });
  if (!linked.ok) throw new Error(linked.detail);
}

function offers(viewer = IMPORTER, keyHash: string | null = PAYMENT_KEY) {
  const outcome = listOffers(viewer, keyHash);
  if (!outcome.ok) throw new Error(outcome.detail);
  return outcome.answer.items;
}

/** The demonstration's atomic swap, as the importer's wallet sees it once linked. */
function swap() {
  const offer = offers().find((candidate) => candidate.settlement === "atomic_swap");
  if (!offer) throw new Error("the stand-in has no atomic swap offered to the importer");
  return offer;
}

const WALLET = { changeAddress: TEST_ADDRESS, usedAddresses: [TEST_ADDRESS] };
function build(listingId: string, body: Record<string, unknown> = WALLET, viewer = IMPORTER) {
  const outcome = buildBuy(viewer, listingId, body);
  if (!outcome.ok) throw new Error(`${outcome.reason}: ${outcome.detail}`);
  return outcome.answer;
}

/** What the importer's check is given: the stand-in's chain record, read as the web app reads it. */
function expectationFor(titleId: string, now = Date.now()) {
  const chain = chainTitle(titleId);
  if (!chain) throw new Error("no chain record");
  return {
    title: chain.title,
    deposit: chain.deposit,
    titleId,
    utxo: chain.utxo,
    datum: decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chain.datum)))),
    buyerKeyHash: PAYMENT_KEY,
    ownAddresses: [TEST_ADDRESS],
    now,
  };
}

beforeEach(() => resetStore());
afterEach(() => vi.useRealTimers());

describe("offers", () => {
  it("has none for a key nobody offered to, and finds the organisation's once its wallet is linked", () => {
    expect(offers()).toEqual([]);
    link();
    const found = offers();
    expect(found.length).toBeGreaterThan(0);
    for (const offer of found) {
      expect(OfferSchema.safeParse(offer).success).toBe(true);
      expect(offer.buyer.keyHash).toBe(PAYMENT_KEY);
    }
    // The key is what is asked about: another key of the same organisation has no offers.
    expect(offers(IMPORTER, OTHER_PAYMENT_KEY)).toEqual([]);
  });

  it("states the swap's price and the lender's part, and names the bill to the organisation it is offered to", () => {
    link();
    const offer = swap();
    expect(offer).toMatchObject({
      blNumber: SWAP_BILL,
      status: "open",
      pledged: true,
      price: "50000",
      lenderAmount: "35000",
      seller: { name: "Ceylon Leaf Exports" },
    });
    expect(offer).not.toHaveProperty("buyTransactionId");
    expect(findOffer(IMPORTER, offer.id)).toEqual(offer);
  });

  it("never names a lender: no bank's name or ID is in an offer", () => {
    link();
    const text = JSON.stringify(offers());
    expect(text).not.toMatch(/bank a|first ceylon|lender"/i);
    expect(swap()).not.toHaveProperty("buyerBank");
  });

  it("is only for importers, and only for a well-formed key", () => {
    expect(listOffers(EXPORTER, PAYMENT_KEY)).toMatchObject({ ok: false, reason: "forbidden" });
    for (const key of [null, "", "a1", PAYMENT_KEY.toUpperCase(), `${PAYMENT_KEY}00`])
      expect(listOffers(IMPORTER, key)).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("does not show another importer the offers made to this organisation, even under the same key", () => {
    link();
    const { id } = swap();
    // The other organisation links the very same address: the offers are still not its own.
    link(OTHER_IMPORTER);
    expect(offers(OTHER_IMPORTER)).toEqual([]);
    expect(findOffer(OTHER_IMPORTER, id)).toBeUndefined();
    expect(buildBuy(OTHER_IMPORTER, id, WALLET)).toMatchObject({ ok: false, reason: "not-found" });
  });

  it("gives no bill number for an offer made to a bare key: the key says nothing about who holds it", () => {
    vi.useFakeTimers({ now: Date.now() });
    const mine = listTitles(EXPORTER, "active", null).items[0];
    expect(mine).toBeDefined();
    const listed = createListing(EXPORTER, mine!.id, {
      settlement: "atomic_swap",
      buyerKeyHash: OTHER_PAYMENT_KEY,
      price: "1200",
      expiresAt: Date.now() + 5 * 24 * 3_600_000,
    });
    expect(listed).toMatchObject({ ok: true });
    // Not an offer until the listing is on Cardano.
    expect(offers(IMPORTER, OTHER_PAYMENT_KEY)).toEqual([]);
    vi.advanceTimersByTime(60_000);

    // Any importer whose wallet has that key sees it, and none of them is told the bill.
    for (const viewer of [IMPORTER, OTHER_IMPORTER]) {
      const [offer] = offers(viewer, OTHER_PAYMENT_KEY);
      expect(offer).toMatchObject({ titleId: mine!.id, price: "1200", lenderAmount: "0", status: "open" });
      expect(offer).not.toHaveProperty("blNumber");
      expect(offer?.buyer).toEqual({ keyHash: OTHER_PAYMENT_KEY });
    }
    // And the organisation's own offers still name theirs.
    link();
    expect(swap().blNumber).toBe(SWAP_BILL);
  });

  it("has the buyer's bank confirm a moment after a bank-settled listing is on Cardano, and not before", () => {
    vi.useFakeTimers({ now: Date.now() });
    link();
    const mine = listTitles(EXPORTER, "active", null).items[0];
    expect(mine).toBeDefined();
    const bank = listBanks("settlement")[0];
    expect(bank).toBeDefined();
    // Terms in any other shape are refused, as the API refuses them.
    for (const terms of [
      { amount: "48000", currency: "USD" },
      { price: 4_800_000, lender_amount: 1, currency: "USD", remittance_account: "TEST-ACCOUNT-0001" },
    ])
      expect(
        createListing(EXPORTER, mine!.id, {
          settlement: "bank_confirmed",
          buyerKeyHash: PAYMENT_KEY,
          buyerBankOrganisationId: bank!.id,
          terms,
          expiresAt: Date.now() + 5 * 24 * 3_600_000,
        }),
      ).toMatchObject({ ok: false, reason: "invalid" });
    const listed = createListing(EXPORTER, mine!.id, {
      settlement: "bank_confirmed",
      buyerKeyHash: PAYMENT_KEY,
      buyerBankOrganisationId: bank!.id,
      terms: { price: 4_800_000, lender_amount: 0, currency: "USD", remittance_account: "TEST-ACCOUNT-0001" },
      expiresAt: Date.now() + 5 * 24 * 3_600_000,
    });
    expect(listed).toMatchObject({ ok: true });
    const offered = () => offers().find((offer) => offer.titleId === mine!.id);
    expect(offered()).toBeUndefined();

    // Step by step: the offer shows once the listing is on Cardano, and the bank has not confirmed yet.
    let first: ReturnType<typeof offered>;
    for (let waited = 0; waited < 120_000 && !first; waited += 500) {
      vi.advanceTimersByTime(500);
      first = offered();
    }
    expect(first).toMatchObject({ settlement: "bank_confirmed", status: "open" });
    // The buyer's bank as the API names it: an ID and a display name, and no member of its own for the city.
    expect(first?.buyerBank).toEqual({ id: bank!.id, name: "Bank C (Hamburg)" });
    expect(first).not.toHaveProperty("paymentConfirmedAt");
    expect(first).not.toHaveProperty("price");

    vi.advanceTimersByTime(10_000);
    const later = offered();
    expect(later?.paymentConfirmedAt).toBeDefined();
    expect(Date.parse(later!.paymentConfirmedAt!)).toBeLessThanOrEqual(Date.now());
    expect(later).not.toHaveProperty("fundsConfirmedAt");
  });

  it("says nothing of a bank's confirmation for a sale that is paid on Cardano", () => {
    link();
    expect(swap()).not.toHaveProperty("paymentConfirmedAt");
  });

  it("drops a cancelled listing from the offers", () => {
    link();
    const { id } = swap();
    expect(cancelListing(EXPORTER, id)).toMatchObject({ ok: true });
    vi.useFakeTimers({ now: Date.now() + 60_000 });
    expect(offers().some((offer) => offer.id === id)).toBe(false);
  });
});

describe("the chain record", () => {
  it("gives the title's output and its datum as the title contract would hold them", () => {
    link();
    const { titleId } = swap();
    const chain = chainTitle(titleId);
    expect(chain).toMatchObject({ ...STAND_IN_CHAIN, utxo: { index: 0 } });
    const datum = decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chain!.datum))));
    expect(datum.status).toMatchObject({
      kind: "Listed",
      terms: { buyer: PAYMENT_KEY, settlement: { kind: "AtomicSwap", price: 50_000, lenderAmount: 35_000 } },
    });
    expect(datum.status.kind === "Listed" && datum.status.pledge?.lender).toMatch(/^[0-9a-f]{56}$/);
  });

  it("has nothing for a title that does not exist", () => {
    expect(chainTitle("00".repeat(32))).toBeUndefined();
  });
});

describe("the Buy request", () => {
  it("sends the change address and at most 50 other addresses, and nothing else a wallet connection holds", () => {
    const connection = {
      changeAddress: TEST_ADDRESS,
      usedAddresses: Array.from({ length: 60 }, () => TEST_ADDRESS),
      keyHash: "ab".repeat(28),
      utxos: ["82825820"],
      collateral: ["82825820"],
    };
    const body = buyBody(connection);
    expect(Object.keys(body)).toEqual(["changeAddress", "usedAddresses"]);
    expect(body.usedAddresses).toHaveLength(50);
    // The stand-in takes it, as the API does; and builds without any other address at all.
    link();
    expect(buildBuy(IMPORTER, swap().id, body)).toMatchObject({ ok: true });
  });

  it("builds from the change address alone: the other addresses are optional, as in the API", () => {
    link();
    expect(buildBuy(IMPORTER, swap().id, { changeAddress: TEST_ADDRESS })).toMatchObject({ ok: true });
  });
});

describe("the Buy transaction", () => {
  it("builds a Buy that the importer's own check lets through, with the listing's amounts", () => {
    link();
    const offer = swap();
    const answer = build(offer.id);
    expect(BuyTransactionSchema.safeParse(answer).success).toBe(true);
    // As the API: the transaction, its hash and when it ends. What it pays is in its bytes.
    expect(Object.keys(answer).sort()).toEqual(["transactionId", "txHash", "unsignedTx", "validTo"]);
    expect(answer.txHash).toMatch(/^[0-9a-f]{64}$/);

    const { summary } = checkBuyTx(answer.unsignedTx, expectationFor(offer.titleId));
    expect(summary).toMatchObject({ price: 50_000n, lenderAmount: 35_000n, sellerAmount: 15_000n });
    // It ends before the offer does, and within ten minutes.
    expect(summary.validUntil).toBeLessThan(summary.expiresAt);
    expect(summary.validUntil - Date.now()).toBeLessThanOrEqual(10 * 60_000);
    expect(Date.parse(answer.validTo)).toBe(summary.validUntil);
  });

  it("is refused by the check when the chain record says the listing is to another key", () => {
    link();
    const offer = swap();
    const { unsignedTx } = build(offer.id);
    const expected = { ...expectationFor(offer.titleId), buyerKeyHash: OTHER_PAYMENT_KEY };
    expect(() => checkBuyTx(unsignedTx, expected)).toThrow(TxCheckError);
  });

  it("pays the change and the collateral change back to the wallet's own address", () => {
    link();
    const { unsignedTx } = build(swap().id);
    const body = decodeTransaction(unsignedTx);
    expect(body.outputs.at(-1)?.address).toMatch(new RegExp(`^00${PAYMENT_KEY}`));
    expect(body.collateralReturn?.address).toMatch(new RegExp(`^00${PAYMENT_KEY}`));
  });

  it("shows the offer its own transaction while the wallet may still sign it", () => {
    link();
    const offer = swap();
    const { transactionId } = build(offer.id);
    expect(findOffer(IMPORTER, offer.id)).toMatchObject({ buyTransactionId: transactionId, status: "open" });
    expect(findTransaction(transactionId)).toMatchObject({ status: "built", purpose: "buy" });
    // The seller sees no payment yet: the wallet has not signed.
    const sellers = listOwnListings(EXPORTER, offer.titleId).items.find((listing) => listing.id === offer.id);
    expect(sellers?.status).toBe("open");
  });

  it.each([
    ["no addresses", {}],
    [
      "a mainnet change address",
      { changeAddress: "addr1qxs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgkrc0pu8", usedAddresses: [] },
    ],
    ["used addresses that are not a list", { changeAddress: TEST_ADDRESS, usedAddresses: TEST_ADDRESS }],
    [
      "a used address that is not an address",
      { changeAddress: TEST_ADDRESS, usedAddresses: ["addr_test1nope"] },
    ],
    // The wallet's outputs and collateral are never taken from the caller: the API refuses them too.
    ["a body that carries the wallet's outputs", { ...WALLET, utxos: ["82825820"] }],
    ["a body that carries collateral", { ...WALLET, collateral: ["82825820"] }],
    [
      "too many used addresses",
      { changeAddress: TEST_ADDRESS, usedAddresses: Array.from({ length: 51 }, () => TEST_ADDRESS) },
    ],
  ])("refuses %s", (_, body) => {
    link();
    expect(buildBuy(IMPORTER, swap().id, body)).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("answers a wallet whose key the offer is not addressed to as if there were no offer", () => {
    link();
    const { id } = swap();
    const other = { changeAddress: OTHER_ADDRESS, usedAddresses: [OTHER_ADDRESS] };
    expect(buildBuy(IMPORTER, id, other)).toMatchObject({ ok: false, reason: "not-found" });
    expect(buildBuy(IMPORTER, "no-such-listing", WALLET)).toMatchObject({ ok: false, reason: "not-found" });
  });

  it("is only for importers", () => {
    link();
    expect(buildBuy(EXPORTER, swap().id, WALLET)).toMatchObject({ ok: false, reason: "forbidden" });
  });

  it("builds none for a sale that the banks settle", () => {
    link();
    const bankSale = offers().find((offer) => offer.settlement === "bank_confirmed");
    expect(bankSale).toBeDefined();
    expect(bankSale).not.toHaveProperty("price");
    expect(buildBuy(IMPORTER, bankSale!.id, WALLET)).toMatchObject({ ok: false, reason: "state" });
  });

  it("builds none once the offer has expired", () => {
    link();
    const offer = swap();
    vi.useFakeTimers({ now: Date.parse(offer.expiresAt) + 1000 });
    expect(buildBuy(IMPORTER, offer.id, WALLET)).toMatchObject({ ok: false, reason: "state" });
  });

  it("builds none in the offer's last minute: the wallet could not sign in time", () => {
    link();
    const offer = swap();
    vi.useFakeTimers({ now: Date.parse(offer.expiresAt) - 30_000 });
    expect(buildBuy(IMPORTER, offer.id, WALLET)).toMatchObject({ ok: false, reason: "state" });
  });
});

describe("the wallet's witness", () => {
  it("takes the witness, and the payment then moves the title to the wallet's key", () => {
    vi.useFakeTimers({ now: Date.now() });
    link();
    const offer = swap();
    const { transactionId } = build(offer.id);
    expect(addWitness(IMPORTER, transactionId, { witnessSet: WITNESS_SET })).toEqual({
      ok: true,
      answer: { status: "signed" },
    });
    expect(findTransaction(transactionId)).toMatchObject({ status: "signed" });
    // While it is on its way, a second payment is not prepared and the seller cannot cancel.
    expect(buildBuy(IMPORTER, offer.id, WALLET)).toMatchObject({ ok: false, reason: "busy" });
    expect(cancelListing(EXPORTER, offer.id)).toMatchObject({ ok: false, reason: "busy" });

    vi.advanceTimersByTime(60_000);
    expect(findTransaction(transactionId)).toMatchObject({ status: "confirmed" });
    expect(findOffer(IMPORTER, offer.id)).toMatchObject({ status: "sold", buyTransactionId: transactionId });
    const title = store().titles.find((candidate) => candidate.id === offer.titleId);
    expect(title?.holder.id).toBe(IMPORTER.organisationId);
    expect(title?.pledged).toBe(false);
    // On the stand-in's chain the title is now active and held by the wallet's key.
    const datum = decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chainTitle(offer.titleId)!.datum))));
    expect(datum).toMatchObject({ holder: PAYMENT_KEY, status: { kind: "Active" } });
  });

  it("gives the same answer when the same witness is sent twice", () => {
    link();
    const { transactionId } = build(swap().id);
    const first = addWitness(IMPORTER, transactionId, { witnessSet: WITNESS_SET });
    expect(addWitness(IMPORTER, transactionId, { witnessSet: WITNESS_SET })).toEqual(first);
  });

  it.each([
    ["nothing", undefined],
    ["an empty witness set", "a0"],
    ["text that is not hexadecimal", "witness"],
    [
      "a key of the wrong length",
      bytesToHex(
        cbor.map([
          [
            cbor.uint(0),
            cbor.array([cbor.array([cbor.bytes("7c".repeat(31)), cbor.bytes("8d".repeat(64))])]),
          ],
        ]),
      ),
    ],
    [
      "a signature of the wrong length",
      bytesToHex(
        cbor.map([
          [
            cbor.uint(0),
            cbor.array([cbor.array([cbor.bytes("7c".repeat(32)), cbor.bytes("8d".repeat(63))])]),
          ],
        ]),
      ),
    ],
    [
      "a witness with a third part",
      bytesToHex(
        cbor.map([
          [
            cbor.uint(0),
            cbor.array([
              cbor.array([cbor.bytes("7c".repeat(32)), cbor.bytes("8d".repeat(64)), cbor.uint(1)]),
            ]),
          ],
        ]),
      ),
    ],
    ["no key witnesses", bytesToHex(cbor.map([[cbor.uint(0), cbor.array([])]]))],
    ["a whole transaction", `84a0${WITNESS_SET}f5f6`],
  ])("refuses %s", (_, witnessSet) => {
    link();
    const { transactionId } = build(swap().id);
    expect(addWitness(IMPORTER, transactionId, { witnessSet })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(findTransaction(transactionId)).toMatchObject({ status: "built" });
  });

  it("answers for another organisation's transaction, or one no wallet signs, as if there were none", () => {
    link();
    const { transactionId } = build(swap().id);
    const body = { witnessSet: WITNESS_SET };
    expect(addWitness(OTHER_IMPORTER, transactionId, body)).toMatchObject({ ok: false, reason: "not-found" });
    expect(addWitness(IMPORTER, "tx-none", body)).toMatchObject({ ok: false, reason: "not-found" });
    const platformTx = [...store().transactions.values()].find((tx) => !tx.wallet);
    expect(addWitness(IMPORTER, platformTx!.id, body)).toMatchObject({ ok: false, reason: "not-found" });
  });

  it("refuses a witness that arrives after the transaction's validity, and leaves the offer open", () => {
    vi.useFakeTimers({ now: Date.now() });
    link();
    const offer = swap();
    const { transactionId, validTo } = build(offer.id);
    vi.setSystemTime(Date.parse(validTo));
    expect(addWitness(IMPORTER, transactionId, { witnessSet: WITNESS_SET })).toMatchObject({
      ok: false,
      reason: "expired",
    });
    expect(findTransaction(transactionId)).toMatchObject({ status: "expired" });
    // The expired one is forgotten by the offer, and a fresh one can be asked for.
    expect(findOffer(IMPORTER, offer.id)).not.toHaveProperty("buyTransactionId");
    expect(build(offer.id).transactionId).not.toBe(transactionId);
  });
});
