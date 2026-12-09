// @vitest-environment node
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { GET, POST } from "@/app/mock-api/[...path]/route";
import { resetStore } from "@/app/mock-api/store";
import { BuyTransactionSchema, OfferSchema } from "@/lib/api/offers";
import { TransactionSchema } from "@/lib/api/transactions";
import { bytesToHex, decodeCbor, hexToBytes } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { cbor } from "@/lib/cardano/write";
import { decodeTitleDatum } from "@/lib/chain/title-datum";
import { checkBuyTx } from "@/lib/wallet/check-buy-tx";

import { OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS } from "./fake-cip30";

/*
 * The importer's path through the stand-in API as the browser takes it: over its routes, with the
 * session cookie, the CSRF header and the idempotency key, and with each answer read by the same
 * schema the pages read it with. The parts behind the routes have their own tests; this one holds
 * the wiring between them.
 */

const ORIGIN = "http://localhost:3000";
const session = (userId: string) => ({
  cookie: `cs_standin_session=${userId}`,
  "x-csrf-token": `standin-csrf-${userId}`,
});
const IMPORTER = session("demo-importer");
const EXPORTER = session("demo-exporter");

// The stand-in answers a read at once; a promise all the same, as the browser gets one.
const get = (path: string, headers: Record<string, string> = IMPORTER) =>
  Promise.resolve(GET(new NextRequest(`${ORIGIN}/mock-api${path}`, { headers })));

function post(path: string, body: unknown, headers: Record<string, string> = IMPORTER, key?: string) {
  return POST(
    new NextRequest(`${ORIGIN}/mock-api${path}`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(key === undefined ? {} : { "idempotency-key": key }),
      },
      body: JSON.stringify(body),
    }),
  );
}

const Offers = z.object({ items: z.array(OfferSchema) });
const Challenge = z.object({ nonce: z.string() });
const ChainRecord = z.object({
  title: z.object({ policyId: z.string(), address: z.string() }),
  deposit: z.object({ policyId: z.string(), assetName: z.string() }),
  utxo: z.object({ txHash: z.string(), index: z.number() }),
  datum: z.string(),
});
const Problem = z.object({ type: z.string() });
const problemOf = async (response: Response) => Problem.parse(await response.json()).type;

const WALLET = { changeAddress: TEST_ADDRESS, usedAddresses: [TEST_ADDRESS] };
/** A witness set with one key and one signature of the right lengths. The bytes are made up. */
const WITNESS_SET = bytesToHex(
  cbor.map([
    [cbor.uint(0), cbor.array([cbor.array([cbor.bytes("7c".repeat(32)), cbor.bytes("8d".repeat(64))])])],
  ]),
);

/** Links the test wallet to the importer's organisation. The stand-in does not verify the signature. */
async function linkWallet(): Promise<void> {
  const asked = await post("/v1/me/wallet/challenge", { address: TEST_ADDRESS });
  expect(asked.status).toBe(201);
  const { nonce } = Challenge.parse(await asked.json());
  const linked = await post("/v1/me/wallet", {
    address: TEST_ADDRESS,
    nonce,
    signature: "5a".repeat(70),
    key: "6b".repeat(42),
  });
  expect(linked.status).toBe(200);
}

