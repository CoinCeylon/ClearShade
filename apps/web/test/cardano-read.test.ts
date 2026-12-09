// @vitest-environment node
import { describe, expect, it } from "vitest";

import { bech32Decode, bech32Encode, paymentPartOf, testAddressBytes } from "@/lib/cardano/address";
import { bytesToHex, CborError, decodeCbor, hexToBytes, type Cbor } from "@/lib/cardano/cbor";
import { plutusJson } from "@/lib/cardano/plutus-data";
import { preprodSlotAt, preprodSlotStart } from "@/lib/cardano/slots";
import { decodeTransaction } from "@/lib/cardano/tx";
import { cbor, encodeTitleDatum, encodeTransaction, join, plutus } from "@/lib/cardano/write";
import { DatumError } from "@/lib/chain/plutus-json";
import { decodeTitleDatum } from "@/lib/chain/title-datum";

import * as f from "./buy-fixtures";
import {
  ENTERPRISE_ADDRESS,
  MAINNET_ADDRESS,
  MAINNET_ADDRESS_HEX,
  PAYMENT_KEY,
  SCRIPT_ADDRESS,
  SCRIPT_ADDRESS_HEX,
  SCRIPT_HASH,
  STAKE_KEY,
  TEST_ADDRESS,
  TEST_ADDRESS_HEX,
} from "./fake-cip30";

/* The readers under the importer's check: CBOR, addresses, transactions, Plutus data, slots. */

const read = (hex: string) => decodeCbor(hexToBytes(hex));
const uint = (value: bigint): Cbor => ({ kind: "uint", value });

describe("the CBOR reader", () => {
  it("reads whole numbers of every length", () => {
    expect(read("00")).toEqual(uint(0n));
    expect(read("17")).toEqual(uint(23n));
    expect(read("1818")).toEqual(uint(24n));
    expect(read("190100")).toEqual(uint(256n));
    expect(read("1a00010000")).toEqual(uint(65_536n));
    expect(read("1bffffffffffffffff")).toEqual(uint(2n ** 64n - 1n));
    expect(read("20")).toEqual({ kind: "nint", value: -1n });
    expect(read("3863")).toEqual({ kind: "nint", value: -100n });
  });

  it("reads strings, lists, maps, tags, true, false and null", () => {
    expect(read("43010203")).toEqual({ kind: "bytes", value: Uint8Array.of(1, 2, 3) });
    expect(read("6568656c6c6f")).toEqual({ kind: "text", value: "hello" });
    expect(read("820102")).toEqual({ kind: "array", items: [uint(1n), uint(2n)] });
    expect(read("a10102")).toEqual({ kind: "map", entries: [[uint(1n), uint(2n)]] });
    expect(read("d87980")).toEqual({ kind: "tag", tag: 121n, value: { kind: "array", items: [] } });
    expect(read("f4")).toEqual({ kind: "bool", value: false });
    expect(read("f5")).toEqual({ kind: "bool", value: true });
    expect(read("f6")).toEqual({ kind: "null" });
  });

  it("reads lists, maps and strings without a stated length", () => {
    expect(read("9f0102ff")).toEqual({ kind: "array", items: [uint(1n), uint(2n)] });
    expect(read("bf0102ff")).toEqual({ kind: "map", entries: [[uint(1n), uint(2n)]] });
    expect(read("5f4201024103ff")).toEqual({ kind: "bytes", value: Uint8Array.of(1, 2, 3) });
    expect(read("7f6268656161ff")).toEqual({ kind: "text", value: "hea" });
    expect(read("5fff")).toEqual({ kind: "bytes", value: new Uint8Array(0) });
  });

  it.each([
    ["nothing", ""],
    ["bytes after the item", "0000"],
    ["a number cut short", "19"],
    ["a string longer than the data", "4401"],
    ["a list longer than the data", "83"],
    ["a list that claims a huge length", "9b00000000ffffffff"],
    ["a map longer than the data", "a201"],
    ["a map with a key and no value", "a101"],
    ["a list that never ends", "9f01"],
    ["a break with nothing to end", "ff"],
    ["a half-precision float", "f93c00"],
    ["a double", "fb3ff0000000000000"],
    ["undefined", "f7"],
    ["another simple value", "e0"],
    ["a reserved length", "1c"],
    ["a number of indefinite length", "1f"],
    ["a tag of indefinite length", "df00"],
    ["text that is not UTF-8", "62c328"],
    ["a text piece inside a byte string", "5f6161ff"],
    ["a string piece without a stated length", "5f5f4101ffff"],
  ])("refuses %s", (_, hex) => {
    expect(() => read(hex)).toThrow(CborError);
  });

  it("refuses data nested deeper than any transaction", () => {
    expect(() => read(`${"81".repeat(48)}00`)).not.toThrow();
    expect(() => read(`${"81".repeat(49)}00`)).toThrow(CborError);
  });

  it("turns bytes into lower-case hexadecimal and back, and refuses anything else", () => {
    expect(bytesToHex(Uint8Array.of(0, 15, 255))).toBe("000fff");
    expect(hexToBytes("000fff")).toEqual(Uint8Array.of(0, 15, 255));
    expect(hexToBytes("")).toEqual(new Uint8Array(0));
    for (const bad of ["0", "0g", "0F", " 00"]) expect(() => hexToBytes(bad)).toThrow(CborError);
  });
});

