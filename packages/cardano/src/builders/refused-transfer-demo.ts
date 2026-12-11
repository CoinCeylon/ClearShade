import { createPublicKey, verify } from "node:crypto";

import { ProviderError } from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2.js";

import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import { bytesToHex, hexToBytes } from "../plutus-cbor.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  refuser,
  requireKeyHash,
  spendTitle,
  sponsorFunding,
  titleDatumCbor,
  withSponsor,
} from "./common.js";
import { readKeyWitnesses, readTransaction } from "./read-tx.js";
import { DemoModeError, type BuildContext, type BuiltTx, type RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

/*
 * THE DEMO OF A REFUSED TRANSFER (DESIGN §5.6, BUILD-PLAN 1:50). Not a builder like the others.
 *
 * Every other builder evaluates the scripts and returns nothing a script refuses. This one does
 * the opposite on purpose, once, for the demo: it builds the Transfer of a PLEDGED title that
 * would clear the pledge, without evaluating it, has it fully signed, and sends it, so that the
 * Cardano node itself refuses it and the portal can show the node's own words.
 *
 * It is kept apart so that it cannot be reached by accident:
 *   - it is not exported from the package's main entry or from the builders; only
 *     `@clearshade/cardano/refused-transfer-demo` has it, and only the demo script imports that;
 *   - it refuses unless the service runs with DEMO_MODE=true, and on any network but Preprod
 *     and the devnet;
 *   - it refuses any title that is not Pledged: on an Active title the same transaction would be
 *     a real transfer, and the node would accept it;
 *   - it holds no key. It signs with the signers the caller passes, and only with those whose
 *     key hash the transaction needs: the holder's and the fee sponsor's;
 *   - the transaction is never marked invalid, so a node that refuses it takes no collateral.
 */

const PURPOSE = "refusedTransferDemo";

export type RefusedTransferDemoRequest = {
  titleId: string;
  /** The key the title would go to if the transfer were accepted, which it must not be. */
  newHolder: string;
};

/** One party's signing, as the caller provides it: custody for the holder, the fee sponsor's key. */
export type DemoSigner = {
  keyHash: string;
  /** Adds this key's witness to the transaction and returns it; the body must come back unchanged. */
  sign: (unsignedTx: string) => Promise<string>;
};

export type RefusedTransferDemoParties = {
  /** The holder's and the fee sponsor's signers. Any other signer passed is never called. */
  signers: DemoSigner[];
  /** Where the signed transaction is sent: the service's chain provider. */
  submitter: { submitTx(tx: string): Promise<string> };
};

export type RefusedTransferDemoResult =
  /** What the demo shows: the node refused the transaction, in these words. */
  | { rejected: true; nodeError: string; txHash: string }
  /** The node took the transaction. This must never happen for a pledged title. */
  | { rejected: false; txHash: string };

/** The transaction could not be made ready to send: a witness is missing or wrong. */
export class RefusedTransferDemoError extends Error {
  override name = "RefusedTransferDemoError";
}

/** The hash of a public key: blake2b-224, as in a Cardano key hash. */
const keyHashOf = (publicKey: string): string => bytesToHex(blake2b(hexToBytes(publicKey), { dkLen: 28 }));

/** Whether `signature` is this key's signature of the transaction's body hash. */
function signatureHolds(publicKey: string, signature: string, txHash: string): boolean {
  try {
    // An Ed25519 public key in the form Node reads: a fixed 12-byte header, then the 32 key bytes.
    const key = createPublicKey({
      key: Buffer.from(`302a300506032b6570032100${publicKey}`, "hex"),
      format: "der",
      type: "spki",
    });
    return verify(null, Buffer.from(txHash, "hex"), key, Buffer.from(signature, "hex"));
  } catch {
    return false;
  }
}

/** Whether `tx` is a transaction with this body hash, still marked valid. */
function sameBody(tx: string, txHash: string): boolean {
  try {
    const view = readTransaction(tx);
    return view.txHash === txHash && view.isValid;
  } catch {
    return false;
  }
}

/**
 * Builds the unsigned transaction of the demo: a Transfer of a Pledged title to `newHolder` that
 * would leave the title Active, with no script evaluated and the execution units set to the most
 * one transaction may use. The title validator refuses exactly this (a transfer cannot clear a
 * pledge); here it is built so that the node can be the one to say so.
 */
async function buildRefusedTransfer(
  ctx: BuildContext,
  request: RefusedTransferDemoRequest,
): Promise<BuiltTx> {
  const refuse = refuser(PURPOSE);
  const newHolder = requireKeyHash(PURPOSE, request.newHolder, "the new holder");
  const funding = sponsorFunding(ctx, PURPOSE);

  const title = await findTitleUtxo(ctx, request.titleId);
  if (title.datum.status.kind !== "Pledged")
    throw refuse(
      "wrong-status",
      `the title is ${title.datum.status.kind}: the demo is only for a Pledged title, whose transfer the node refuses`,
    );
  if (newHolder === title.datum.holder) throw refuse("same-party", "the new holder already holds the title");

  const parameters = await ctx.provider.fetchProtocolParameters(Number.NaN);
  const units = { mem: Number(parameters.maxTxExMem), steps: Number(parameters.maxTxExSteps) };
  if (
    !Number.isSafeInteger(units.mem) ||
    !Number.isSafeInteger(units.steps) ||
    units.mem <= 0 ||
    units.steps <= 0
  )
    throw new RefusedTransferDemoError(
      "the protocol parameters give no execution-unit limit for a transaction",
    );

  const next: TitleDatum = { ...title.datum, holder: newHolder, status: { kind: "Active" } };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(PURPOSE, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(PURPOSE, ctx.validityWindows),
  });
  const signers: RequiredSigner[] = [{ keyHash: title.datum.holder, role: "holder" }];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose: PURPOSE,
    funding,
    validity,
    signers,
    known: [title.utxo],
    withoutEvaluation: true,
    compose: (tx) =>
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Transfer", newHolder }), encoded.json, units),
  });
  return builtTx(
    unsignedTx,
    view,
    {
      purpose: PURPOSE,
      funding,
      validity,
      signers,
      ...expectedSpend(ctx, title, encoded.cbor),
      referenceInputs: [ctx.deployment.title.referenceScript],
      payments: [],
    },
    {
      titleId: title.titleId,
      titleUnit: title.unit,
      expectedTitleDatum: next,
      requiredSigners: withSponsor(ctx, signers),
    },
  );
}

