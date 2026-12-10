import { preprodSlotAt } from "@/lib/cardano/slots";
import { encodeTransaction, type BodyToWrite } from "@/lib/cardano/write";
import type { TitleDatum } from "@/lib/chain/title-datum";
import type { SurrenderExpectation } from "@/lib/wallet/check-surrender-tx";

import {
  boughtDatum,
  NOW,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_POLICY,
  TITLE_UTXO,
  VALID_UNTIL,
} from "./buy-fixtures";
import { PAYMENT_KEY, TX_A } from "./fake-cip30";

/*
 * A Surrender transaction as the platform is expected to build it for the holder's own wallet, and
 * the title it burns, for the tests of the importer's check and of the surrender screen. Every
 * hash and key here is made up.
 */

export const SPONSOR = "c7".repeat(28);
export const SPONSOR_ADDRESS_HEX = `60${SPONSOR}`;
export const SPONSOR_TX = "d8".repeat(32);

/** What the test wallet says it holds: one output for spending, and one kept as collateral. */
export const WALLET_UTXO = { txHash: TX_A, index: 0 };
export const WALLET_COLLATERAL = { txHash: TX_A, index: 3 };

/** The title as Cardano has it before the Surrender: active, and held by the test wallet's key. */
export const heldDatum = (change: Partial<TitleDatum> = {}): TitleDatum => boughtDatum(change);

export function surrenderExpectation(change: Partial<SurrenderExpectation> = {}): SurrenderExpectation {
  return {
    title: { policyId: TITLE_POLICY, address: TITLE_ADDRESS },
    titleId: TITLE_ID,
    utxo: TITLE_UTXO,
    datum: heldDatum(),
    holderKeyHash: PAYMENT_KEY,
    walletUtxos: [WALLET_UTXO, WALLET_COLLATERAL],
    now: NOW,
    ...change,
  };
}

export const BURN = { policyId: TITLE_POLICY, assetName: TITLE_ID, quantity: -1n };

/** The Surrender the platform is expected to build. Each call gives a fresh one to change. */
export function surrenderBody(): BodyToWrite {
  return {
    inputs: [TITLE_UTXO, { txHash: SPONSOR_TX, index: 0 }],
    // The ADA that was locked with the title goes back to the sponsor that paid for it.
    outputs: [{ address: SPONSOR_ADDRESS_HEX, lovelace: 44_087_655n }],
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(VALID_UNTIL)),
    mint: [{ ...BURN }],
    scriptDataHash: "d6".repeat(32),
    collateral: [{ txHash: SPONSOR_TX, index: 1 }],
    collateralReturn: { address: SPONSOR_ADDRESS_HEX, lovelace: 4_381_482n },
    totalCollateral: 618_518n,
    requiredSigners: [PAYMENT_KEY, "70".repeat(28), SPONSOR],
    referenceInputs: [{ txHash: "e7".repeat(32), index: 0 }],
  };
}

/** The usual Surrender as an unsigned transaction, after `change` has had its way with it. */
export function surrenderTx(change?: (body: BodyToWrite) => void): string {
  const body = surrenderBody();
  change?.(body);
  return encodeTransaction(body);
}