describe("addresses", () => {
  it("reads Bech32 to the bytes the wallet gives", () => {
    expect(bytesToHex(testAddressBytes(TEST_ADDRESS)!)).toBe(TEST_ADDRESS_HEX);
    expect(bytesToHex(testAddressBytes(SCRIPT_ADDRESS)!)).toBe(SCRIPT_ADDRESS_HEX);
    expect(bytesToHex(testAddressBytes(ENTERPRISE_ADDRESS)!)).toBe(`60${PAYMENT_KEY}`);
    expect(bytesToHex(bech32Decode(MAINNET_ADDRESS, "addr")!)).toBe(MAINNET_ADDRESS_HEX);
  });

  it("writes Bech32 that reads back, for every length", () => {
    expect(bech32Encode("addr_test", hexToBytes(TEST_ADDRESS_HEX))).toBe(TEST_ADDRESS);
    expect(bech32Encode("addr_test", hexToBytes(`60${PAYMENT_KEY}`))).toBe(ENTERPRISE_ADDRESS);
    expect(bech32Encode("addr", hexToBytes(MAINNET_ADDRESS_HEX))).toBe(MAINNET_ADDRESS);
    for (let length = 0; length < 12; length++) {
      const bytes = Uint8Array.from({ length }, (_, index) => 255 - index * 17);
      expect(bech32Decode(bech32Encode("x", bytes), "x")).toEqual(bytes);
    }
  });

  it("refuses a mainnet address, another prefix, capitals, and a wrong checksum", () => {
    expect(testAddressBytes(MAINNET_ADDRESS)).toBeUndefined();
    expect(bech32Decode(TEST_ADDRESS, "addr")).toBeUndefined();
    expect(testAddressBytes(TEST_ADDRESS.toUpperCase())).toBeUndefined();
    expect(testAddressBytes(`${TEST_ADDRESS.slice(0, -1)}q`)).toBeUndefined();
    expect(testAddressBytes(TEST_ADDRESS.replace("qzs6", "qzs7"))).toBeUndefined();
    expect(testAddressBytes("addr_test1")).toBeUndefined();
    expect(testAddressBytes("addr_test")).toBeUndefined();
    expect(testAddressBytes("")).toBeUndefined();
  });

  it("refuses Bech32 with bits left over that are not padding", () => {
    const letters = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    /** Bech32 for the prefix "x" from five-bit words as they are, with a true checksum. */
    const written = (words: number[]) => {
      const polymod = (values: number[]) => {
        let check = 1;
        for (const value of values) {
          const top = check >>> 25;
          check = ((check & 0x1ffffff) << 5) ^ value;
          [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((generator, bit) => {
            if ((top >>> bit) & 1) check ^= generator;
          });
        }
        return check;
      };
      const check = polymod([3, 0, 24, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
      const checksum = [0, 1, 2, 3, 4, 5].map((index) => (check >>> (5 * (5 - index))) & 31);
      return `x1${[...words, ...checksum].map((word) => letters[word]).join("")}`;
    };
    // One byte is two words: eight bits, then two bits of padding that must be zero.
    expect(written([31, 28])).toBe(bech32Encode("x", Uint8Array.of(0xff)));
    expect(bech32Decode(written([31, 28]), "x")).toEqual(Uint8Array.of(0xff));
    expect(bech32Decode(written([31, 29]), "x")).toBeUndefined();
    expect(bech32Decode(written([31, 30]), "x")).toBeUndefined();
    // A third word is five bits that belong to no byte, zero or not.
    expect(bech32Decode(written([31, 28, 0]), "x")).toBeUndefined();
    // And a checksum that does not fit is refused whatever the words are.
    expect(bech32Decode(`${written([31, 28]).slice(0, -1)}q`, "x")).toBeUndefined();
  });

  it("names who can spend from an address", () => {
    const part = (hex: string) => paymentPartOf(hexToBytes(hex));
    expect(part(TEST_ADDRESS_HEX)).toEqual({ network: 0, kind: "key", hash: PAYMENT_KEY });
    expect(part(MAINNET_ADDRESS_HEX)).toEqual({ network: 1, kind: "key", hash: PAYMENT_KEY });
    expect(part(SCRIPT_ADDRESS_HEX)).toEqual({ network: 0, kind: "script", hash: SCRIPT_HASH });
    expect(part(`20${PAYMENT_KEY}${STAKE_KEY}`)).toEqual({ network: 0, kind: "key", hash: PAYMENT_KEY });
    expect(part(`30${SCRIPT_HASH}${STAKE_KEY}`)).toEqual({ network: 0, kind: "script", hash: SCRIPT_HASH });
    expect(part(`40${PAYMENT_KEY}010203`)).toEqual({ network: 0, kind: "key", hash: PAYMENT_KEY });
    expect(part(`50${SCRIPT_HASH}01`)).toEqual({ network: 0, kind: "script", hash: SCRIPT_HASH });
    expect(part(`60${PAYMENT_KEY}`)).toEqual({ network: 0, kind: "key", hash: PAYMENT_KEY });
    expect(part(`70${SCRIPT_HASH}`)).toEqual({ network: 0, kind: "script", hash: SCRIPT_HASH });
  });

  it("names nobody for a Byron address, a stake address, or bytes of the wrong length", () => {
    const part = (hex: string) => paymentPartOf(hexToBytes(hex));
    expect(part("")).toBeUndefined();
    expect(part(`82${PAYMENT_KEY}`)).toBeUndefined();
    expect(part(`e0${STAKE_KEY}`)).toBeUndefined();
    expect(part(`f0${STAKE_KEY}`)).toBeUndefined();
    expect(part(`00${PAYMENT_KEY}`)).toBeUndefined();
    expect(part(`00${PAYMENT_KEY}${STAKE_KEY}00`)).toBeUndefined();
    expect(part(`60${PAYMENT_KEY}00`)).toBeUndefined();
    expect(part(`60${PAYMENT_KEY.slice(2)}`)).toBeUndefined();
    expect(part(`40${PAYMENT_KEY}`)).toBeUndefined();
    expect(part(`40${PAYMENT_KEY}${"01".repeat(32)}`)).toBeUndefined();
  });
});

describe("the transaction reader", () => {
  it("reads what a Buy spends, pays and promises", () => {
    const body = decodeTransaction(f.buyTx());
    expect(body.parts).toEqual([0, 1, 2, 3, 11, 13, 14, 16, 17, 18]);
    expect(body.inputs).toEqual([f.TITLE_UTXO, { txHash: "c5".repeat(32), index: 0 }]);
    expect(body.fee).toBe(412_345n);
    expect(body.validUntil).toBe(BigInt(preprodSlotAt(f.VALID_UNTIL)));
    expect(body.networkId).toBeUndefined();
    expect(body.collateral).toEqual([{ txHash: "c5".repeat(32), index: 2 }]);
    expect(body.totalCollateral).toBe(620_000n);
    expect(body.collateralReturn).toMatchObject({ lovelace: 4_380_000n, assets: [], scriptRef: false });
    expect(body.mint).toEqual([]);
    expect(body.outputs.map((output) => output.address)).toEqual([
      f.TITLE_ADDRESS_HEX,
      f.LENDER_ADDRESS_HEX,
      f.SELLER_ADDRESS_HEX,
      TEST_ADDRESS_HEX,
    ]);
    expect(body.outputs[f.AT.lender]).toEqual({
      address: f.LENDER_ADDRESS_HEX,
      lovelace: 1_400_000n,
      assets: [{ ...f.DEPOSIT, quantity: 35_000n }],
      datum: { kind: "none" },
      scriptRef: false,
    });
    expect(body.outputs[f.AT.title]?.datum.kind).toBe("inline");
  });

  it("reads what is minted and what is burned", () => {
    const tx = f.buyTx((body) => {
      body.mint = [
        { ...f.DEPOSIT, quantity: 5n },
        { policyId: f.TITLE_POLICY, assetName: f.TITLE_ID, quantity: -1n },
      ];
    });
    expect(decodeTransaction(tx).mint).toEqual([
      { ...f.DEPOSIT, quantity: 5n },
      { policyId: f.TITLE_POLICY, assetName: f.TITLE_ID, quantity: -1n },
    ]);
  });

  /** A transaction whose body is exactly these parts. */
  const txOf = (parts: [number, Uint8Array][]) =>
    bytesToHex(
      cbor.array([
        cbor.map(parts.map(([key, bytes]) => [cbor.uint(key), bytes])),
        cbor.map([]),
        cbor.bool(true),
        cbor.null(),
      ]),
    );
  const anInput = cbor.array([cbor.bytes("ab".repeat(32)), cbor.uint(3)]);
  const anAddress = cbor.bytes(TEST_ADDRESS_HEX);
  const minimal = (outputs: Uint8Array[], inputs = cbor.array([anInput])): [number, Uint8Array][] => [
    [0, inputs],
    [1, cbor.array(outputs)],
    [2, cbor.uint(1)],
  ];

  it("reads the older forms: a plain list of inputs, and an output as a list", () => {
    const tx = txOf(
      minimal([
        cbor.array([anAddress, cbor.uint(5)]),
        cbor.array([anAddress, cbor.uint(6), cbor.bytes("cd".repeat(32))]),
      ]),
    );
    const body = decodeTransaction(tx);
    expect(body.inputs).toEqual([{ txHash: "ab".repeat(32), index: 3 }]);
    expect(body.outputs).toEqual([
      { address: TEST_ADDRESS_HEX, lovelace: 5n, assets: [], datum: { kind: "none" }, scriptRef: false },
      {
        address: TEST_ADDRESS_HEX,
        lovelace: 6n,
        assets: [],
        datum: { kind: "hash", hash: "cd".repeat(32) },
        scriptRef: false,
      },
    ]);
    expect(body.validUntil).toBeUndefined();
    expect(body.collateral).toEqual([]);
    expect(body.collateralReturn).toBeUndefined();
    expect(body.totalCollateral).toBeUndefined();
  });

  it("reads a datum given by its hash in the newer output form", () => {
    const output = cbor.map([
      [cbor.uint(0), anAddress],
      [cbor.uint(1), cbor.uint(5)],
      [cbor.uint(2), cbor.array([cbor.uint(0), cbor.bytes("cd".repeat(32))])],
    ]);
    expect(decodeTransaction(txOf(minimal([output]))).outputs[0]?.datum).toEqual({
      kind: "hash",
      hash: "cd".repeat(32),
    });
  });

  const policy = cbor.bytes("2b".repeat(28));
  const tokens = (inner: Uint8Array) => cbor.array([anAddress, cbor.array([cbor.uint(5), inner])]);
  const name = cbor.bytes("7455");
  const outputWith = (key: number, item: Uint8Array) =>
    cbor.map([
      [cbor.uint(0), anAddress],
      [cbor.uint(1), cbor.uint(5)],
      [cbor.uint(key), item],
    ]);

  it.each<[string, string]>([
    ["three parts instead of four", bytesToHex(cbor.array([cbor.map([]), cbor.map([]), cbor.bool(true)]))],
    [
      "five parts",
      bytesToHex(cbor.array([cbor.map([]), cbor.map([]), cbor.bool(true), cbor.null(), cbor.null()])),
    ],
    [
      "a body that is not a map",
      bytesToHex(cbor.array([cbor.uint(1), cbor.map([]), cbor.bool(true), cbor.null()])),
    ],
    ["a map instead of a transaction", bytesToHex(cbor.map([]))],
    ["no inputs", txOf(minimal([]).filter(([key]) => key !== 0))],
    ["no outputs", txOf(minimal([]).filter(([key]) => key !== 1))],
    ["no fee", txOf(minimal([]).filter(([key]) => key !== 2))],
    ["a fee below zero", txOf([...minimal([]).slice(0, 2), [2, cbor.nint(-1)]])],
    [
      "a part named by text",
      bytesToHex(
        cbor.array([
          cbor.map([[cbor.text("fee"), cbor.uint(1)]]),
          cbor.map([]),
          cbor.bool(true),
          cbor.null(),
        ]),
      ),
    ],
    ["an input without an index", txOf(minimal([], cbor.array([cbor.array([cbor.bytes("ab".repeat(32))])])))],
    [
      "an input with three parts",
      txOf(minimal([], cbor.array([cbor.array([cbor.bytes("ab".repeat(32)), cbor.uint(0), cbor.uint(0)])]))),
    ],
    [
      "an input whose transaction is not 32 bytes",
      txOf(minimal([], cbor.array([cbor.array([cbor.bytes("ab".repeat(31)), cbor.uint(0)])]))),
    ],
    [
      "an input index too large to count",
      txOf(minimal([], cbor.array([cbor.array([cbor.bytes("ab".repeat(32)), cbor.uint(2n ** 60n)])]))),
    ],
    ["inputs under another tag", txOf(minimal([], cbor.tag(259, cbor.array([anInput]))))],
    [
      "an output with four parts",
      txOf(minimal([cbor.array([anAddress, cbor.uint(5), cbor.bytes("cd".repeat(32)), cbor.uint(1)])])),
    ],
    ["an output with an address alone", txOf(minimal([cbor.array([anAddress])]))],
    ["an output whose address is text", txOf(minimal([cbor.array([cbor.text("addr"), cbor.uint(5)])]))],
    ["an output with an unknown part", txOf(minimal([outputWith(4, cbor.uint(1))]))],
    ["an output that names a part twice", txOf(minimal([outputWith(1, cbor.uint(9))]))],
    [
      "a value of three parts",
      txOf(minimal([cbor.array([anAddress, cbor.array([cbor.uint(5), cbor.map([]), cbor.uint(1)])])])),
    ],
    ["a value whose ADA is below zero", txOf(minimal([cbor.array([anAddress, cbor.nint(-5)])]))],
    [
      "a token quantity below zero in an output",
      txOf(minimal([tokens(cbor.map([[policy, cbor.map([[name, cbor.nint(-1)]])]]))])),
    ],
    [
      "a policy that is not 28 bytes",
      txOf(minimal([tokens(cbor.map([[cbor.bytes("2b".repeat(27)), cbor.map([[name, cbor.uint(1)]])]]))])),
    ],
    [
      "a token name longer than 32 bytes",
      txOf(minimal([tokens(cbor.map([[policy, cbor.map([[cbor.bytes("74".repeat(33)), cbor.uint(1)]])]]))])),
    ],
    [
      "the same policy twice",
      txOf(
        minimal([
          tokens(
            cbor.map([
              [policy, cbor.map([[name, cbor.uint(1)]])],
              [policy, cbor.map([[name, cbor.uint(2)]])],
            ]),
          ),
        ]),
      ),
    ],
    [
      "the same token twice",
      txOf(
        minimal([
          tokens(
            cbor.map([
              [
                policy,
                cbor.map([
                  [name, cbor.uint(1)],
                  [name, cbor.uint(2)],
                ]),
              ],
            ]),
          ),
        ]),
      ),
    ],
    ["a policy named by text", txOf(minimal([tokens(cbor.map([[cbor.text("p"), cbor.map([])]]))]))],
    [
      "a datum of an unknown kind",
      txOf(minimal([outputWith(2, cbor.array([cbor.uint(2), cbor.bytes("cd".repeat(32))]))])),
    ],
    ["a datum with one part", txOf(minimal([outputWith(2, cbor.array([cbor.uint(0)]))]))],
    [
      "a datum hash that is not 32 bytes",
      txOf(minimal([outputWith(2, cbor.array([cbor.uint(0), cbor.bytes("cd".repeat(31))]))])),
    ],
    [
      "an inline datum without its tag",
      txOf(minimal([outputWith(2, cbor.array([cbor.uint(1), cbor.bytes("00")]))])),
    ],
    [
      "an inline datum under another tag",
      txOf(minimal([outputWith(2, cbor.array([cbor.uint(1), cbor.tag(25, cbor.bytes("00"))]))])),
    ],
    [
      "an inline datum that is not CBOR",
      txOf(minimal([outputWith(2, cbor.array([cbor.uint(1), cbor.tag(24, cbor.bytes("9f"))]))])),
    ],
  ])("refuses %s", (_, tx) => {
    expect(() => decodeTransaction(tx)).toThrow(CborError);
  });

  it("writes a transaction that reads back to what was written", () => {
    const written = f.buyBody();
    const body = decodeTransaction(encodeTransaction(written));
    expect(body.outputs.map((output) => output.lovelace)).toEqual(written.outputs.map((o) => o.lovelace));
    expect(body.outputs.map((output) => output.assets)).toEqual(written.outputs.map((o) => o.assets ?? []));
    const scripted = f.buyTx((b) => (b.outputs[0]!.scriptRef = true));
    expect(decodeTransaction(scripted).outputs.map((output) => output.scriptRef)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("Plutus data", () => {
  const json = (bytes: Uint8Array) => plutusJson(decodeCbor(bytes));

  it("reads every state of a title back to what was written", () => {
    const states = [
      f.boughtDatum(),
      f.listedDatum(),
      f.listedFor(48_500, 0, null),
      f.listedDatum({ status: { kind: "Pledged", pledge: f.PLEDGE } }),
      f.listedDatum({
        status: {
          kind: "Listed",
          pledge: null,
          terms: {
            buyer: PAYMENT_KEY,
            expiresAt: f.EXPIRES_AT,
            settlement: { kind: "BankConfirmed", buyerBank: "cc".repeat(28), termsHash: "dd".repeat(32) },
          },
        },
      }),
    ];
    for (const state of states) expect(decodeTitleDatum(json(encodeTitleDatum(state)))).toEqual(state);
  });

  it("reads numbers, bytes, lists and maps in the form Koios gives", () => {
    expect(json(plutus.int(7))).toEqual({ int: 7 });
    expect(json(plutus.int(-7))).toEqual({ int: -7 });
    expect(json(plutus.bytes("ca00"))).toEqual({ bytes: "ca00" });
    expect(json(cbor.array([plutus.int(1), plutus.bytes("")]))).toEqual({
      list: [{ int: 1 }, { bytes: "" }],
    });
    expect(json(cbor.map([[plutus.bytes("aa"), plutus.int(2)]]))).toEqual({
      map: [{ k: { bytes: "aa" }, v: { int: 2 } }],
    });
  });

  it("reads constructors under each of their three tags", () => {
    expect(json(plutus.constr(0, []))).toEqual({ constructor: 0, fields: [] });
    expect(json(plutus.constr(6, [plutus.int(1)]))).toEqual({ constructor: 6, fields: [{ int: 1 }] });
    expect(json(cbor.tag(1280, cbor.array([])))).toEqual({ constructor: 7, fields: [] });
    expect(json(cbor.tag(1400, cbor.array([plutus.int(1)])))).toEqual({
      constructor: 127,
      fields: [{ int: 1 }],
    });
    expect(json(cbor.tag(102, cbor.array([cbor.uint(200), cbor.array([plutus.int(1)])])))).toEqual({
      constructor: 200,
      fields: [{ int: 1 }],
    });
  });

  it("reads large numbers written as bytes, as long as JavaScript holds them exactly", () => {
    expect(json(cbor.tag(2, cbor.bytes("0100")))).toEqual({ int: 256 });
    expect(json(cbor.tag(3, cbor.bytes("ff")))).toEqual({ int: -256 });
    expect(json(cbor.uint(BigInt(Number.MAX_SAFE_INTEGER)))).toEqual({ int: Number.MAX_SAFE_INTEGER });
    expect(json(cbor.nint(-BigInt(Number.MAX_SAFE_INTEGER)))).toEqual({ int: -Number.MAX_SAFE_INTEGER });
  });

  it.each<[string, Uint8Array]>([
    ["a number too large to hold exactly", cbor.uint(BigInt(Number.MAX_SAFE_INTEGER) + 1n)],
    ["a number too far below zero", cbor.nint(-BigInt(Number.MAX_SAFE_INTEGER) - 1n)],
    ["a large number written as bytes", cbor.tag(2, cbor.bytes("ff".repeat(8)))],
    ["text", cbor.text("holder")],
    ["true", cbor.bool(true)],
    ["null", cbor.null()],
    ["an unknown tag", cbor.tag(120, cbor.array([]))],
    ["the tag after the last constructor", cbor.tag(128, cbor.array([]))],
    ["the tag before the second range", cbor.tag(1279, cbor.array([]))],
    ["the tag after the second range", cbor.tag(1401, cbor.array([]))],
    ["a constructor whose fields are not a list", cbor.tag(121, cbor.uint(1))],
    ["a large number that is not bytes", cbor.tag(2, cbor.uint(1))],
    ["a general constructor without its number", cbor.tag(102, cbor.array([cbor.array([])]))],
    [
      "a general constructor whose number is bytes",
      cbor.tag(102, cbor.array([cbor.bytes("01"), cbor.array([])])),
    ],
    [
      "a general constructor whose fields are not a list",
      cbor.tag(102, cbor.array([cbor.uint(1), cbor.uint(1)])),
    ],
    ["a general constructor that is not a list", cbor.tag(102, cbor.uint(1))],
    ["an unknown value inside a list", cbor.array([cbor.text("x")])],
  ])("refuses %s", (_, bytes) => {
    expect(() => json(bytes)).toThrow(DatumError);
  });
});

describe("slots on Preprod", () => {
  it("counts seconds from the day Preprod's slots became one second long", () => {
    expect(preprodSlotStart(86_400n)).toBe(Date.parse("2022-06-21T00:00:00.000Z"));
    expect(preprodSlotStart(86_401n)).toBe(Date.parse("2022-06-21T00:00:01.000Z"));
    expect(preprodSlotAt(Date.parse("2022-06-21T00:00:00.000Z"))).toBe(86_400);
    expect(preprodSlotAt(Date.parse("2022-06-21T00:00:01.999Z"))).toBe(86_401);
    expect(preprodSlotStart(BigInt(preprodSlotAt(f.NOW)))).toBe(f.NOW);
  });

  it("gives no time for a slot before that day, or one beyond any date", () => {
    expect(preprodSlotStart(86_399n)).toBeUndefined();
    expect(preprodSlotStart(0n)).toBeUndefined();
    expect(preprodSlotStart(1_000_000_000_000n)).toBeDefined();
    expect(preprodSlotStart(1_000_000_000_001n)).toBeUndefined();
  });

  it("agrees with the figures Mesh has for Preprod", async () => {
    const { SLOT_CONFIG_NETWORK } = await import("@meshsdk/core");
    const { zeroTime, zeroSlot, slotLength } = SLOT_CONFIG_NETWORK.preprod;
    expect(slotLength).toBe(1000);
    expect(preprodSlotStart(BigInt(zeroSlot))).toBe(zeroTime);
    expect(preprodSlotStart(BigInt(zeroSlot + 1_000_000))).toBe(zeroTime + 1_000_000 * slotLength);
  });
});

it("joins byte strings in order", () => {
  expect(join(Uint8Array.of(1), new Uint8Array(0), Uint8Array.of(2, 3))).toEqual(Uint8Array.of(1, 2, 3));
});
