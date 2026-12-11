import { createPrivateKey, createPublicKey, sign } from "node:crypto";

import { core } from "@meshsdk/core";
import { blake2b } from "@noble/hashes/blake2.js";

/*
 * TEST VALUES ONLY. Two Ed25519 keys made, here and nowhere else, from constants: the 32 seed
 * bytes of the first are all 0x01, of the second all 0x02. They protect nothing, hold no funds
 * on any network and must never be used outside these tests. They exist so that the demo of a
 * refused transfer can be tested with real witnesses, which no made-up key hash can give.
 */

export type TestKey = {
  /** The key's hash, as a Cardano key hash: blake2b-224 of the public key. */
  keyHash: string;
  publicKey: string;
  /** Adds this key's witness to a transaction and returns it. */
  sign: (txHex: string) => Promise<string>;
  /** How many times `sign` was called. */
  signed: () => number;
};

/** The test key whose seed is 32 bytes of `seedByte`. */
export function testKey(seedByte: number): TestKey {
  // An Ed25519 private key in the form Node reads: a fixed 16-byte header, then the 32 seed bytes.
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.alloc(32, seedByte)]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey(privateKey)
    .export({ format: "der", type: "spki" })
    .subarray(-32)
    .toString("hex");
  const keyHash = Buffer.from(blake2b(Buffer.from(publicKey, "hex"), { dkLen: 28 })).toString("hex");
  let count = 0;
  return {
    keyHash,
    publicKey,
    signed: () => count,
    sign: (txHex) => {
      count += 1;
      const tx = core.Transaction.fromCbor(core.TxCBOR(txHex));
      const signature = sign(null, Buffer.from(String(tx.getId()), "hex"), privateKey).toString("hex");
      return Promise.resolve(withWitnesses(txHex, [[publicKey, signature]]));
    },
  };
}

/** The transaction with these key witnesses added to those it has. */
export function withWitnesses(txHex: string, added: [publicKey: string, signature: string][]): string {
  const tx = core.Transaction.fromCbor(core.TxCBOR(txHex));
  const witnessSet = tx.witnessSet();
  const existing = (witnessSet.vkeys()?.toCore() ?? []).map(([publicKey, signature]): [string, string] => [
    String(publicKey),
    String(signature),
  ]);
  witnessSet.setVkeys(
    core.CborSet.fromCore(
      [...existing, ...added] as Parameters<typeof core.VkeyWitness.fromCore>[0][],
      (witness) => core.VkeyWitness.fromCore(witness),
    ),
  );
  tx.setWitnessSet(witnessSet);
  return String(tx.toCbor());
}

/** The holder of the demo's title, and its fee sponsor. */
export const TEST_HOLDER = testKey(0x01);
export const TEST_SPONSOR = testKey(0x02);
