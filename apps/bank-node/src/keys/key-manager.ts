/*
 * The key manager (#30, step 4; DESIGN §9 and §12.2): the one place in a bank node that touches
 * key material.
 *
 *   - One-time pledge keys: allocated one per loan from the hardened root, recorded by path and
 *     key hash, and used to sign through `signWithOneTimeKey` only.
 *   - The Midnight member secret, its audit tag, and the consortium's pepper.
 *   - Bank C's Cardano member key (Mode A release, tUSD-D minting).
 *   - The Midnight wallet seed, handed to the wallet opener and to nothing else.
 *
 * No method returns a private key, a seed, a recovery phrase or an extended public key. Every
 * signature writes an audit row with the key hash and the transaction ID, and nothing secret.
 */
import { pureCircuits } from "@clearshade/financing-registry/public";
import { sql } from "drizzle-orm";

import type { Audit } from "../audit.js";
import type { BankId } from "../config.js";
import type { Db } from "../db/client.js";
import { oneTimeKeys } from "../db/schema.js";
import type { Secrets } from "../secrets.js";
import {
  mnemonicKeyHash,
  ONE_TIME_PATH,
  oneTimeKeyHash,
  signWithMnemonic,
  signWithOneTimeRoot,
  txHashOf,
} from "./derive.js";

export type OneTimeKeyUse = "pledge" | "enforce_holder";

export type AllocatedKey = { keyHash: string; accountIndex: number };

/** Who asked for a signature or a key, for the audit row. */
export type Actor = { actor: string; requestId?: string };

const SYSTEM: Actor = { actor: "system" };

export interface KeyManager {
  /**
   * Takes the next account index, derives its payment key hash and records both, in one
   * database transaction. Two calls never get the same index, in one process or in two.
   */
  allocateOneTimeKey(usedFor: OneTimeKeyUse, loanId: string | null, by?: Actor): Promise<AllocatedKey>;
  /**
   * Signs a transaction with an allocated one-time key and returns the witness set (CBOR, hex).
   * The private key is derived in memory for this call only. What may be signed is the signing
   * policy's decision (#31): this method signs what it is given, and records that it did.
   */
  signWithOneTimeKey(accountIndex: number, txCbor: string, by?: Actor): Promise<string>;
  /** The Midnight member secret, for the registry client's identity. A copy. */
  memberSecret(): Uint8Array;
  /** The bank's audit tag, which the consortium auditor is given at onboarding. */
  auditTag(): Uint8Array;
  /** The consortium's pepper, for shipment keys. A copy. */
  pepper(): Uint8Array;
  /** Bank C's Cardano member key, as its key hash and a signer. Throws for any other bank. */
  cardanoMemberKey(): { keyHash: string; sign(txCbor: string, by?: Actor): Promise<string> };
  /** Opens the Midnight wallet: `open` is given the seed, and must not keep or pass it on. */
  openMidnightWallet<T>(open: (seed: string) => Promise<T>): Promise<T>;
}

export function createKeyManager(deps: {
  bankId: BankId;
  secrets: Secrets;
  db: Db;
  audit: Audit;
}): KeyManager {
  const { bankId, secrets, db, audit } = deps;

  return {
    allocateOneTimeKey(usedFor, loanId, by = SYSTEM) {
      return db.transaction(async (tx) => {
        // One allocation at a time: a second caller waits here until the first has committed.
        await tx.execute(sql`lock table ${oneTimeKeys} in exclusive mode`);
        const rows = await tx
          .select({ next: sql<number>`coalesce(max(${oneTimeKeys.accountIndex}), -1) + 1` })
          .from(oneTimeKeys);
        const accountIndex = Number(rows[0]?.next ?? 0);
        const keyHash = await oneTimeKeyHash(secrets.reveal().oneTimeRoot, accountIndex);
        await tx.insert(oneTimeKeys).values({
          accountIndex,
          derivationPath: ONE_TIME_PATH(accountIndex),
          keyHash,
          usedFor,
          loanId,
        });
        await audit(
          {
            actor: by.actor,
            action: "one_time_key.allocate",
            subject: keyHash,
            detail: { accountIndex, usedFor, loanId },
            ...(by.requestId ? { requestId: by.requestId } : {}),
          },
          tx,
        );
        return { keyHash, accountIndex };
      });
    },

    async signWithOneTimeKey(accountIndex, txCbor, by = SYSTEM) {
      // Only a key this node allocated signs: an index nobody recorded has no loan behind it.
      const rows = await db
        .select({ keyHash: oneTimeKeys.keyHash })
        .from(oneTimeKeys)
        .where(sql`${oneTimeKeys.accountIndex} = ${accountIndex}`);
      const keyHash = rows[0]?.keyHash;
      if (keyHash === undefined) throw new Error("no one-time key was allocated at this account index");
      // The stored hash must be the one the root gives: a row that was tampered with signs nothing.
      if ((await oneTimeKeyHash(secrets.reveal().oneTimeRoot, accountIndex)) !== keyHash)
        throw new Error("the stored key hash does not match the key derived at this account index");

      const txHash = txHashOf(txCbor);
      // The audit row first: a signature that left this node always has its record.
      await audit({
        actor: by.actor,
        action: "one_time_key.sign",
        subject: keyHash,
        detail: { accountIndex, txHash },
        ...(by.requestId ? { requestId: by.requestId } : {}),
      });
      return signWithOneTimeRoot(secrets.reveal().oneTimeRoot, accountIndex, txCbor);
    },

    memberSecret: () => Uint8Array.from(secrets.reveal().memberSecret),

    auditTag: () => pureCircuits.auditTag(secrets.reveal().memberSecret),

    pepper: () => Uint8Array.from(secrets.reveal().pepper),

    cardanoMemberKey() {
      const member = secrets.reveal().cardanoMember;
      if (bankId !== "bank-c" || member === undefined)
        throw new Error("only Bank C holds a Cardano member key");
      return {
        keyHash: member.keyHash,
        async sign(txCbor, by = SYSTEM) {
          // The file names a key hash beside the phrase; they must agree, or the file was altered
          // and the signature would be by a key nobody approved.
          if ((await mnemonicKeyHash(member.words)) !== member.keyHash)
            throw new Error("the Cardano member key file's key hash is not the hash of its key");
          await audit({
            actor: by.actor,
            action: "cardano_member_key.sign",
            subject: member.keyHash,
            detail: { txHash: txHashOf(txCbor) },
            ...(by.requestId ? { requestId: by.requestId } : {}),
          });
          return signWithMnemonic(member.words, txCbor);
        },
      };
    },

    openMidnightWallet: (open) => open(secrets.reveal().walletSeed),
  };
}