async function swapOffer() {
  const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`);
  expect(listed.status).toBe(200);
  const offer = Offers.parse(await listed.json()).items.find(
    (candidate) => candidate.settlement === "atomic_swap",
  );
  if (!offer) throw new Error("the stand-in has no atomic swap offered to the importer");
  return offer;
}

beforeEach(() => resetStore());

describe("the importer's path over the stand-in's routes", () => {
  it("lists the offer, builds a Buy the check lets through, takes the witness, and follows the payment", async () => {
    await linkWallet();
    const offer = await swapOffer();
    expect(offer).toMatchObject({ status: "open", price: "50000", lenderAmount: "35000" });
    expect(offer.buyer.keyHash).toBe(PAYMENT_KEY);

    // One offer, read by its buyer.
    const one = await get(`/v1/listings/${offer.id}`);
    expect(OfferSchema.parse(await one.json()).id).toBe(offer.id);

    const built = await post(`/v1/listings/${offer.id}/buy-transaction`, WALLET, IMPORTER, "key-build-1");
    expect(built.status).toBe(201);
    const buy = BuyTransactionSchema.parse(await built.json());

    // What the stand-in says Cardano holds, and the importer's own check of the transaction against it.
    const record = await get(`/v1/demo/chain/titles/${offer.titleId}`);
    expect(record.status).toBe(200);
    const chain = ChainRecord.parse(await record.json());
    const { summary } = checkBuyTx(buy.unsignedTx, {
      title: chain.title,
      deposit: chain.deposit,
      titleId: offer.titleId,
      utxo: chain.utxo,
      datum: decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(chain.datum)))),
      buyerKeyHash: PAYMENT_KEY,
      ownAddresses: [TEST_ADDRESS],
      now: Date.now(),
    });
    expect(summary).toMatchObject({ price: 50_000n, lenderAmount: 35_000n, sellerAmount: 15_000n });

    // Before the wallet signs, the transaction is only an offer to it.
    const waiting = await get(`/v1/transactions/${buy.transactionId}`);
    expect(TransactionSchema.parse(await waiting.json())).toMatchObject({ purpose: "buy", status: "built" });

    const witnessed = await post(
      `/v1/transactions/${buy.transactionId}/witnesses`,
      { witnessSet: WITNESS_SET },
      IMPORTER,
      "key-witness-1",
    );
    expect(witnessed.status).toBe(202);
    const signed = await get(`/v1/transactions/${buy.transactionId}`);
    expect(TransactionSchema.parse(await signed.json()).status).toBe("signed");
  });

  it("gives the same transaction when the same request is sent twice under one key", async () => {
    await linkWallet();
    const offer = await swapOffer();
    const path = `/v1/listings/${offer.id}/buy-transaction`;
    const first = BuyTransactionSchema.parse(await (await post(path, WALLET, IMPORTER, "key-1")).json());
    const again = BuyTransactionSchema.parse(await (await post(path, WALLET, IMPORTER, "key-1")).json());
    expect(again).toEqual(first);
  });

  it("has no offers for a key nobody offered to", async () => {
    await linkWallet();
    const listed = await get(`/v1/listings?buyer=${OTHER_PAYMENT_KEY}`);
    expect(Offers.parse(await listed.json()).items).toEqual([]);
  });
});

describe("what the routes refuse", () => {
  it("answers nobody who is not signed in", async () => {
    const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`, {});
    expect(listed.status).toBe(401);
    const built = await post("/v1/listings/listing-1/buy-transaction", WALLET, {}, "key-1");
    expect(built.status).toBe(401);
  });

  it("builds nothing without the CSRF header, or without an idempotency key", async () => {
    await linkWallet();
    const offer = await swapOffer();
    const path = `/v1/listings/${offer.id}/buy-transaction`;

    const forged = await post(path, WALLET, { cookie: IMPORTER.cookie }, "key-1");
    expect(forged.status).toBe(403);
    expect(await problemOf(forged)).toBe("urn:clearshade:problem:csrf-failed");

    const unkeyed = await post(path, WALLET);
    expect(unkeyed.status).toBe(400);
    expect(await problemOf(unkeyed)).toBe("urn:clearshade:problem:idempotency-key-required");

    const witness = await post("/v1/transactions/tx-1/witnesses", { witnessSet: WITNESS_SET });
    expect(witness.status).toBe(400);
    expect(await problemOf(witness)).toBe("urn:clearshade:problem:idempotency-key-required");
  });

  it("lists offers and builds a Buy for an importer only", async () => {
    await linkWallet();
    const offer = await swapOffer();

    const listed = await get(`/v1/listings?buyer=${PAYMENT_KEY}`, EXPORTER);
    expect(listed.status).toBe(403);
    const built = await post(`/v1/listings/${offer.id}/buy-transaction`, WALLET, EXPORTER, "key-1");
    expect(built.status).toBe(403);
  });

  it("refuses a buyer that is not a key hash", async () => {
    const listed = await get("/v1/listings?buyer=hanse-tea");
    expect(listed.status).toBe(400);
  });

  it("still gives a seller its own sales when no buyer is named", async () => {
    const listed = await get("/v1/listings", EXPORTER);
    expect(listed.status).toBe(200);
    const sales = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(await listed.json());
    expect(sales.items.length).toBeGreaterThan(0);
  });

  it("answers for another organisation's transaction as if there were none", async () => {
    await linkWallet();
    const offer = await swapOffer();
    const built = await post(`/v1/listings/${offer.id}/buy-transaction`, WALLET, IMPORTER, "key-1");
    const buy = BuyTransactionSchema.parse(await built.json());

    const stranger = await post(
      `/v1/transactions/${buy.transactionId}/witnesses`,
      { witnessSet: WITNESS_SET },
      EXPORTER,
      "key-2",
    );
    expect(stranger.status).toBe(404);
  });

  it("has no chain record for a title that does not exist", async () => {
    const record = await get(`/v1/demo/chain/titles/${"00".repeat(32)}`);
    expect(record.status).toBe(404);
  });
});
