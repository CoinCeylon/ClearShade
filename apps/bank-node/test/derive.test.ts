import { createPublicKey, verify } from "node:crypto";

import { core } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  mnemonicKeyHash,
  ONE_TIME_PATH,
  oneTimeKeyHash,
  signWithMnemonic,
  signWithOneTimeRoot,
  txHashOf,
} from "../src/keys/derive.js";
import { TEST_MNEMONIC, TEST_MNEMONIC_KEY_HASH, TEST_SECRETS } from "./helpers.js";
import { buildTestTx, witnessesOf } from "./tx.js";

/** TEST VALUE: the fixed root every derivation test starts from (32 bytes of 0x01). */
const ROOT = Uint8Array.from(Buffer.from(TEST_SECRETS.oneTimeRoot, "hex"));

const HARDENED = 0x80000000;

/** The same key by another road: Cardano's BIP32 library, given the path level by level. */
type Derivable = {
  derive(path: number[]): { toRawKey(): { toPublic(): { hash(): { hex(): string } } } };
};
const cardano = core as unknown as {
  buildBip32PrivateKey(entropyHex: string): { bytes(): Uint8Array };
  Bip32PrivateKey: { fromBytes(bytes: Uint8Array): Derivable };
};
/** Call after an awaited derivation: the library under it is loaded by then. */
function keyHashAt(path: number[]): string {
  const root = cardano.buildBip32PrivateKey(TEST_SECRETS.oneTimeRoot);
  return cardano.Bip32PrivateKey.fromBytes(root.bytes()).derive(path).toRawKey().toPublic().hash().hex();
}

/** blake2b-224 of a public key: a Cardano key hash. */
const hashOfKey = (publicKeyHex: string) =>
  (
    core as unknown as { Ed25519PublicKey: { fromHex(hex: string): { hash(): { hex(): string } } } }
  ).Ed25519PublicKey.fromHex(publicKeyHex)
    .hash()
    .hex();

const ed25519Verifies = (publicKeyHex: string, message: Buffer, signatureHex: string) =>
  verify(
    null,
    message,
    createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicKeyHex, "hex")]),
      format: "der",
      type: "spki",
    }),
    Buffer.from(signatureHex, "hex"),
  );

describe("one_time_key_derivation_is_deterministic", () => {
  it("gives the key hashes recorded for the test root", async () => {
    // Pinned: a change of library or of path would change every key a bank has ever used.
    expect(await oneTimeKeyHash(ROOT, 0)).toBe("d2cfa863c262bde885504f2f340de0004654fbff251488ba5fabb229");
    expect(await oneTimeKeyHash(ROOT, 1)).toBe("50257af9c7c8889f028203cfffb341f35410c4b41745b369164ebfc0");
    expect(await oneTimeKeyHash(ROOT, 2)).toBe("48ea5fe2210940a4900301ce9af35998c56e56fadf643be5b8be8b97");
  });

  it("gives the same hash every time, and a different one for another root", async () => {
    expect(await oneTimeKeyHash(ROOT, 7)).toBe(await oneTimeKeyHash(Uint8Array.from(ROOT), 7));
    const other = Uint8Array.from(ROOT);
    other[31] = 2;
    expect(await oneTimeKeyHash(other, 7)).not.toBe(await oneTimeKeyHash(ROOT, 7));
  });

  it("derives at m/1852'/1815'/<account>'/0/0, with the account level hardened", async () => {
    for (const account of [0, 1, 5, 1000]) {
      expect(ONE_TIME_PATH(account)).toBe(`m/1852'/1815'/${account}'/0/0`);
      expect(await oneTimeKeyHash(ROOT, account)).toBe(
        keyHashAt([HARDENED + 1852, HARDENED + 1815, HARDENED + account, 0, 0]),
      );
      // The same account number without hardening is another key altogether.
      expect(await oneTimeKeyHash(ROOT, account)).not.toBe(
        keyHashAt([HARDENED + 1852, HARDENED + 1815, account, 0, 0]),
      );
    }
  });

  it("refuses an account index outside 0 to 2^31 - 1, and a root that is not 32 bytes", async () => {
    for (const bad of [-1, 1.5, 2 ** 31, Number.NaN])
      await expect(oneTimeKeyHash(ROOT, bad)).rejects.toThrow("account index");
    expect(await oneTimeKeyHash(ROOT, 2 ** 31 - 1)).toMatch(/^[0-9a-f]{56}$/);
    await expect(oneTimeKeyHash(ROOT.slice(0, 31), 0)).rejects.toThrow("exactly 32 bytes");
    await expect(oneTimeKeyHash(new Uint8Array(96), 0)).rejects.toThrow("exactly 32 bytes");
  });
});

