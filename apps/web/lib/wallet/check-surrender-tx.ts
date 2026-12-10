import { BODY, type TxInput } from "../cardano/tx";
import type { TitleDatum } from "../chain/title-datum";

import { addressHex, BUY_PARTS, checkFrame, readBody, refuse, type CheckedTx } from "./check-buy-tx";

/*
 * The check a Surrender transaction must pass before the importer's wallet is asked to sign it
 * (issue #47: "burns exactly this title, pays nothing away").
 *
 * A surrender burns the title token. The holder and the carrier sign, and the platform's fee
 * sponsor pays the fee and the collateral (DESIGN §5.4, §5.5). So the wallet's signature is asked
 * for one thing only: to let this title go. This file reads the transaction's own bytes and passes
 * it only if:
 *   - on Cardano the title is held by this wallet's key, and is neither pledged nor listed;
 *   - it spends the title's output, and burns exactly that one token and nothing else;
 *   - it spends none of the outputs the wallet holds, and puts none up as collateral;
 *   - no output still holds a token of the title contract. With one token burned and none left in
 *     an output, no other title of this key can be moved by the same signature;
 *   - it has no certificate, withdrawal, vote or donation, and its validity ends.
 *
 * What the wallet holds is the wallet's own word (CIP-30 `getUtxos` and `getCollateral`). That is
 * the right list to hold the transaction against: a wallet signs for an input only if it knows the
 * input as its own.
 */

/** The parts a Surrender may have: those of a Buy, and the burn. */
const SURRENDER_PARTS: readonly number[] = [...BUY_PARTS, BODY.mint];

export type SurrenderExpectation = {
  /** The title contract of this deployment. */
  title: { policyId: string; address: string };
  titleId: string;
  /** The one output that holds the title token now, and its datum, as Cardano has them. */
  utxo: TxInput;
  datum: TitleDatum;
  /** The wallet's payment key hash. */
  holderKeyHash: string;
  /** Every output the wallet says it holds, its collateral included. */
  walletUtxos: readonly TxInput[];
  /** Milliseconds since 1970. */
  now: number;
};

/** What a surrender that passed will do. Read from the transaction and the title on Cardano. */
export type SurrenderSummary = {
  /** The carrier that co-signs: the key hash in the title's datum. */
  carrier: string;
  /** Lovelace, paid by the fee sponsor. */
  fee: bigint;
  /** When the transaction stops being valid: milliseconds since 1970. */
  validUntil: number;
};

const ref = (input: TxInput) => `${input.txHash}#${input.index}`;

/**
 * Checks an unsigned Surrender transaction against the title on Cardano and the wallet's own
 * outputs. Returns what it will do, or throws a `TxCheckError` saying why it must not be signed.
 */
export function checkSurrenderTx(
  unsignedTx: string,
  expected: SurrenderExpectation,
): CheckedTx<SurrenderSummary> {
  const { title, titleId, utxo, datum, holderKeyHash, walletUtxos, now } = expected;
  if (datum.holder !== holderKeyHash) refuse("not-yours");
  // The contract lets only an active title be surrendered. A lender's or a buyer's claim stands.
  if (datum.status.kind !== "Active") refuse("not-free");

  const body = readBody(unsignedTx);
  const validUntil = checkFrame(body, SURRENDER_PARTS, now);

  if (!body.inputs.some((input) => ref(input) === ref(utxo))) refuse("title-not-spent");

  const [burned] = body.mint;
  if (
    body.mint.length !== 1 ||
    burned === undefined ||
    burned.policyId !== title.policyId ||
    burned.assetName !== titleId ||
    burned.quantity !== -1n
  )
    refuse("not-burned");

  const held = new Set(walletUtxos.map(ref));
  if ([...body.inputs, ...body.collateral].some((input) => held.has(ref(input)))) refuse("spends-wallet");

  const titleAddress = addressHex(title.address);
  const outputs = body.collateralReturn ? [...body.outputs, body.collateralReturn] : body.outputs;
  if (
    outputs.some(
      (output) =>
        output.address === titleAddress || output.assets.some((asset) => asset.policyId === title.policyId),
    )
  )
    refuse("title-kept");

  return { unsignedTx, summary: { carrier: datum.carrier, fee: body.fee, validUntil } };
}
