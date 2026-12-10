import { describe, expect, it } from "vitest";

import {
  explainWitnessRefusal,
  readWitness,
  WitnessError,
  writeWitnessSet,
  type WitnessRefusal,
} from "@/lib/admin/witness";
import { bytesToHex } from "@/lib/cardano/cbor";
import { cbor } from "@/lib/cardano/write";

import { SIGNER_1, SIGNER_2, STRANGER, STRANGER_VKEY, updateTx, VKEYS, witnessFor } from "./admin-fixtures";

/*
 * What an admin pastes after signing a registry update outside the app (issue #57): a witness set
 * or one key witness, public both. Nothing here verifies a signature; it reads which key the
 * witness claims to be from.
 */

const SIGNATURE = "5a".repeat(64);
const [VKEY_1, VKEY_2] = VKEYS;
const hex = (bytes: Uint8Array) => bytesToHex(bytes);
const pair = (vkey: string, signature = SIGNATURE) => cbor.array([cbor.bytes(vkey), cbor.bytes(signature)]);
const witnessSet = (entries: [number, Uint8Array][]) =>
  hex(cbor.map(entries.map(([key, value]) => [cbor.uint(key), value])));

function refusalOf(text: string): WitnessRefusal | "read" {
  try {
    readWitness(text);
    return "read";
  } catch (error) {
    if (error instanceof WitnessError) return error.code;
    throw error;
  }
}

describe("a witness set", () => {
  it("is read: the key, the signature, and the key hash Cardano gives the key", () => {
    const read = readWitness(witnessFor(VKEY_1));
    expect(read.witnesses).toEqual([{ vkey: VKEY_1, signature: SIGNATURE, keyHash: SIGNER_1 }]);
    expect(read.witnessSet).toBe(witnessFor(VKEY_1));
  });

  it("is read with several witnesses, in their order", () => {
    const read = readWitness(witnessFor(VKEY_2, STRANGER_VKEY, VKEY_1));
    expect(read.witnesses.map((witness) => witness.keyHash)).toEqual([SIGNER_2, STRANGER, SIGNER_1]);
  });

  it("is read when its keys are written as a set (tag 258), as newer tools write them", () => {
    const tagged = witnessSet([[0, cbor.tag(258, cbor.array([pair(VKEY_1)]))]]);
    const read = readWitness(tagged);
    expect(read.witnesses.map((witness) => witness.keyHash)).toEqual([SIGNER_1]);
    // What is sent on is written here, the same whichever way it came.
    expect(read.witnessSet).toBe(witnessFor(VKEY_1));
  });

  it("counts the same key once", () => {
    const twice = witnessSet([[0, cbor.array([pair(VKEY_1), pair(VKEY_1, "6b".repeat(64))])]]);
    const read = readWitness(twice);
    expect(read.witnesses).toEqual([{ vkey: VKEY_1, signature: SIGNATURE, keyHash: SIGNER_1 }]);
    expect(read.witnessSet).toBe(witnessFor(VKEY_1));
  });

  it("is read in capitals, with 'spaces' and line breaks, as a paste brings them", () => {
    const pasted = `  ${witnessFor(VKEY_1)
      .toUpperCase()
      .replace(/(.{32})/g, "$1\n")}  `;
    expect(readWitness(pasted).witnessSet).toBe(witnessFor(VKEY_1));
  });

  it.each([
    ["scripts", 1],
    ["Plutus data", 4],
    ["redeemers", 5],
    ["Plutus scripts", 7],
  ])("is refused when it also holds %s", (_, key) => {
    expect(
      refusalOf(
        witnessSet([
          [0, cbor.array([pair(VKEY_1)])],
          [key, cbor.array([])],
        ]),
      ),
    ).toBe("more-than-keys");
  });

  it("is refused without a signature", () => {
    expect(refusalOf(witnessSet([]))).toBe("no-signature");
    expect(refusalOf(witnessSet([[0, cbor.array([])]]))).toBe("no-signature");
  });

  it.each([
    ["a key of 31 bytes", pair("a1".repeat(31))],
    ["a key of 33 bytes", pair("a1".repeat(33))],
    ["a signature of 63 bytes", pair(VKEY_1, "5a".repeat(63))],
    ["a signature of 65 bytes", pair(VKEY_1, "5a".repeat(65))],
    ["a key alone", cbor.array([cbor.bytes(VKEY_1)])],
    ["a third part", cbor.array([cbor.bytes(VKEY_1), cbor.bytes(SIGNATURE), cbor.uint(1)])],
    ["text for a key", cbor.array([cbor.text(VKEY_1), cbor.bytes(SIGNATURE)])],
  ])("is refused with %s", (_, witness) => {
    expect(refusalOf(witnessSet([[0, cbor.array([witness])]]))).toBe("not-a-witness");
  });
});

