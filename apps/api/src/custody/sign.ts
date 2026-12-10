/*
 * Signing: a witness for one transaction, for one approved intent, and only if the transaction is
 * exactly what the intent allows.
 *
 * The order matters:
 *   1. the transaction is decoded from its bytes; the body hash is the hash of the body's own bytes;
 *   2. the intent is loaded and must be approved, in time, and name the key that is asked for;
 *   3. every input is looked up on the chain, and the policy (policy.ts) compares the transaction
 *      with what the intent expects;
 *   4. the intent is marked used for this body hash, in one statement, so two different
 *      transactions can never both be signed for it;
 *   5. only then is the key decrypted, the body hash signed, and the key cleared.
 *
 * The signature is made over the very hash computed in step 1, so what was checked is what is
 * signed: there is no second reading of the transaction by another library. Signing the same body
 * again for the same intent gives the same witness (Ed25519 is deterministic); any other body for a
 * used intent is refused. Every signature and every refusal is audited.
 */
import { eq } from "drizzle-orm";

import type { Db } from "../db/client.js";
import { custodyKeys } from "../db/schema.js";
import { writeCustodyAudit } from "./audit.js";
import { consumeIntent, findIntent, type IntentRow } from "./intents.js";
import { KeystoreError, signWithKey } from "./keystore.js";
import { checkTransaction, refKey, type Expected } from "./policy.js";
import type {
  ChainOutput,
  ChainReader,
  DatumCodec,
  DecodedTx,
  KeyWrapper,
  SlotClock,
  TxDecoder,
} from "./ports.js";
import { CustodyRefusal, type RefusalCode } from "./refusal.js";

export type SignContext = {
  db: Db;
  wrapper: KeyWrapper;
  chain: ChainReader;
  decoder: TxDecoder;
  datumCodec: DatumCodec;
  slotClock: SlotClock;
  titlePolicyId: string;
  feeSponsorAddress: string;
  maxFeeLovelace: bigint;
  now: Date;
};

export type SignRequest = {
  /** The whole transaction, as CBOR in hexadecimal. */
  txCbor: string;
  intentId: string;
  /** The key a witness is wanted from. It must be the key the intent names. */
  keyHash: string;
  requestId?: string | undefined;
};

/** A verification-key witness: the public key and its signature over the transaction's body hash. */
export type Witness = { publicKey: string; signature: string; keyHash: string; bodyHash: string };

export async function sign(context: SignContext, request: SignRequest): Promise<Witness> {
  const { db, now } = context;
  const intent = await findIntent(db, request.intentId);

  const refuseWith = async (code: RefusalCode, bodyHash?: string): Promise<never> => {
    await writeCustodyAudit(
      db,
      {
        action: "custody.refused",
        outcome: "denied",
        organisationId: intent?.organisationId ?? null,
        target: intent === undefined ? null : { type: "custody_intent", id: intent.id },
        details: {
          reason: code,
          ...(intent === undefined ? {} : { intentAction: intent.action }),
          ...(bodyHash === undefined ? {} : { bodyHash }),
        },
        requestId: request.requestId,
      },
      now,
    );
    throw new CustodyRefusal(code);
  };

  if (intent === undefined) return refuseWith("intent-not-found");

  let tx: DecodedTx;
  try {
    tx = context.decoder.decode(request.txCbor);
  } catch {
    return refuseWith("undecodable-transaction");
  }
  if (!/^[0-9a-f]{64}$/.test(tx.bodyHash)) return refuseWith("undecodable-transaction");

  if (intent.status === "revoked") return refuseWith("intent-revoked", tx.bodyHash);
  if (intent.status === "expired" || intent.expiresAt.getTime() <= now.getTime())
    return refuseWith("intent-expired", tx.bodyHash);
  if (intent.status === "consumed" && intent.consumedTxHash !== tx.bodyHash)
    return refuseWith("intent-consumed-other-body", tx.bodyHash);

  const [key] = await db
    .select({ id: custodyKeys.id, keyHash: custodyKeys.keyHash, disabledAt: custodyKeys.disabledAt })
    .from(custodyKeys)
    .where(eq(custodyKeys.id, intent.custodyKeyId));
  if (key === undefined || key.keyHash !== request.keyHash)
    return refuseWith("wrong-key-for-intent", tx.bodyHash);
  if (key.disabledAt !== null) return refuseWith("key-unavailable", tx.bodyHash);

  const verdict = checkTransaction(tx, intent.expected as Expected, {
    titlePolicyId: context.titlePolicyId,
    feeSponsorAddress: context.feeSponsorAddress,
    custodyKeyHashes: new Set(
      (await db.select({ keyHash: custodyKeys.keyHash }).from(custodyKeys)).map((row) => row.keyHash),
    ),
    maxFeeLovelace: context.maxFeeLovelace,
    slotClock: context.slotClock,
    datumCodec: context.datumCodec,
    resolved: await resolveInputs(context.chain, tx),
  });
  if (!verdict.ok) return refuseWith(verdict.reason, tx.bodyHash);

  // Used once: the first transaction that passes takes the intent. A repeat of the same body is let through.
  if (intent.status === "approved" && !(await consumeIntent(db, intent.id, tx.bodyHash, now))) {
    const latest = await findIntent(db, intent.id);
    if (latest?.status !== "consumed" || latest.consumedTxHash !== tx.bodyHash)
      return refuseWith(reasonFor(latest, now), tx.bodyHash);
  }

  let signature;
  try {
    signature = await signWithKey(db, context.wrapper, key.id, Buffer.from(tx.bodyHash, "hex"));
  } catch (error) {
    if (error instanceof KeystoreError) return refuseWith("key-unavailable", tx.bodyHash);
    throw error;
  }

  await writeCustodyAudit(
    db,
    {
      action: "custody.signed",
      outcome: "success",
      organisationId: intent.organisationId,
      target: { type: "custody_intent", id: intent.id },
      details: { intentAction: intent.action, keyHash: key.keyHash, bodyHash: tx.bodyHash },
      requestId: request.requestId,
    },
    now,
  );
  return { ...signature, keyHash: key.keyHash, bodyHash: tx.bodyHash };
}

function reasonFor(intent: IntentRow | undefined, now: Date): RefusalCode {
  if (intent === undefined) return "intent-not-found";
  if (intent.status === "revoked") return "intent-revoked";
  if (intent.status === "consumed") return "intent-consumed-other-body";
  return intent.status === "expired" || intent.expiresAt.getTime() <= now.getTime()
    ? "intent-expired"
    : "intent-not-found";
}

/** What the chain says each input and collateral input is. The transaction's own word is not taken. */
async function resolveInputs(chain: ChainReader, tx: DecodedTx): Promise<Map<string, ChainOutput | null>> {
  const resolved = new Map<string, ChainOutput | null>();
  for (const ref of [...tx.inputs, ...tx.collateralInputs]) {
    const key = refKey(ref);
    if (!resolved.has(key)) resolved.set(key, await chain.output(ref));
  }
  return resolved;
}
