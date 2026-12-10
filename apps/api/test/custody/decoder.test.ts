import { blake2b256, hex } from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { addressToHex, describeAddress, enterpriseScriptAddressHex } from "../../src/custody/address.js";
import { CborError, readCbor } from "../../src/custody/cbor.js";
import { preprodSlotClock, realDatumCodec } from "../../src/custody/ports.js";
import { decodeTransaction, TxDecodeError } from "../../src/custody/tx-decoder.js";
import {
  buildTx,
  cbor,
  COLLATERAL_REF,
  HOLDER,
  NEW_HOLDER,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  TITLE_ADDRESS,
  TITLE_POLICY,
  TITLE_REF,
  titleToken,
  toBech32,
  transferParts,
  txBody,
} from "./tx.js";

const bytes = (hexText: string) => Buffer.from(hexText, "hex");

describe("the CBOR reader", () => {
  it("reads integers, strings, arrays, maps and tags, with where each item is", () => {
    const item = readCbor(bytes("a2011864624869820102"));
    expect(item).toMatchObject({ kind: "map", start: 0, end: 10 });
    if (item.kind !== "map") throw new Error("not a map");
    expect(item.entries.map(([key, value]) => [key.kind, value.kind, value.start, value.end])).toEqual([
      ["uint", "uint", 2, 4],
      ["text", "array", 7, 10],
    ]);
    expect(readCbor(bytes("3903e7"))).toMatchObject({ kind: "nint", value: -1000n });
    expect(readCbor(bytes("d81842ffee"))).toMatchObject({ kind: "tag", tag: 24n, item: { kind: "bytes" } });
    // Indefinite lengths, as the ledger accepts them.
    expect(readCbor(bytes("9f0102ff"))).toMatchObject({
      kind: "array",
      items: [{ value: 1n }, { value: 2n }],
    });
    expect(readCbor(bytes("5f42010243030405ff"))).toMatchObject({
      kind: "bytes",
      value: Uint8Array.from([1, 2, 3, 4, 5]),
    });
    expect(readCbor(bytes("bf0102ff"))).toMatchObject({ kind: "map" });
  });

  it("refuses what is not one whole, plain item", () => {
    for (const input of [
      "", // ends before it starts
      "0101", // bytes left over
      "8201", // an array that ends early
      "5803ff", // a string that ends early
      "fb3ff0000000000000", // a float
      "f7", // undefined
      "ff", // a break with nothing to end
      "1c", // a reserved encoding
      "1f", // an integer of indefinite length
      "5f6161ff", // a text chunk in a byte string
      "5b7fffffffffffffff", // a length far beyond the input
      "62c328", // text that is not UTF-8
      `${"81".repeat(40)}00`, // nested too deeply
    ])
      expect(() => readCbor(bytes(input)), input).toThrow(CborError);
    expect(() => readCbor(bytes("9f9f9f"))).toThrow(/ends in the middle/);
  });
});