describe("one key witness, as cardano-cli writes it", () => {
  const single = hex(cbor.array([cbor.uint(0), pair(VKEY_1)]));

  it("is read, and sent on as a witness set", () => {
    const read = readWitness(single);
    expect(read.witnesses).toEqual([{ vkey: VKEY_1, signature: SIGNATURE, keyHash: SIGNER_1 }]);
    expect(read.witnessSet).toBe(witnessFor(VKEY_1));
  });

  it("is read from the JSON file the tool wraps it in", () => {
    const file = JSON.stringify({ type: "TxWitness ConwayEra", description: "", cborHex: single }, null, 4);
    expect(readWitness(file).witnessSet).toBe(witnessFor(VKEY_1));
    expect(readWitness(JSON.stringify({ cborHex: witnessFor(VKEY_2) })).witnesses[0]?.keyHash).toBe(SIGNER_2);
  });

  it("is refused when it is a bootstrap witness, or anything else in that form", () => {
    expect(refusalOf(hex(cbor.array([cbor.uint(1), pair(VKEY_1)])))).toBe("not-a-witness");
    expect(refusalOf(hex(cbor.array([cbor.uint(0), pair(VKEY_1), cbor.uint(0)])))).toBe("not-a-witness");
    expect(refusalOf(hex(cbor.array([cbor.uint(0)])))).toBe("not-a-witness");
    // A bare key and signature, without the tool's leading 0.
    expect(refusalOf(hex(pair(VKEY_1)))).toBe("not-a-witness");
  });
});

describe("what is not a witness", () => {
  it.each([
    ["nothing", "", "empty"],
    ["only spaces", " \n\t ", "empty"],
    ["words", "admin-1", "unreadable"],
    ["an odd number of characters", "abc", "unreadable"],
    ["hexadecimal with 0x in front", `0x${witnessFor(VKEY_1)}`, "unreadable"],
    ["JSON that is cut off", '{ "cborHex": "a1', "unreadable"],
    ["JSON without the witness", '{ "type": "TxWitness ConwayEra" }', "unreadable"],
    ["JSON whose witness is not text", '{ "cborHex": 7 }', "unreadable"],
    ["JSON whose witness is not hexadecimal", '{ "cborHex": "not hex" }', "unreadable"],
    ["a number", "07", "not-a-witness"],
    ["CBOR that ends early", witnessFor(VKEY_1).slice(0, 40), "not-a-witness"],
    ["a byte string", hex(cbor.bytes(VKEY_1)), "not-a-witness"],
    ["a whole transaction", updateTx(), "transaction"],
  ] as [string, string, WitnessRefusal][])("refuses %s", (_, text, code) => {
    expect(refusalOf(text)).toBe(code);
  });

  it("refuses a paste longer than any witness is, without reading it", () => {
    const many = Array.from({ length: 120 }, (_, index) => index.toString(16).padStart(2, "0").repeat(32));
    expect(witnessFor(...many).length).toBeGreaterThan(20_000);
    expect(refusalOf(witnessFor(...many))).toBe("unreadable");
  });

  it("refuses a 24-word phrase or a key in Bech32, which is what must never be pasted here", () => {
    expect(refusalOf("abandon ".repeat(23) + "art")).toBe("unreadable");
    expect(refusalOf("ed25519e_sk1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq")).toBe("unreadable");
  });
});

describe("the witness set that is sent on", () => {
  it("holds the keys and signatures and nothing else", () => {
    expect(writeWitnessSet([{ vkey: VKEY_1, signature: SIGNATURE }])).toBe(
      `a10081825820${VKEY_1}5840${SIGNATURE}`,
    );
  });
});

describe("the words for a refusal", () => {
  it("has a sentence of its own for each", () => {
    const codes: WitnessRefusal[] = [
      "empty",
      "unreadable",
      "not-a-witness",
      "more-than-keys",
      "no-signature",
      "transaction",
    ];
    expect(new Set(codes.map(explainWitnessRefusal)).size).toBe(codes.length);
  });
});
