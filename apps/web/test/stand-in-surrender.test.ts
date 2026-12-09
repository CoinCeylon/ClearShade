// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { GET, POST } from "@/app/mock-api/[...path]/route";
import { resetStore } from "@/app/mock-api/store";
import { BuyTransactionSchema, OfferSchema } from "@/lib/api/offers";
import { HeldTitleSchema, SurrenderTransactionSchema } from "@/lib/api/surrender";
import { TitlePageSchema } from "@/lib/api/titles";
import { TransactionSchema } from "@/lib/api/transactions";
import { bytesToHex, decodeCbor, hexToBytes } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { decodeTransaction } from "@/lib/cardano/tx";
import { cbor } from "@/lib/cardano/write";
import { decodeTitleDatum } from "@/lib/chain/title-datum";
import { checkSurrenderTx } from "@/lib/wallet/check-surrender-tx";

import { OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS, TX_A } from "./fake-cip30";

/*
 * The importer's titles and their surrender, through the stand-in API as the browser goes: over
 * its routes, with the session cookie, the CSRF header and the idempotency key, and with each
 * answer read by the schema the pages read it with (issue #47). Above all: the Surrender the
 * stand-in builds is one the importer's own check lets through.
 */

const ORIGIN = "http://localhost:3000";
const session = (userId: string) => ({
  cookie: `cs_standin_session=${userId}`,
  "x-csrf-token": `standin-csrf-${userId}`,
});
const IMPORTER = session("demo-importer");
const EXPORTER = session("demo-exporter");
const CARRIER = session("demo-carrier");

// The stand-in answers a read at once; a promise all the same, as the browser gets one.
const get = (path: string, headers: Record<string, string> = IMPORTER) =>
  Promise.resolve(GET(new NextRequest(`${ORIGIN}/mock-api${path}`, { headers })));

let keys = 0;
/** A request with an idempotency key of its own, unless one is given; `null` sends none. */
function post(
  path: string,
  body: unknown = {},
  headers: Record<string, string> = IMPORTER,
  key: string | null = `key-${++keys}`,
) {
  return POST(
    new NextRequest(`${ORIGIN}/mock-api${path}`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(key === null ? {} : { "idempotency-key": key }),
      },
      body: JSON.stringify(body),
    }),
  );
}

const Held = z.object({ items: z.array(HeldTitleSchema) });
const Offers = z.object({ items: z.array(OfferSchema) });
const Asked = z.object({ requestId: z.string(), requestedAt: z.iso.datetime() });
const Approved = z.object({ transactionId: z.string() });
const ChainRecord = z.object({
  title: z.object({ policyId: z.string(), address: z.string() }),
  utxo: z.object({ txHash: z.string(), index: z.number() }),
  datum: z.string(),
});
const Problem = z.object({ type: z.string(), detail: z.string().optional() });
const problemOf = async (response: Response) => Problem.parse(await response.json());

/** A witness set with one key and one signature of the right lengths. The bytes are made up. */
const WITNESS_SET = bytesToHex(
  cbor.map([
    [cbor.uint(0), cbor.array([cbor.array([cbor.bytes("7c".repeat(32)), cbor.bytes("8d".repeat(64))])])],
  ]),
);
const witness = (transactionId: string) =>
  post(`/v1/transactions/${transactionId}/witnesses`, { witnessSet: WITNESS_SET });

const later = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);

async function linkWallet(): Promise<void> {
  const asked = await post("/v1/me/wallet/challenge", { address: TEST_ADDRESS });
  const { nonce } = z.object({ nonce: z.string() }).parse(await asked.json());
  const linked = await post("/v1/me/wallet", {
    address: TEST_ADDRESS,
    nonce,
    signature: "5a".repeat(70),
    key: "6b".repeat(42),
  });
  expect(linked.status).toBe(200);
}

const held = async (keyHash = PAYMENT_KEY, headers: Record<string, string> = IMPORTER) =>
  Held.parse(await (await get(`/v1/titles?holder=${keyHash}`, headers)).json()).items;
/** One of the titles the test wallet's key holds, as the importer's pages are given it. */
async function heldTitle(titleId: string) {
  const title = (await held()).find((candidate) => candidate.id === titleId);
  if (!title) throw new Error("the wallet's key does not hold this title");
  return title;
}

