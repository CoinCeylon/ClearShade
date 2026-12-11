import { buildPledge, buildTransfer, readTransaction } from "@clearshade/cardano";
import { beforeAll, describe, expect, it } from "vitest";

import {
  scene,
  SET_UP_LIMIT_MS,
  TITLE_ID,
  titleUtxo,
  warmUpBuilders,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { titleActive } from "../../../../packages/cardano/test/fixtures.js";
import {
  bodyHashOf,
  keyHashOf,
  readWitnessSet,
  splitTransaction,
  TxBytesError,
  verifyWitness,
  withWitnesses,
  witnessesOf,
} from "../../src/transactions/tx-bytes.js";
import { LENDER_KEY, SPONSOR_KEY, STRANGER_KEY, witnessSet } from "../titles/harness.js";

/*
 * The byte-level handling of a transaction, on transactions the real builders made. The witnesses
 * are real Ed25519 signatures by the fixed test keys of the harness.
 */
describe("a transaction's bytes", () => {
  let unsigned = "";
  let txHash = "";

  beforeAll(async () => {
    await warmUpBuilders();
    const built = await buildPledge(scene({ title: titleUtxo(titleActive) }).ctx, {
      titleId: TITLE_ID,
      pledge: {
        lender: LENDER_KEY.keyHash,
        claimCommitment: "c1".repeat(32),
        reportHash: "4e".repeat(32),
        enforceableAfter: 1_797_465_600_000n,
      },
    });
    unsigned = built.unsignedTx;
    txHash = built.txHash;
  }, SET_UP_LIMIT_MS);

  const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

  it("hashes the body's own bytes: the ID is the one the builder and Mesh report", () => {
    expect(bodyHashOf(unsigned)).toBe(txHash);
    expect(readTransaction(unsigned).txHash).toBe(txHash);
    const parts = splitTransaction(unsigned);
    // The four items, put back together, are the transaction.
    expect(
      `84${hexOf(parts.body)}${hexOf(parts.witnessSet)}${hexOf(parts.isValid)}${hexOf(parts.auxiliaryData)}`,
    ).toBe(unsigned);
    expect(witnessesOf(unsigned)).toEqual([]);
  });

  it("adds witnesses without changing a byte of the body, the redeemers or the rest", () => {
    const lender = LENDER_KEY.witness(txHash);
    const sponsor = SPONSOR_KEY.witness(txHash);
    const signed = withWitnesses(unsigned, [lender, sponsor]);
    const before = splitTransaction(unsigned);
    const after = splitTransaction(signed);
    expect(hexOf(after.body)).toBe(hexOf(before.body));
    expect(hexOf(after.isValid)).toBe(hexOf(before.isValid));
    expect(hexOf(after.auxiliaryData)).toBe(hexOf(before.auxiliaryData));
    expect(bodyHashOf(signed)).toBe(txHash);
    expect(witnessesOf(signed)).toEqual([lender, sponsor]);
    // Every entry the builder's witness set had (the redeemers) is still there, byte for byte.
    expect(hexOf(after.witnessSet)).toContain(hexOf(before.witnessSet).slice(2));
    // Mesh reads it as the same transaction, with the same redeemer, and two key witnesses.
    const view = readTransaction(signed);
    expect(view).toMatchObject({ txHash, witnessCount: 2 });
    expect(view.redeemers).toEqual(readTransaction(unsigned).redeemers);
    expect(view.outputs).toEqual(readTransaction(unsigned).outputs);

    // A witness for a key that is there already is not added twice; a further key is added after it.
    const again = withWitnesses(signed, [lender, STRANGER_KEY.witness(txHash)]);
    expect(witnessesOf(again).map((witness) => witness.publicKey)).toEqual([
      LENDER_KEY.publicKey,
      SPONSOR_KEY.publicKey,
      STRANGER_KEY.publicKey,
    ]);
    expect(bodyHashOf(again)).toBe(txHash);
  });

  it("verifies a witness against the transaction ID, and nothing else", () => {
    const witness = LENDER_KEY.witness(txHash);
    expect(keyHashOf(witness.publicKey)).toBe(LENDER_KEY.keyHash);
    expect(verifyWitness(witness, txHash)).toBe(true);
    expect(verifyWitness(witness, "ab".repeat(32))).toBe(false);
    expect(verifyWitness({ ...witness, publicKey: STRANGER_KEY.publicKey }, txHash)).toBe(false);
    const flipped = `${witness.signature.slice(0, 10)}${witness.signature[10] === "0" ? "1" : "0"}${witness.signature.slice(11)}`;
    expect(verifyWitness({ ...witness, signature: flipped }, txHash)).toBe(false);
    expect(verifyWitness({ publicKey: "zz", signature: witness.signature }, txHash)).toBe(false);
    expect(verifyWitness({ publicKey: witness.publicKey, signature: "00" }, txHash)).toBe(false);
  });

  it("reads a witness set with or without the set tag, and refuses anything but key witnesses", () => {
    const one = LENDER_KEY.witness(txHash);
    const two = SPONSOR_KEY.witness(txHash);
    expect(readWitnessSet(witnessSet([one]))).toEqual([one]);
    expect(readWitnessSet(witnessSet([one, two], true))).toEqual([one, two]);
    const bad = [
      "",
      "zz",
      "00",
      "a0",
      // A redeemer, a script, a datum beside or instead of key witnesses.
      "a1058100",
      `a2${witnessSet([one]).slice(2)}0580`,
      // The same key twice in the map.
      `a2${witnessSet([one]).slice(2)}${witnessSet([two]).slice(2)}`,
      // A public key of 31 bytes; a signature of 63; a triple; an unknown tag; bytes after the end.
      `a10081825f${one.publicKey}ff5840${one.signature}`,
      `a1008182581f${one.publicKey.slice(2)}5840${one.signature}`,
      `a100818258 20${one.publicKey}583f${one.signature.slice(2)}`.replace(" ", ""),
      `a10081835820${one.publicKey}5840${one.signature}00`,
      `a100d9010381825820${one.publicKey}5840${one.signature}`,
      `${witnessSet([one])}00`,
      // An empty list.
      "a10080",
    ];
    for (const cbor of bad) expect(() => readWitnessSet(cbor), cbor.slice(0, 24)).toThrow(TxBytesError);
  });

  it("refuses bytes that are not one transaction", async () => {
    const transfer = await buildTransfer(scene({ title: titleUtxo(titleActive) }).ctx, {
      titleId: TITLE_ID,
      newHolder: STRANGER_KEY.keyHash,
    });
    expect(bodyHashOf(transfer.unsignedTx)).toBe(transfer.txHash);
    for (const cbor of [
      "",
      "00",
      "83a0a0f5",
      `${unsigned}00`,
      unsigned.slice(0, -2),
      `85${unsigned.slice(2)}00`,
      // A body that is not a map.
      "8400a0f5f6",
    ])
      expect(() => splitTransaction(cbor), cbor.slice(0, 16)).toThrow(TxBytesError);
  });
});