describe("the transaction reader", () => {
  it("reads every field the policy looks at, from the bytes", () => {
    const parts = transferParts();
    parts.mint = [{ policyId: TITLE_POLICY, assetName: "c2".repeat(32), quantity: -1n }];
    parts.validFrom = 100n;
    parts.networkId = 0;
    parts.referenceInputs = [{ txHash: "ee".repeat(32), outputIndex: 7 }];
    parts.collateralReturn = { address: SPONSOR_ADDRESS, lovelace: 4_000_000n };
    const tx = decodeTransaction(buildTx(parts));
    expect(tx).toMatchObject({
      inputs: [TITLE_REF, SPONSOR_REF],
      collateralInputs: [COLLATERAL_REF],
      referenceInputs: [{ txHash: "ee".repeat(32), outputIndex: 7 }],
      fee: 200_000n,
      validFromSlot: 100n,
      mint: [{ policyId: TITLE_POLICY, assetName: "c2".repeat(32), quantity: -1n }],
      requiredSigners: [HOLDER],
      networkId: 0,
      withdrawals: 0,
      certificates: 0,
      votingProcedures: 0,
      proposalProcedures: 0,
      auxiliaryData: false,
      treasury: false,
      unknownBodyFields: [],
      scriptDataHash: "5d".repeat(32),
      isValid: true,
      collateralReturn: { address: SPONSOR_ADDRESS, lovelace: 4_000_000n, assets: [] },
    });
    expect(tx.outputs[0]).toEqual({
      address: TITLE_ADDRESS,
      lovelace: 2_000_000n,
      assets: [titleToken],
      datum: { kind: "inline", cbor: parts.outputs[0]?.inlineDatum },
      hasScriptRef: false,
    });
    expect(tx.redeemers).toEqual([
      {
        purpose: "spend",
        index: 0,
        dataCbor: realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER }),
      },
    ]);
  });

  it("hashes the body's own bytes, whatever form they are written in", () => {
    const parts = transferParts();
    const tx = buildTx(parts);
    expect(decodeTransaction(tx).bodyHash).toBe(hex(blake2b256(bytes(txBody(parts)))));
    // The same fields, the inputs as a plain array without the set tag: other bytes, another hash.
    const plain = tx.replace("00d9010282", "0082");
    expect(plain).not.toBe(tx);
    const decoded = decodeTransaction(plain);
    expect(decoded.inputs).toEqual(decodeTransaction(tx).inputs);
    expect(decoded.bodyHash).not.toBe(decodeTransaction(tx).bodyHash);
    expect(decoded.bodyHash).toBe(hex(blake2b256(bytes(txBody(parts).replace("00d9010282", "0082")))));
  });

  it("reads outputs in the older array form, and redeemers in the older list form", () => {
    const parts = transferParts();
    parts.outputs[1] = { address: SPONSOR_ADDRESS, lovelace: 5n, legacy: true, datumHash: "dd".repeat(32) };
    const tx = decodeTransaction(buildTx(parts));
    expect(tx.outputs[1]).toEqual({
      address: SPONSOR_ADDRESS,
      lovelace: 5n,
      assets: [],
      datum: { kind: "hash", hash: "dd".repeat(32) },
      hasScriptRef: false,
    });

    const data = realDatumCodec.encodeTitleAction({ kind: "Surrender" });
    const list = cbor.array([
      cbor.array([cbor.uint(0), cbor.uint(3), data, cbor.array([cbor.uint(1), cbor.uint(2)])]),
    ]);
    const legacy = buildTx({ ...transferParts(), redeemers: undefined, extraWitnesses: [[5, list]] });
    expect(decodeTransaction(legacy).redeemers).toEqual([{ purpose: "spend", index: 3, dataCbor: data }]);
  });

  it("reports a field it does not know, and counts an empty field as present", () => {
    const tx = decodeTransaction(
      buildTx({
        ...transferParts(),
        extraBody: [
          [23, cbor.uint(1)],
          [6, cbor.array([])],
          [4, cbor.array([])],
          [22, cbor.uint(5)],
        ],
      }),
    );
    expect(tx.unknownBodyFields).toEqual([6, 23]);
    expect(tx.certificates).toBe(1);
    expect(tx.treasury).toBe(true);
  });

  it("refuses a transaction it cannot read exactly", () => {
    const good = buildTx(transferParts());
    const body = txBody(transferParts());
    const wrap = (bodyCbor: string, witnesses = cbor.map([]), valid = cbor.true, aux = cbor.null) =>
      cbor.array([bodyCbor, witnesses, valid, aux]);
    const bodyWith = (entries: [number, string][]) =>
      wrap(cbor.map(entries.map(([key, item]): [string, string] => [cbor.uint(key), item])));
    const base: [number, string][] = [
      [0, cbor.array([cbor.array([cbor.bytes("d1".repeat(32)), cbor.uint(0)])])],
      [1, cbor.array([])],
      [2, cbor.uint(1)],
    ];
    expect(() => decodeTransaction(bodyWith(base))).not.toThrow();

    const hostile: [string, string][] = [
      ["not hexadecimal", "xyz"],
      ["upper case", good.toUpperCase()],
      ["an odd number of digits", good.slice(0, -1)],
      ["cut short", good.slice(0, -2)],
      ["bytes after the end", `${good}00`],
      ["three elements", cbor.array([body, cbor.map([]), cbor.true])],
      ["five elements", cbor.array([body, cbor.map([]), cbor.true, cbor.null, cbor.null])],
      ["a body that is not a map", wrap(cbor.array([]))],
      ["is_valid that is not a boolean", wrap(body, cbor.map([]), cbor.uint(1))],
      ["a field twice", bodyWith([...base, [2, cbor.uint(2)]])],
      ["the inputs twice", bodyWith([...base, [0, cbor.array([])]])],
      ["no inputs", bodyWith(base.slice(1))],
      ["no outputs", bodyWith([base[0]!, base[2]!])],
      ["no fee", bodyWith(base.slice(0, 2))],
      ["a negative fee", bodyWith([base[0]!, base[1]!, [2, cbor.int(-1n)]])],
      ["a text key", wrap(cbor.map([["6130", cbor.uint(0)]]))],
      [
        "an input hash of 31 bytes",
        bodyWith([
          [0, cbor.array([cbor.array([cbor.bytes("d1".repeat(31)), cbor.uint(0)])])],
          base[1]!,
          base[2]!,
        ]),
      ],
      [
        "an input with three parts",
        bodyWith([
          [0, cbor.array([cbor.array([cbor.bytes("d1".repeat(32)), cbor.uint(0), cbor.uint(0)])])],
          base[1]!,
          base[2]!,
        ]),
      ],
      [
        "an input index that is too large",
        bodyWith([
          [0, cbor.array([cbor.array([cbor.bytes("d1".repeat(32)), cbor.uint(2n ** 40n)])])],
          base[1]!,
          base[2]!,
        ]),
      ],
      ["inputs under an unknown tag", bodyWith([[0, cbor.tag(259, cbor.array([]))], base[1]!, base[2]!])],
      ["a signer of 27 bytes", bodyWith([...base, [14, cbor.array([cbor.bytes("aa".repeat(27))])]])],
      ["a signer twice", bodyWith([...base, [14, cbor.array([cbor.bytes(HOLDER), cbor.bytes(HOLDER)])]])],
      [
        "a policy ID of 27 bytes",
        bodyWith([
          ...base,
          [9, cbor.map([[cbor.bytes("aa".repeat(27)), cbor.map([[cbor.bytes("00"), cbor.uint(1)]])]])],
        ]),
      ],
      [
        "a minted quantity of zero",
        bodyWith([
          ...base,
          [9, cbor.map([[cbor.bytes(TITLE_POLICY), cbor.map([[cbor.bytes("00"), cbor.uint(0)]])]])],
        ]),
      ],
      [
        "an asset named twice",
        bodyWith([
          ...base,
          [
            9,
            cbor.map([
              [
                cbor.bytes(TITLE_POLICY),
                cbor.map([
                  [cbor.bytes("00"), cbor.uint(1)],
                  [cbor.bytes("00"), cbor.uint(1)],
                ]),
              ],
            ]),
          ],
        ]),
      ],
      [
        "an asset name of 33 bytes",
        bodyWith([
          ...base,
          [
            9,
            cbor.map([[cbor.bytes(TITLE_POLICY), cbor.map([[cbor.bytes("00".repeat(33)), cbor.uint(1)]])]]),
          ],
        ]),
      ],
      [
        "an output with an unknown field",
        bodyWith([
          base[0]!,
          [
            1,
            cbor.array([
              cbor.map([
                [cbor.uint(0), cbor.bytes(SPONSOR_ADDRESS)],
                [cbor.uint(1), cbor.uint(1)],
                [cbor.uint(4), cbor.uint(1)],
              ]),
            ]),
          ],
          base[2]!,
        ]),
      ],
      [
        "an output with no value",
        bodyWith([
          base[0]!,
          [1, cbor.array([cbor.map([[cbor.uint(0), cbor.bytes(SPONSOR_ADDRESS)]])])],
          base[2]!,
        ]),
      ],
      [
        "a negative quantity in an output",
        bodyWith([
          base[0]!,
          [
            1,
            cbor.array([
              cbor.map([
                [cbor.uint(0), cbor.bytes(SPONSOR_ADDRESS)],
                [
                  cbor.uint(1),
                  cbor.array([
                    cbor.uint(1),
                    cbor.map([[cbor.bytes(TITLE_POLICY), cbor.map([[cbor.bytes("00"), cbor.int(-1n)]])]]),
                  ]),
                ],
              ]),
            ]),
          ],
          base[2]!,
        ]),
      ],
      [
        "an inline datum without tag 24",
        bodyWith([
          base[0]!,
          [
            1,
            cbor.array([
              cbor.map([
                [cbor.uint(0), cbor.bytes(SPONSOR_ADDRESS)],
                [cbor.uint(1), cbor.uint(1)],
                [cbor.uint(2), cbor.array([cbor.uint(1), cbor.bytes("00")])],
              ]),
            ]),
          ],
          base[2]!,
        ]),
      ],
      [
        "a datum of an unknown kind",
        bodyWith([
          base[0]!,
          [
            1,
            cbor.array([
              cbor.map([
                [cbor.uint(0), cbor.bytes(SPONSOR_ADDRESS)],
                [cbor.uint(1), cbor.uint(1)],
                [cbor.uint(2), cbor.array([cbor.uint(2), cbor.bytes("00")])],
              ]),
            ]),
          ],
          base[2]!,
        ]),
      ],
      ["a script data hash of 31 bytes", bodyWith([...base, [11, cbor.bytes("5d".repeat(31))]])],
      ["a witness set with an unknown field", wrap(body, cbor.map([[cbor.uint(8), cbor.uint(0)]]))],
      [
        "a redeemer with an unknown tag",
        wrap(
          body,
          cbor.map([
            [
              cbor.uint(5),
              cbor.map([
                [cbor.array([cbor.uint(6), cbor.uint(0)]), cbor.array([cbor.uint(0), cbor.array([])])],
              ]),
            ],
          ]),
        ),
      ],
      ["a float in the body", bodyWith([...base, [3, "fb3ff0000000000000"]])],
    ];
    for (const [what, tx] of hostile) expect(() => decodeTransaction(tx), what).toThrow(TxDecodeError);
    // Far larger than any transaction: refused before it is read.
    expect(() => decodeTransaction("00".repeat(70_000))).toThrow(/too large/);
  });
});

