import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { envKeyWrapper, generateKey, signWithKey } from "../../src/custody/keystore.js";
import { decodeTransaction } from "../../src/custody/tx-decoder.js";
import { readCbor } from "../../src/custody/cbor.js";
import { buildTx, transferParts } from "./tx.js";

/*
 * A cross-check against Mesh 1.9.2, the library the builders and the other signers use: the body
 * hash custody computes is the transaction ID Mesh computes, and custody's witness is byte for
 * byte the one Mesh's own wallet makes with the same key.
 *
 * Mesh is a dependency of @clearshade/cardano, not of this package, so it is loaded from there:
 * custody itself must not depend on it. Only the two things used are typed here.
 */
type Mesh = {
  resolveTxHash(txHex: string): string;
  MeshWallet: new (options: { networkId: 0; key: { type: "cli"; payment: string } }) => {
    init(): Promise<void>;
    signTx(unsignedTx: string, partialSign: boolean): Promise<string>;
  };
};
const fromCardano = createRequire(import.meta.resolve("@clearshade/cardano"));
const mesh = fromCardano("@meshsdk/core") as Mesh;

/** A test value: the seed 0x07 thirty-two times. The key of nothing. */
const SEED = Buffer.alloc(32, 0x07);

describe("custody and Mesh 1.9.2", () => {
  it("compute the same transaction ID, from the body's own bytes", () => {
    const tx = buildTx(transferParts());
    expect(decodeTransaction(tx).bodyHash).toBe(mesh.resolveTxHash(tx));
    // Also when the body is written in a form no builder of ours would choose (a longer integer for the fee).
    const odd = buildTx({ ...transferParts(), fee: 200_000n }).replace(
      "021a00030d40",
      "021b0000000000030d40",
    );
    expect(odd).not.toBe(tx);
    expect(decodeTransaction(odd).fee).toBe(200_000n);
    expect(decodeTransaction(odd).bodyHash).toBe(mesh.resolveTxHash(odd));
    expect(decodeTransaction(odd).bodyHash).not.toBe(decodeTransaction(tx).bodyHash);
  });

  it("make the same witness with the same key", async () => {
    const tx = buildTx(transferParts());
    const wallet = new mesh.MeshWallet({
      networkId: 0,
      key: { type: "cli", payment: `5820${SEED.toString("hex")}` },
    });
    await wallet.init();
    const signed = await wallet.signTx(tx, true);

    // Mesh's witness: witness set, field 0, [[public key, signature]].
    const root = readCbor(Buffer.from(signed, "hex"));
    const witnessSet = root.kind === "array" ? root.items[1] : undefined;
    const vkeys =
      witnessSet?.kind === "map"
        ? witnessSet.entries.find(([key]) => key.kind === "uint" && key.value === 0n)?.[1]
        : undefined;
    const list = vkeys?.kind === "tag" ? vkeys.item : vkeys;
    const first = list?.kind === "array" ? list.items[0] : undefined;
    const [publicKey, signature] = first?.kind === "array" ? first.items : [];
    if (publicKey?.kind !== "bytes" || signature?.kind !== "bytes")
      throw new Error("Mesh's witness was not found");

    // Custody's witness for the same body, from a key made from the same seed. No database: a row in memory.
    let stored: Record<string, unknown> | undefined;
    const db = {
      insert: () => ({ values: (row: Record<string, unknown>) => ((stored = row), Promise.resolve()) }),
      select: () => ({ from: () => ({ where: () => Promise.resolve([{ ...stored, disabledAt: null }]) }) }),
    } as unknown as Parameters<typeof generateKey>[0];
    const calls = [SEED, Buffer.alloc(32, 0x08), Buffer.alloc(12, 0x09), Buffer.alloc(12, 0x0a)];
    const wrapper = envKeyWrapper(Buffer.alloc(32, 0x4d), 1, () => Buffer.alloc(12, 0x0b));
    const made = await generateKey(
      db,
      wrapper,
      (size) => Uint8Array.from(calls.shift() ?? Buffer.alloc(size)),
      { organisationId: "org", purpose: "holder" },
      new Date(0),
    );
    const mine = await signWithKey(
      db,
      wrapper,
      made.keyId,
      Buffer.from(decodeTransaction(tx).bodyHash, "hex"),
    );

    expect(mine.publicKey).toBe(Buffer.from(publicKey.value).toString("hex"));
    expect(mine.signature).toBe(Buffer.from(signature.value).toString("hex"));
    // Mesh left the body as it was: the signed transaction has the same ID.
    expect(decodeTransaction(signed).bodyHash).toBe(decodeTransaction(tx).bodyHash);
  });
});