describe("signing with a one-time key", () => {
  it("returns one witness, made by the key at that account, over the transaction's ID", async () => {
    const keyHash = await oneTimeKeyHash(ROOT, 1);
    const tx = await buildTestTx(keyHash);

    const witnesses = witnessesOf(await signWithOneTimeRoot(ROOT, 1, tx));

    expect(witnesses).toHaveLength(1);
    const [witness] = witnesses;
    if (!witness) throw new Error("no witness");
    expect(hashOfKey(witness.publicKey)).toBe(keyHash);
    expect(ed25519Verifies(witness.publicKey, Buffer.from(txHashOf(tx), "hex"), witness.signature)).toBe(
      true,
    );
    // And over nothing else.
    const otherTx = await buildTestTx(keyHash, 2);
    expect(txHashOf(otherTx)).not.toBe(txHashOf(tx));
    expect(ed25519Verifies(witness.publicKey, Buffer.from(txHashOf(otherTx), "hex"), witness.signature)).toBe(
      false,
    );
  });

  it("signs with a different key for a different account", async () => {
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 1));
    const [first] = witnessesOf(await signWithOneTimeRoot(ROOT, 1, tx));
    const [second] = witnessesOf(await signWithOneTimeRoot(ROOT, 2, tx));
    expect(first?.publicKey).not.toBe(second?.publicKey);
    expect(hashOfKey(second?.publicKey ?? "")).toBe(await oneTimeKeyHash(ROOT, 2));
  });

  it("returns the witness set alone, never the transaction and never a key", async () => {
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 0));
    const witnessSet = await signWithOneTimeRoot(ROOT, 0, tx);
    // Map header and key, set tag, array header, pair header, key (2 + 32), signature (2 + 64).
    expect(witnessSet).toHaveLength(2 * (2 + 3 + 1 + 1 + 34 + 66));
    expect(witnessSet).not.toContain(TEST_SECRETS.oneTimeRoot);
  });

  it("refuses a bad account index before deriving anything", async () => {
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 0));
    await expect(signWithOneTimeRoot(ROOT, -1, tx)).rejects.toThrow("account index");
    await expect(signWithOneTimeRoot(ROOT.slice(1), 0, tx)).rejects.toThrow("exactly 32 bytes");
  });
});

describe("Bank C's member key", () => {
  it("signs with the first key of its recovery phrase", async () => {
    const keyHash = await mnemonicKeyHash(TEST_MNEMONIC);
    // Pinned, as the one-time hashes are: the hash of the public BIP-39 test phrase's first key.
    expect(keyHash).toBe("00b7847c89d5721592fc0cc8932f50a8f8258b39b93861140a1b99fb");
    expect(TEST_MNEMONIC_KEY_HASH).toBe(keyHash);
    const tx = await buildTestTx(keyHash);
    const [witness] = witnessesOf(await signWithMnemonic(TEST_MNEMONIC, tx));
    if (!witness) throw new Error("no witness");
    expect(hashOfKey(witness.publicKey)).toBe(keyHash);
    expect(ed25519Verifies(witness.publicKey, Buffer.from(txHashOf(tx), "hex"), witness.signature)).toBe(
      true,
    );
  });
});
