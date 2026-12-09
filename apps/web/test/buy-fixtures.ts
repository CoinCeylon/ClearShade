import { bech32Encode } from "@/lib/cardano/address";
import { hexToBytes } from "@/lib/cardano/cbor";
import { preprodSlotAt } from "@/lib/cardano/slots";
import {
  encodeTitleDatum,
  encodeTransaction,
  type BodyToWrite,
  type OutputToWrite,
} from "@/lib/cardano/write";
import type { Pledge, TitleDatum } from "@/lib/chain/title-datum";
import type { BuyExpectation } from "@/lib/wallet/check-buy-tx";

import { OTHER_ADDRESS, OTHER_ADDRESS_HEX, PAYMENT_KEY, TEST_ADDRESS, TEST_ADDRESS_HEX } from "./fake-cip30";

/*
 * A Buy transaction as the platform is expected to build it, and the listing it answers, for the
 * tests of the importer's check and of the pay screen. Every hash and key here is made up.
 */

export const NOW = Date.parse("2026-12-10T08:00:00.000Z");
const MINUTE = 60_000;

export const TITLE_POLICY = "1a".repeat(28);
/** Type 7: a script alone, on a test network. */
export const TITLE_ADDRESS_HEX = `70${TITLE_POLICY}`;
export const TITLE_ADDRESS = bech32Encode("addr_test", hexToBytes(TITLE_ADDRESS_HEX));
export const DEPOSIT = { policyId: "2b".repeat(28), assetName: "745553442d44" };
export const TITLE_ID = "3c".repeat(32);
export const TITLE_UTXO = { txHash: "4d".repeat(32), index: 1 };

/** The lender's one-time key and the seller's key, each as a key-only address on a test network. */
export const LENDER = "5e".repeat(28);
export const SELLER = "6f".repeat(28);
export const LENDER_ADDRESS_HEX = `60${LENDER}`;
export const SELLER_ADDRESS_HEX = `60${SELLER}`;
export const CARRIER = "70".repeat(28);
export const BL_COMMITMENT = "81".repeat(32);
export const DOC_COMMITMENT = "92".repeat(32);

export const PRICE = 50_000;
export const LENDER_AMOUNT = 35_000;
export const EXPIRES_AT = NOW + 2 * 24 * 60 * MINUTE;
export const VALID_UNTIL = NOW + 10 * MINUTE;

export const PLEDGE: Pledge = {
  lender: LENDER,
  claimCommitment: "a3".repeat(32),
  reportHash: "b4".repeat(32),
  enforceableAfter: NOW + 7 * 24 * 60 * MINUTE,
};

/** The title as Cardano has it before the Buy: pledged, and listed to the test wallet's key. */
export function listedDatum(change: Partial<TitleDatum> = {}): TitleDatum {
  return {
    version: 1,
    carrier: CARRIER,
    blCommitment: BL_COMMITMENT,
    docCommitment: DOC_COMMITMENT,
    holder: SELLER,
    status: {
      kind: "Listed",
      pledge: PLEDGE,
      terms: {
        buyer: PAYMENT_KEY,
        expiresAt: EXPIRES_AT,
        settlement: { kind: "AtomicSwap", price: PRICE, lenderAmount: LENDER_AMOUNT },
      },
    },
    ...change,
  };
}

/** The same listing with other amounts; `pledge: null` for a title that is not pledged. */
export function listedFor(price: number, lenderAmount: number, pledge: Pledge | null = PLEDGE): TitleDatum {
  return listedDatum({
    status: {
      kind: "Listed",
      pledge,
      terms: {
        buyer: PAYMENT_KEY,
        expiresAt: EXPIRES_AT,
        settlement: { kind: "AtomicSwap", price, lenderAmount },
      },
    },
  });
}

/** The title after the Buy: active, and held by the test wallet's key. */
export function boughtDatum(change: Partial<TitleDatum> = {}): TitleDatum {
  return { ...listedDatum(), holder: PAYMENT_KEY, status: { kind: "Active" }, ...change };
}

export function expectation(change: Partial<BuyExpectation> = {}): BuyExpectation {
  return {
    title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
    deposit: DEPOSIT,
    titleId: TITLE_ID,
    utxo: TITLE_UTXO,
    datum: listedDatum(),
    buyerKeyHash: PAYMENT_KEY,
    ownAddresses: [TEST_ADDRESS, OTHER_ADDRESS],
    now: NOW,
    ...change,
  };
}

const tusd = (quantity: number | bigint) => [{ ...DEPOSIT, quantity: BigInt(quantity) }];

export const titleOutput = (datum: TitleDatum = boughtDatum()): OutputToWrite => ({
  address: TITLE_ADDRESS_HEX,
  lovelace: 2_500_000n,
  assets: [{ policyId: TITLE_POLICY, assetName: TITLE_ID, quantity: 1n }],
  inlineDatum: encodeTitleDatum(datum),
});
export const lenderOutput = (quantity: number | bigint = LENDER_AMOUNT): OutputToWrite => ({
  address: LENDER_ADDRESS_HEX,
  lovelace: 1_400_000n,
  assets: tusd(quantity),
});
export const sellerOutput = (quantity: number | bigint = PRICE - LENDER_AMOUNT): OutputToWrite => ({
  address: SELLER_ADDRESS_HEX,
  lovelace: 1_400_000n,
  assets: tusd(quantity),
});
export const changeOutput = (): OutputToWrite => ({
  address: TEST_ADDRESS_HEX,
  lovelace: 180_000_000n,
  assets: tusd(1_000),
});

/** Where each output of the usual Buy is, for tests that change one. */
export const AT = { title: 0, lender: 1, seller: 2, change: 3 } as const;

/** The Buy the platform is expected to build for `listedDatum()`. Each call gives a fresh one to change. */
export function buyBody(): BodyToWrite {
  return {
    inputs: [TITLE_UTXO, { txHash: "c5".repeat(32), index: 0 }],
    outputs: [titleOutput(), lenderOutput(), sellerOutput(), changeOutput()],
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(VALID_UNTIL)),
    scriptDataHash: "d6".repeat(32),
    collateral: [{ txHash: "c5".repeat(32), index: 2 }],
    collateralReturn: { address: OTHER_ADDRESS_HEX, lovelace: 4_380_000n },
    totalCollateral: 620_000n,
    requiredSigners: [PAYMENT_KEY],
    referenceInputs: [{ txHash: "e7".repeat(32), index: 0 }],
  };
}

/** The usual Buy as an unsigned transaction, after `change` has had its way with it. */
export function buyTx(change?: (body: BodyToWrite) => void): string {
  const body = buyBody();
  change?.(body);
  return encodeTransaction(body);
}