/** What the node said, from whatever the provider threw; null when it was not the node refusing. */
function nodeRefusal(error: unknown): string | null {
  const text = (value: unknown): string =>
    typeof value === "string" ? value : value === undefined ? "" : JSON.stringify(value);
  if (ProviderError.is(error)) {
    if (error.kind !== "rejected" && error.status !== 400) return null;
    return text(error.body) || error.message;
  }
  // Providers that throw the response as it came: a status of 400 is the node's refusal.
  let value: unknown = error;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const response = (record.response ?? record) as Record<string, unknown>;
  if (response.status !== 400) return null;
  return text(response.data ?? response.message ?? record.message) || "the node refused the transaction";
}

/**
 * Runs the demo: builds the transfer of a pledged title without evaluating it, has the holder
 * and the fee sponsor sign it with the signers passed, sends it, and returns the node's refusal.
 *
 * Only the demo script calls this. See the note at the top of this file for what it refuses.
 * @throws DemoModeError unless `ctx.demoMode` is exactly true
 * @throws InvalidStateError when the title is not Pledged
 * @throws RefusedTransferDemoError when a signer is missing, a signer changed the transaction, or
 *   a witness is not a valid signature of the key it is for: sent like that, the node would
 *   refuse the transaction for its witnesses and the demo would show the wrong error
 * @throws what the submitter throws when that is not the node refusing (an outage, a wrong key)
 */
export async function runRefusedTransferDemo(
  ctx: BuildContext,
  request: RefusedTransferDemoRequest,
  parties: RefusedTransferDemoParties,
): Promise<RefusedTransferDemoResult> {
  if (ctx.demoMode !== true) throw new DemoModeError(PURPOSE);
  const network: string = ctx.network;
  if (
    (network !== "preprod" && network !== "devnet") ||
    ctx.deployment.network !== network ||
    ctx.deployment.networkId !== 0
  )
    throw new RefusedTransferDemoError("the demo runs on Preprod and on the devnet only");

  const built = await buildRefusedTransfer(ctx, request);

  // The holder first, the fee sponsor last; nobody else, whoever else was passed.
  const needed = built.requiredSigners;
  const signersFor = needed.map(({ keyHash, role }) => {
    const signer = parties.signers.find((candidate) => candidate.keyHash === keyHash);
    if (!signer)
      throw new RefusedTransferDemoError(`no signer was passed for the ${role} of this transaction`);
    return signer;
  });
  let tx = built.unsignedTx;
  for (const signer of signersFor) {
    tx = await signer.sign(tx);
    if (!sameBody(tx, built.txHash))
      throw new RefusedTransferDemoError("a signer returned another transaction than the one it was given");
  }

  const witnesses = readKeyWitnesses(tx);
  for (const { keyHash, role } of needed) {
    const witness = witnesses.find((candidate) => keyHashOf(candidate.publicKey) === keyHash);
    if (!witness || !signatureHolds(witness.publicKey, witness.signature, built.txHash))
      throw new RefusedTransferDemoError(`the transaction carries no valid witness of the ${role}`);
  }
  if (witnesses.length !== new Set(needed.map((signer) => signer.keyHash)).size)
    throw new RefusedTransferDemoError("the transaction carries a witness it does not need");

  try {
    const txHash = await parties.submitter.submitTx(tx);
    return { rejected: false, txHash };
  } catch (error) {
    const nodeError = nodeRefusal(error);
    if (nodeError === null) throw error;
    return { rejected: true, nodeError, txHash: built.txHash };
  }
}