/** Links the wallet, pays for the demonstration's swap with it, and waits: the wallet's key then holds a title. */
async function buyTitle(): Promise<string> {
  await linkWallet();
  const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`);
  const offer = Offers.parse(await listed.json()).items.find(
    (candidate) => candidate.settlement === "atomic_swap",
  );
  if (!offer) throw new Error("the stand-in has no atomic swap offered to the importer");
  const built = await post(`/v1/listings/${offer.id}/buy-transaction`, {
    changeAddress: TEST_ADDRESS,
    usedAddresses: [TEST_ADDRESS],
  });
  const buy = BuyTransactionSchema.parse(await built.json());
  expect((await witness(buy.transactionId)).status).toBe(202);
  later(60_000);
  return offer.titleId;
}

type Headers = Record<string, string>;
const ask = (titleId: string, headers: Headers = IMPORTER) =>
  post(`/v1/titles/${titleId}/surrender`, {}, headers);
const approve = (titleId: string, requestId: string) =>
  post(`/v1/titles/${titleId}/surrender`, { approve: true, requestId }, CARRIER);
const build = (titleId: string, headers: Headers = IMPORTER) =>
  post(`/v1/titles/${titleId}/surrender-transaction`, {}, headers);

/** Asks and has the carrier approve: the title then waits for the wallet. */
async function approved(titleId: string): Promise<string> {
  const { requestId } = Asked.parse(await (await ask(titleId)).json());
  const answer = await approve(titleId, requestId);
  expect(answer.status).toBe(202);
  return Approved.parse(await answer.json()).transactionId;
}

/** The importer's check of a Surrender against the stand-in's chain record, as the page makes it. */
async function check(titleId: string, unsignedTx: string) {
  const chain = ChainRecord.parse(await (await get(`/v1/demo/chain/titles/${titleId}`)).json());
  return checkSurrenderTx(unsignedTx, {
    title: chain.title,
    titleId,
    utxo: chain.utxo,
    datum: decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chain.datum)))),
    holderKeyHash: PAYMENT_KEY,
    walletUtxos: [{ txHash: TX_A, index: 0 }],
    now: Date.now(),
  });
}

const statusOf = async (transactionId: string) =>
  TransactionSchema.parse(await (await get(`/v1/transactions/${transactionId}`)).json());

beforeEach(() => {
  // Only the clock's reading is fixed, so a test can move it. Promises run as usual.
  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
  resetStore();
});
afterEach(() => vi.useRealTimers());

describe("the titles a wallet's key holds", () => {
  it("has the organisation's titles once its wallet is linked, and a bought one once the payment is confirmed", async () => {
    // The stand-in keeps one key per organisation: before a wallet is linked, that is a made-up one.
    expect(await held()).toEqual([]);
    await linkWallet();
    const before = await held();
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((title) => title.holder.keyHash === PAYMENT_KEY)).toBe(true);
    expect(before.every((title) => title.status !== "issuing")).toBe(true);

    resetStore();
    const titleId = await buyTitle();
    expect(before.map((title) => title.id)).not.toContain(titleId);
    const title = await heldTitle(titleId);
    expect(title).toMatchObject({ status: "active", pledged: false, listed: false });
    expect(title.holder.keyHash).toBe(PAYMENT_KEY);
    // Held since the payment, not since the carrier issued it.
    expect(Date.parse(title.acquiredAt!)).toBeGreaterThan(Date.parse(title.issuedAt));
    expect(title.surrenderTransactionId).toBeUndefined();
  });

  it("names the surrender of a title that custody surrendered, so that it can be followed", async () => {
    await linkWallet();
    const retired = (await held()).filter((title) => title.status === "retired");
    expect(retired.length).toBeGreaterThan(0);
    for (const title of retired) {
      expect(title.surrenderTransactionId).toBeDefined();
      expect((await statusOf(title.surrenderTransactionId!)).status).toBe("confirmed");
    }
  });

  it("lists by key: another key holds nothing, and another organisation sees nothing under this key", async () => {
    await buyTitle();
    expect(await held(OTHER_PAYMENT_KEY)).toEqual([]);
    expect(await held(PAYMENT_KEY, EXPORTER)).toEqual([]);
  });

  it("refuses a holder that is not a key hash, and answers nobody who is not signed in", async () => {
    const malformed = await get("/v1/titles?holder=me");
    expect(malformed.status).toBe(400);
    expect((await problemOf(malformed)).type).toMatch(/validation-error$/);
    expect((await get(`/v1/titles?holder=${PAYMENT_KEY}`, {})).status).toBe(401);
  });

  it("still gives the carrier its own list when no holder is named", async () => {
    const page = TitlePageSchema.parse(await (await get("/v1/titles", CARRIER)).json());
    expect(page.items.length).toBeGreaterThan(0);
  });
});

describe("a surrender signed by the holder's own wallet", () => {
  it("goes from the request through the carrier's approval and the wallet's signature to a retired title", async () => {
    const titleId = await buyTitle();

    // 1. The importer asks. Nothing is built, and Cardano's record of the title does not change.
    const asked = await ask(titleId);
    expect(asked.status).toBe(202);
    const { requestId } = Asked.parse(await asked.json());
    let title = await heldTitle(titleId);
    expect(title).toMatchObject({ status: "surrender_requested", surrenderRequest: { id: requestId } });
    expect(title.surrenderRequest?.approvedAt).toBeUndefined();
    expect(title.surrenderTransactionId).toBeUndefined();

    // The carrier finds the request in its queue.
    const queue = TitlePageSchema.parse(
      await (await get("/v1/titles?status=surrender_requested", CARRIER)).json(),
    );
    expect(queue.items.map((item) => item.id)).toContain(titleId);

    // 2. The carrier approves. The title is not burned at once: the holder's wallet has to sign.
    later(5000);
    const answer = await approve(titleId, requestId);
    expect(answer.status).toBe(202);
    const { transactionId } = Approved.parse(await answer.json());
    title = await heldTitle(titleId);
    expect(title).toMatchObject({ status: "surrender_requested", surrenderTransactionId: transactionId });
    expect(title.surrenderRequest?.approvedAt).toBeDefined();
    const waiting = await statusOf(transactionId);
    expect(waiting).toMatchObject({ purpose: "surrender", status: "built" });
    // Every signer but the wallet and the sponsor, which signs last, has signed.
    expect(waiting.requiredSigners).toEqual([
      { role: "holder", signed: false },
      { role: "carrier", signed: true },
      { role: "fee sponsor", signed: false },
    ]);

    // 3. The importer's wallet gets that same transaction, and the importer's own check lets it through.
    const built = await build(titleId);
    expect(built.status).toBe(201);
    const surrender = SurrenderTransactionSchema.parse(await built.json());
    expect(surrender.transactionId).toBe(transactionId);
    const { summary } = await check(titleId, surrender.unsignedTx);
    expect(summary.validUntil).toBe(Date.parse(surrender.validTo));
    expect(summary.fee).toBeGreaterThan(0n);

    expect((await witness(transactionId)).status).toBe(202);
    expect((await statusOf(transactionId)).status).toBe("signed");
    // While it is on its way, no second one is built.
    const second = await build(titleId);
    expect(second.status).toBe(409);
    expect((await problemOf(second)).detail).toMatch(/already on its way/);

    later(60_000);
    expect((await statusOf(transactionId)).status).toBe("confirmed");
    title = await heldTitle(titleId);
    expect(title).toMatchObject({ status: "retired", surrenderTransactionId: transactionId });
    // The token is burned: the stand-in's chain has no output that holds it.
    expect((await get(`/v1/demo/chain/titles/${titleId}`)).status).toBe(404);
    const after = await build(titleId);
    expect(after.status).toBe(409);
    expect((await problemOf(after)).detail).toMatch(/has been surrendered/);
  });

  it("builds a Surrender that burns exactly this title, and that the sponsor pays for", async () => {
    const titleId = await buyTitle();
    await approved(titleId);
    const { unsignedTx } = SurrenderTransactionSchema.parse(await (await build(titleId)).json());
    const body = decodeTransaction(unsignedTx);
    const chain = ChainRecord.parse(await (await get(`/v1/demo/chain/titles/${titleId}`)).json());
    expect(body.mint).toEqual([{ policyId: chain.title.policyId, assetName: titleId, quantity: -1n }]);
    expect(body.inputs).toContainEqual(chain.utxo);
    // No output goes to the wallet, and none holds a token: the wallet neither pays nor is paid.
    expect(body.outputs.every((output) => output.assets.length === 0)).toBe(true);
    expect(body.outputs.some((output) => output.address.includes(PAYMENT_KEY))).toBe(false);
    expect(body.collateralReturn?.address.includes(PAYMENT_KEY)).toBe(false);
  });

  it("is refused by the check when the wallet says it holds one of the transaction's inputs", async () => {
    const titleId = await buyTitle();
    await approved(titleId);
    const { unsignedTx } = SurrenderTransactionSchema.parse(await (await build(titleId)).json());
    const chain = ChainRecord.parse(await (await get(`/v1/demo/chain/titles/${titleId}`)).json());
    const [, sponsors] = decodeTransaction(unsignedTx).inputs;
    expect(() =>
      checkSurrenderTx(unsignedTx, {
        title: chain.title,
        titleId,
        utxo: chain.utxo,
        datum: decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chain.datum)))),
        holderKeyHash: PAYMENT_KEY,
        walletUtxos: [sponsors!],
        now: Date.now(),
      }),
    ).toThrow("spends-wallet");
  });

  it("gives the open request when asked twice, and the same transaction while the wallet may still sign it", async () => {
    const titleId = await buyTitle();
    const first = Asked.parse(await (await ask(titleId)).json());
    later(3000);
    expect(Asked.parse(await (await ask(titleId)).json())).toEqual(first);

    const transactionId = Approved.parse(
      await (await approve(titleId, first.requestId)).json(),
    ).transactionId;
    // The carrier's second approval finds the first one.
    expect(Approved.parse(await (await approve(titleId, first.requestId)).json()).transactionId).toBe(
      transactionId,
    );
    const one = SurrenderTransactionSchema.parse(await (await build(titleId)).json());
    later(60_000);
    const two = SurrenderTransactionSchema.parse(await (await build(titleId)).json());
    expect(two).toEqual(one);
  });

  it("builds a fresh transaction once the first has run out: a validity is never extended", async () => {
    const titleId = await buyTitle();
    const transactionId = await approved(titleId);
    const first = SurrenderTransactionSchema.parse(await (await build(titleId)).json());

    later(11 * 60_000);
    expect((await statusOf(transactionId)).status).toBe("expired");
    // Too late for the first one, and the title is still the wallet's.
    const late = await witness(transactionId);
    expect(late.status).toBe(409);
    let title = await heldTitle(titleId);
    expect(title).toMatchObject({ status: "surrender_requested" });
    expect(title.surrenderTransactionId).toBeUndefined();

    const fresh = SurrenderTransactionSchema.parse(await (await build(titleId)).json());
    expect(fresh.transactionId).not.toBe(first.transactionId);
    expect(Date.parse(fresh.validTo)).toBeGreaterThan(Date.parse(first.validTo));
    expect(fresh.unsignedTx).not.toBe(first.unsignedTx);
    await check(titleId, fresh.unsignedTx);
    title = await heldTitle(titleId);
    expect(title.surrenderTransactionId).toBe(fresh.transactionId);
    // The carrier's approval stands: it is not asked again.
    expect(title.surrenderRequest?.approvedAt).toBeDefined();
  });

  it("leaves a title held in custody to the carrier's approval alone, as before", async () => {
    const queue = TitlePageSchema.parse(
      await (await get("/v1/titles?status=surrender_requested", CARRIER)).json(),
    );
    const seeded = queue.items.find((item) => !item.pledged && !item.listed && item.surrenderRequest);
    if (!seeded?.surrenderRequest) throw new Error("the stand-in has no open surrender request");
    const answer = await approve(seeded.id, seeded.surrenderRequest.id);
    expect(answer.status).toBe(202);
    const { transactionId } = Approved.parse(await answer.json());
    // No wallet is linked, so there is none to wait for: the transaction goes through unasked.
    const surrender = await build(seeded.id);
    expect(surrender.status).toBe(404);
    later(60_000);
    expect((await statusOf(transactionId)).status).toBe("confirmed");
  });
});

describe("a sale settled through the bank, as its buyer follows it", () => {
  const bankOffer = async () => {
    const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`);
    const offer = Offers.parse(await listed.json()).items.find(
      (candidate) => candidate.settlement === "bank_confirmed",
    );
    if (!offer) throw new Error("the stand-in has no bank-confirmed sale offered to the importer");
    return offer;
  };
  const one = async (id: string) => OfferSchema.parse(await (await get(`/v1/listings/${id}`)).json());

  it("says nothing of a bank's confirmation for a sale that is paid on Cardano", async () => {
    await linkWallet();
    const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`);
    const swaps = Offers.parse(await listed.json()).items.filter(
      (candidate) => candidate.settlement === "atomic_swap",
    );
    expect(swaps.length).toBeGreaterThan(0);
    for (const swap of swaps) expect(swap.paymentConfirmedAt).toBeUndefined();
  });

  it("says the bank confirmed, then the seller, then names the release, and ends with the title in the wallet", async () => {
    await linkWallet();
    const offer = await bankOffer();
    // The stand-in's bank has confirmed by itself: the listing has been on Cardano for a while.
    expect(offer).toMatchObject({ status: "open" });
    expect(offer.paymentConfirmedAt).toBeDefined();
    expect(offer.fundsConfirmedAt).toBeUndefined();
    expect(offer.releaseTransactionId).toBeUndefined();
    // No price and no lender: a bank-confirmed sale has neither on Cardano.
    expect(offer.price).toBeUndefined();
    expect(offer.lenderAmount).toBeUndefined();

    const confirmed = await post(`/v1/listings/${offer.id}/confirm-funds`, { confirmed: true }, EXPORTER);
    expect(confirmed.status).toBeLessThan(300);
    const received = await one(offer.id);
    expect(received.fundsConfirmedAt).toBeDefined();
    expect(Date.parse(received.paymentConfirmedAt!)).toBeLessThanOrEqual(
      Date.parse(received.fundsConfirmedAt!),
    );
    expect(received.releaseTransactionId).toBeUndefined();

    later(7000);
    const releasing = await one(offer.id);
    expect(releasing.status).toBe("open");
    expect(releasing.releaseTransactionId).toBeDefined();
    // The buyer may follow the release, and is not one of its signers.
    const release = await statusOf(releasing.releaseTransactionId!);
    expect(release.purpose).toBe("confirm_release");
    expect(release.requiredSigners.map((signer) => signer.role)).not.toContain("buyer");

    later(60_000);
    expect(await one(offer.id)).toMatchObject({ status: "sold" });
    expect(await heldTitle(offer.titleId)).toMatchObject({ status: "active", pledged: false, listed: false });
  });
});

describe("what the surrender routes refuse", () => {
  it("answers nobody who is not signed in, and nothing without an idempotency key", async () => {
    const titleId = await buyTitle();
    expect((await ask(titleId, {})).status).toBe(401);
    expect((await build(titleId, {})).status).toBe(401);
    const unkeyed = await post(`/v1/titles/${titleId}/surrender`, {}, IMPORTER, null);
    expect(unkeyed.status).toBe(400);
    expect((await problemOf(unkeyed)).type).toMatch(/idempotency-key-required$/);
    const unkeyedBuild = await post(`/v1/titles/${titleId}/surrender-transaction`, {}, IMPORTER, null);
    expect(unkeyedBuild.status).toBe(400);
    // Nothing was asked.
    expect(await heldTitle(titleId)).toMatchObject({ status: "active" });
  });

  it("answers for another organisation's title as if there were none", async () => {
    const titleId = await buyTitle();
    expect((await ask(titleId, EXPORTER)).status).toBe(404);
    await approved(titleId);
    expect((await build(titleId, EXPORTER)).status).toBe(404);
    expect((await ask("ab".repeat(32))).status).toBe(404);
    expect((await build("ab".repeat(32))).status).toBe(404);
  });

  it("takes no request for a title that is pledged or listed", async () => {
    const own = TitlePageSchema.parse(await (await get("/v1/titles", EXPORTER)).json());
    const bound = own.items.find((item) => item.pledged || item.listed);
    if (!bound) throw new Error("the stand-in's exporter has no pledged or listed title");
    const refused = await ask(bound.id, EXPORTER);
    expect(refused.status).toBe(409);
    expect((await problemOf(refused)).detail).toMatch(/neither pledged nor listed/);
  });

  it("builds nothing before the carrier has approved", async () => {
    const titleId = await buyTitle();
    const early = await build(titleId);
    expect(early.status).toBe(409);
    await ask(titleId);
    const waiting = await build(titleId);
    expect(waiting.status).toBe(409);
    expect((await problemOf(waiting)).detail).toMatch(/has not approved/);
    expect((await heldTitle(titleId)).surrenderTransactionId).toBeUndefined();
  });

  it("approves nothing under a request ID that is not the open one", async () => {
    const titleId = await buyTitle();
    await ask(titleId);
    const wrong = await approve(titleId, "sr-0000000000");
    expect(wrong.status).toBe(409);
    expect((await heldTitle(titleId)).surrenderRequest?.approvedAt).toBeUndefined();
  });

  it("takes a witness for the surrender from its holder only", async () => {
    const titleId = await buyTitle();
    const transactionId = await approved(titleId);
    const stranger = await post(
      `/v1/transactions/${transactionId}/witnesses`,
      { witnessSet: WITNESS_SET },
      EXPORTER,
    );
    expect(stranger.status).toBe(404);
    expect((await statusOf(transactionId)).status).toBe("built");
  });
});
