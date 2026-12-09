import { plutusJson } from "../cardano/plutus-data";
import type { TxInput } from "../cardano/tx";
import { DatumError } from "../chain/plutus-json";
import { decodeRegistryDatum, type RegistryDatum } from "../chain/registry-datum";
import { addressHex, BUY_PARTS, checkFrame, MAX_FEE, readBody, TxCheckError } from "../wallet/check-buy-tx";

import type { RegistryToken } from "./registry";
import { keepsRegistryRules } from "./registry-draft";

/*
 * The check a registry update must pass before an admin is asked to sign it (issue #57).
 *
 * The platform builds the transaction. An admin's signature is what lets it change who is a
 * carrier, a bank or an admin, so the admin should sign what the transaction does and not what the
 * platform says it does. This file reads the transaction's own bytes and holds them against the
 * registry as Cardano has it, which the caller reads without the platform. It passes only a
 * transaction that:
 *   - spends the one output that holds the registry's auth NFT now;
 *   - has exactly one output at the registry's address, holding the auth NFT, ADA and nothing
 *     else, with an inline datum that reads as a registry and keeps the registry's rules;
 *   - leaves no token of the registry's policy in any other output;
 *   - mints and burns nothing, and has no certificate, withdrawal, vote or donation;
 *   - names, as required signers, at least as many of the current admins as the current threshold;
 *   - has a fee below a fixed limit, and a validity that ends and has not ended yet.
 *
 * The new registry it returns is read from that output's datum. The page shows it, and its
 * difference from the registry on Cardano.
 *
 * What it does NOT know: who owns the transaction's other inputs. A signature made with an admin
 * key also releases any output that key holds, if the transaction spends one. An admin key should
 * therefore hold no funds: the fee sponsor pays (DESIGN §5.5). It also does not run the validator:
 * Cardano does.
 */

export type RegistryTxRefusal =
  | "unreadable"
  | "unexpected-part"
  | "wrong-network"
  | "validity"
  | "tx-expired"
  /** The transaction does not spend the output that holds the registry now. */
  | "registry-not-spent"
  | "mints"
  /** Not exactly one output at the registry's address, or it does not hold the auth NFT and only ADA. */
  | "registry-output"
  /** That output's datum is missing, is not a registry, or breaks the registry's rules. */
  | "registry-datum"
  /** Another output holds a token of the registry's policy. */
  | "token-elsewhere"
  /** Fewer of the current admins are named as signers than the current threshold. */
  | "too-few-signers"
  | "fee-too-high";

export class RegistryTxError extends Error {
  override name = "RegistryTxError";
  constructor(readonly code: RegistryTxRefusal) {
    super(code);
  }
}
const refuse = (code: RegistryTxRefusal): never => {
  throw new RegistryTxError(code);
};

export type RegistryUpdateExpectation = {
  token: RegistryToken;
  /** The one output that holds the auth NFT now, and its datum, as Cardano has them. */
  utxo: TxInput;
  current: RegistryDatum;
  /** Milliseconds since 1970. */
  now: number;
};

export type RegistryUpdateSummary = {
  /** The registry the transaction would put in place. */
  next: RegistryDatum;
  /** The current admins the transaction names as signers. Each of them must sign. */
  signers: string[];
  /** Required signers that are not admins of the current registry. Shown, not judged. */
  otherSigners: string[];
  /** Lovelace. */
  fee: bigint;
  /** When the transaction stops being valid: milliseconds since 1970. */
  validUntil: number;
};

const FRAME_CODES: readonly string[] = [
  "unreadable",
  "unexpected-part",
  "wrong-network",
  "validity",
  "tx-expired",
];

/** The checks shared with the importer's transactions, with their refusals as this file's own. */
function framed<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof TxCheckError && FRAME_CODES.includes(error.code))
      return refuse(error.code as RegistryTxRefusal);
    throw error;
  }
}

/**
 * Checks an unsigned registry update against the registry on Cardano. Returns what it would do, or
 * throws a `RegistryTxError` saying why it must not be signed.
 */
export function checkRegistryUpdateTx(
  unsignedTx: string,
  expected: RegistryUpdateExpectation,
): RegistryUpdateSummary {
  const { token, utxo, current, now } = expected;
  const body = framed(() => readBody(unsignedTx));
  if (body.mint.length > 0) refuse("mints");
  // The parts of a Buy are those of any script spend without a mint: the same list serves.
  const validUntil = framed(() => checkFrame(body, BUY_PARTS, now));

  if (!body.inputs.some((input) => input.txHash === utxo.txHash && input.index === utxo.index))
    refuse("registry-not-spent");

  const address = addressHex(token.address);
  const continuing = body.outputs.filter((output) => output.address === address);
  const [output] = continuing;
  if (
    address === undefined ||
    continuing.length !== 1 ||
    output === undefined ||
    output.scriptRef ||
    output.assets.length !== 1 ||
    output.assets[0]?.policyId !== token.policyId ||
    output.assets[0].assetName !== token.assetName ||
    output.assets[0].quantity !== 1n
  )
    return refuse("registry-output");

  const others = body.outputs.filter((other) => other !== output);
  if (body.collateralReturn) others.push(body.collateralReturn);
  if (others.some((other) => other.assets.some((asset) => asset.policyId === token.policyId)))
    refuse("token-elsewhere");

  if (output.datum.kind !== "inline") return refuse("registry-datum");
  let next: RegistryDatum;
  try {
    next = decodeRegistryDatum(plutusJson(output.datum.data));
  } catch (error) {
    if (error instanceof DatumError) return refuse("registry-datum");
    throw error;
  }
  if (!keepsRegistryRules(next)) refuse("registry-datum");

  const signers = body.requiredSigners.filter((key) => current.admins.includes(key));
  if (new Set(signers).size < current.threshold) refuse("too-few-signers");
  if (body.fee > MAX_FEE) refuse("fee-too-high");

  return {
    next,
    signers: [...new Set(signers)],
    otherSigners: body.requiredSigners.filter((key) => !current.admins.includes(key)),
    fee: body.fee,
    validUntil,
  };
}

/** Why a registry update was not offered for signing, in a sentence. */
export function explainRegistryTxRefusal(code: RegistryTxRefusal): string {
  switch (code) {
    case "unreadable":
      return "The transaction could not be read in full, so it could not be checked.";
    case "unexpected-part":
      return "The transaction does more than replace the registry: it holds a certificate, a withdrawal, a vote or another part a registry update does not have.";
    case "wrong-network":
      return "The transaction is for another network than Cardano’s test network.";
    case "validity":
      return "The transaction has no end to its validity.";
    case "tx-expired":
      return "The transaction’s validity has ended. Prepare the update again.";
    case "registry-not-spent":
      return "The transaction does not spend the output that holds the registry on Cardano now. The registry has changed since this update was built, or the update is for another registry. Prepare it again.";
    case "mints":
      return "The transaction makes or destroys tokens. A registry update does neither.";
    case "registry-output":
      return "The transaction does not return the registry to its address with its token and nothing else beside it.";
    case "registry-datum":
      return "The registry the transaction would put in place cannot be read, or it breaks the registry’s rules.";
    case "token-elsewhere":
      return "The transaction sends a token of the registry’s policy somewhere other than the registry.";
    case "too-few-signers":
      return "The transaction names fewer of the current admins as signers than the registry’s threshold, so Cardano would refuse it.";
    case "fee-too-high":
      return "The transaction’s fee is far above what a registry update costs.";
  }
}