describe("addresses", () => {
  it("reads a bech32 test address to its bytes, checksum verified", () => {
    // From deployments/preprod.json: the always-fail script's enterprise address and its script hash.
    const address = "addr_test1wq5gl6nh5rm8f3sgp2ka3mfu5skdt2fqhu0spsxnucesdeqxrttf6";
    const scriptHash = "288fea77a0f674c6080aadd8ed3ca42cd5a920bf1f00c0d3e63306e4";
    expect(addressToHex(address)).toBe(`70${scriptHash}`);
    expect(enterpriseScriptAddressHex(scriptHash)).toBe(`70${scriptHash}`);
    expect(toBech32(`70${scriptHash}`)).toBe(address);
    expect(addressToHex(toBech32(SPONSOR_ADDRESS))).toBe(SPONSOR_ADDRESS);
  });

  it("refuses a mainnet address, a wrong checksum and anything that is not an address", () => {
    const address = toBech32(SPONSOR_ADDRESS);
    const last = address.at(-1) === "q" ? "p" : "q";
    for (const text of [
      `${address.slice(0, -1)}${last}`,
      address.toUpperCase(),
      toBech32(`61${"5f".repeat(28)}`, "addr"),
      // A test-network header under the mainnet prefix.
      toBech32(SPONSOR_ADDRESS, "addr"),
      // A mainnet header under the test prefix.
      toBech32(`61${"5f".repeat(28)}`),
      toBech32(SPONSOR_ADDRESS, "stake_test"),
      toBech32(`60${"5f".repeat(27)}`),
      "addr_test1",
      "",
      "addr_test1b",
    ])
      expect(() => addressToHex(text), text).toThrow();
  });

  it("says whose an address is and which network it is for", () => {
    expect(describeAddress(SPONSOR_ADDRESS)).toEqual({
      networkId: 0,
      payment: { kind: "key", hash: "5f".repeat(28) },
      enterprise: true,
    });
    expect(describeAddress(TITLE_ADDRESS)).toEqual({
      networkId: 0,
      payment: { kind: "script", hash: TITLE_POLICY },
      enterprise: true,
    });
    expect(describeAddress(`10${TITLE_POLICY}${"88".repeat(28)}`)).toEqual({
      networkId: 0,
      payment: { kind: "script", hash: TITLE_POLICY },
      enterprise: false,
    });
    expect(describeAddress(`01${HOLDER}${"88".repeat(28)}`)).toMatchObject({
      networkId: 1,
      payment: { kind: "key", hash: HOLDER },
    });
    // Byron, reward addresses, wrong lengths, not hexadecimal.
    for (const other of ["82d818582183581c", `e0${HOLDER}`, `60${"5f".repeat(27)}`, `00${HOLDER}`, "zz", ""])
      expect(describeAddress(other), other).toBeUndefined();
  });
});

describe("the real codecs and clock behind the ports", () => {
  it("place a slot on Preprod's clock, and refuse one it never had", () => {
    expect(preprodSlotClock.slotToMs(86_400n)).toBe(1_655_769_600_000n);
    expect(preprodSlotClock.slotToMs(86_401n)).toBe(1_655_769_601_000n);
    expect(() => preprodSlotClock.slotToMs(1n)).toThrow();
    expect(() => preprodSlotClock.slotToMs(2n ** 60n)).toThrow();
  });

  it("give a redeemer back in one canonical form, and refuse an unknown one", () => {
    const transfer = realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER });
    expect(realDatumCodec.canonicalTitleAction(`d87981${cbor.bytes(NEW_HOLDER)}`)).toBe(transfer);
    expect(() => realDatumCodec.canonicalTitleAction("d9050280")).toThrow();
    expect(() => realDatumCodec.canonicalTitleAction("00")).toThrow();
    expect(() => realDatumCodec.canonicalTitleMint("d87b80")).toThrow();
    expect(realDatumCodec.canonicalTitleMint("d87a80")).toBe(
      realDatumCodec.encodeTitleMint({ kind: "Retire" }),
    );
  });
});
