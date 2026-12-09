// @vitest-environment node
import type { Asset, IFetcher, UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { bech32Encode } from "@/lib/cardano/address";
import { bytesToHex, hexToBytes } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { preprodSlotAt } from "@/lib/cardano/slots";
import { BODY, decodeTransaction } from "@/lib/cardano/tx";
import { encodeTitleDatum } from "@/lib/cardano/write";
import { decodeTitleDatum } from "@/lib/chain/title-datum";
import { checkBuyTx } from "@/lib/wallet/check-buy-tx";

import {
  boughtDatum,
  DEPOSIT,
  expectation,
  LENDER,
  LENDER_ADDRESS_HEX,
  LENDER_AMOUNT,
  PRICE,
  SELLER,
  SELLER_ADDRESS_HEX,
  TITLE_ADDRESS,
  TITLE_ADDRESS_HEX,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_UTXO,
  VALID_UNTIL,
} from "./buy-fixtures";
import { PAYMENT_KEY, TEST_ADDRESS, TEST_ADDRESS_HEX } from "./fake-cip30";

/*
 * The transaction reader against bytes it did not write itself.
 *
 * Every other test hands the reader a transaction from this app's own writer, so a mistake the two
 * share would pass unseen. Here the transaction is built by Mesh 1.9.2, the library the platform
 * builds with, and the reader must find in it what Mesh was told to put there.
 *
 * It is not a real Buy: no script runs, so there is no redeemer. It has the parts the check reads.
 */

const TUSD = `${DEPOSIT.policyId}${DEPOSIT.assetName}`;
const TITLE_TOKEN = `${TITLE_POLICY}${TITLE_ID}`;
const WALLET_TX = "c5".repeat(32);
const bech32 = (hex: string) => bech32Encode("addr_test", hexToBytes(hex));

async function meshBuy(sellerAmount = PRICE - LENDER_AMOUNT): Promise<string> {
  const { MeshTxBuilder } = await import("@meshsdk/core");
  const ada = (quantity: string) => ({ unit: "lovelace", quantity });
  // Mesh reads the outputs a transaction spends from a provider. This one answers from memory.
  const utxo = (txHash: string, outputIndex: number, address: string, amount: Asset[]): UTxO => ({
    input: { txHash, outputIndex },
    output: { address, amount },
  });
  const held = [
    // Told to Mesh as held by a key, so that it asks for no script to spend it.
    utxo(TITLE_UTXO.txHash, TITLE_UTXO.index, TEST_ADDRESS, [
      ada("2500000"),
      { unit: TITLE_TOKEN, quantity: "1" },
    ]),
    utxo(WALLET_TX, 0, TEST_ADDRESS, [ada("200000000"), { unit: TUSD, quantity: "60000" }]),
    utxo(WALLET_TX, 1, TEST_ADDRESS, [ada("5000000")]),
  ];
  const fetcher = {
    fetchUTxOs: (hash: string, index?: number) =>
      Promise.resolve(
        held.filter(
          ({ input }) => input.txHash === hash && (index === undefined || input.outputIndex === index),
        ),
      ),
  } as unknown as IFetcher;
  return new MeshTxBuilder({ fetcher })
    .txIn(TITLE_UTXO.txHash, TITLE_UTXO.index)
    .txIn(WALLET_TX, 0)
    .txOut(TITLE_ADDRESS, [ada("2500000"), { unit: TITLE_TOKEN, quantity: "1" }])
    .txOutInlineDatumValue(bytesToHex(encodeTitleDatum(boughtDatum())), "CBOR")
    .txOut(bech32(LENDER_ADDRESS_HEX), [ada("1400000"), { unit: TUSD, quantity: String(LENDER_AMOUNT) }])
    .txOut(bech32(SELLER_ADDRESS_HEX), [ada("1400000"), { unit: TUSD, quantity: String(sellerAmount) }])
    .txInCollateral(WALLET_TX, 1)
    .setTotalCollateral("620000")
    .requiredSignerHash(PAYMENT_KEY)
    .invalidHereafter(preprodSlotAt(VALID_UNTIL))
    .changeAddress(TEST_ADDRESS)
    .complete();
}

describe("a transaction built by Mesh 1.9.2", () => {
  it("is read to what Mesh was told to build", async () => {
    const body = decodeTransaction(await meshBuy());

    expect(body.inputs).toEqual(expect.arrayContaining([TITLE_UTXO, { txHash: WALLET_TX, index: 0 }]));
    expect(body.inputs).toHaveLength(2);
    expect(body.validUntil).toBe(BigInt(preprodSlotAt(VALID_UNTIL)));
    expect(body.collateral).toEqual([{ txHash: WALLET_TX, index: 1 }]);
    expect(body.totalCollateral).toBe(620_000n);
    expect(body.collateralReturn).toMatchObject({ address: TEST_ADDRESS_HEX, lovelace: 4_380_000n });
    expect(body.parts).not.toContain(BODY.mint);
    expect(body.fee).toBeGreaterThan(100_000n);
    expect(body.fee).toBeLessThan(1_000_000n);

    const [title, lender, seller, change, ...rest] = body.outputs;
    expect(rest).toEqual([]);
    expect(title).toMatchObject({
      address: TITLE_ADDRESS_HEX,
      lovelace: 2_500_000n,
      assets: [{ policyId: TITLE_POLICY, assetName: TITLE_ID, quantity: 1n }],
      scriptRef: false,
    });
    expect(title?.datum.kind).toBe("inline");
    if (title?.datum.kind === "inline")
      expect(decodeTitleDatum(plutusJson(title.datum.data))).toEqual(boughtDatum());
    expect(lender).toEqual({
      address: LENDER_ADDRESS_HEX,
      lovelace: 1_400_000n,
      assets: [{ ...DEPOSIT, quantity: BigInt(LENDER_AMOUNT) }],
      datum: { kind: "none" },
      scriptRef: false,
    });
    expect(seller).toMatchObject({
      address: SELLER_ADDRESS_HEX,
      assets: [{ ...DEPOSIT, quantity: BigInt(PRICE - LENDER_AMOUNT) }],
    });
    // The change: what the wallet put in, less the payments, the ADA sent with them, and the fee.
    expect(change).toMatchObject({
      address: TEST_ADDRESS_HEX,
      lovelace: 200_000_000n - 2_800_000n - body.fee,
      assets: [{ ...DEPOSIT, quantity: 60_000n - BigInt(PRICE) }],
    });
  });

  it("passes the importer's check when it pays what the listing asks", async () => {
    const { summary } = checkBuyTx(await meshBuy(), expectation());
    expect(summary).toMatchObject({
      price: BigInt(PRICE),
      lenderAmount: BigInt(LENDER_AMOUNT),
      sellerAmount: BigInt(PRICE - LENDER_AMOUNT),
      lender: LENDER,
      seller: SELLER,
      totalCollateral: 620_000n,
      adaWithPayments: 2_800_000n,
      adaWithTitle: 2_500_000n,
      validUntil: VALID_UNTIL,
    });
  });

  it("is refused by the check when it pays the seller one unit less", async () => {
    const short = await meshBuy(PRICE - LENDER_AMOUNT - 1);
    expect(() => checkBuyTx(short, expectation())).toThrow("seller-payment");
  });
});
