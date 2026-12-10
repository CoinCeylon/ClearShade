import { assocMap, byteString, conStr, conStr0, core, integer, list as meshList } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  bytes,
  constr,
  DatumDecodeError,
  DatumEncodeError,
  decodeOutputReference,
  decodePledge,
  decodeRegistryAction,
  decodeRegistryDatum,
  decodeRegistryMint,
  decodeSaleTerms,
  decodeSettlement,
  decodeTitleAction,
  decodeTitleDatum,
  decodeTitleMint,
  decodeTitleStatus,
  encodeOutputReference,
  encodePledge,
  encodeRegistryAction,
  encodeRegistryDatum,
  encodeRegistryMint,
  encodeSaleTerms,
  encodeSettlement,
  encodeTitleAction,
  encodeTitleDatum,
  encodeTitleMint,
  encodeTitleStatus,
  fromCbor,
  int,
  list,
  map,
  PlutusCborError,
  PlutusJsonError,
  TITLE_ACTIONS,
  titleAssetName,
  toCbor,
  tryDecode,
  type OutputReference,
  type Pledge,
  type PlutusJson,
  type RegistryDatum,
  type SaleTerms,
  type Settlement,
  type TitleAction,
  type TitleDatum,
  type TitleMint,
  type TitleStatus,
} from "../src/codecs/index.js";
import {
  atomicSwapTerms,
  bankConfirmedTerms,
  goldenFixtures,
  pledge,
  registryDatum,
  seed,
  titleActive,
  titleDatums,
  titleListedBankConfirmed,
  titleListedSwapPledged,
  titlePledged,
} from "./fixtures.js";

// --- Random values, from a fixed seed so a failure can be run again ---------------------------

/** mulberry32: a small generator with a fixed seed. */
function generator(seedValue: number) {
  let state = seedValue >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  const hex = (size: number) =>
    Array.from({ length: size }, () => below(256).toString(16).padStart(2, "0")).join("");
  /** Integers of every width, both signs, well past 64 bits. */
  const integer = () => {
    const magnitude = BigInt(`0x${hex(1 + below(12))}`) >> BigInt(below(8));
    return below(4) === 0 ? -magnitude : magnitude;
  };
  const pick = <T>(items: readonly T[]): T => items[below(items.length)] as T;
  return { below, hex, integer, pick };
}

type Random = ReturnType<typeof generator>;

const randomPledge = (random: Random): Pledge => ({
  lender: random.hex(28),
  claimCommitment: random.hex(32),
  reportHash: random.hex(32),
  enforceableAfter: random.integer(),
});

const randomSettlement = (random: Random): Settlement =>
  random.below(2) === 0
    ? { kind: "AtomicSwap", price: random.integer(), lenderAmount: random.integer() }
    : { kind: "BankConfirmed", buyerBank: random.hex(28), termsHash: random.hex(32) };

const randomTerms = (random: Random): SaleTerms => ({
  buyer: random.hex(28),
  expiresAt: random.integer(),
  settlement: randomSettlement(random),
});

function randomStatus(random: Random): TitleStatus {
  const kind = random.below(3);
  if (kind === 0) return { kind: "Active" };
  if (kind === 1) return { kind: "Pledged", pledge: randomPledge(random) };
  return {
    kind: "Listed",
    pledge: random.below(2) === 0 ? null : randomPledge(random),
    terms: randomTerms(random),
  };
}

const randomTitle = (random: Random): TitleDatum => ({
  version: 1n,
  carrier: random.hex(28),
  blCommitment: random.hex(32),
  docCommitment: random.hex(32),
  holder: random.hex(28),
  status: randomStatus(random),
});

const randomSeed = (random: Random): OutputReference => ({
  txHash: random.hex(32),
  outputIndex: random.pick([0, 1, 23, 24, 255, 256, 65535, 65536, random.below(2 ** 31)]),
});

function randomAction(random: Random): TitleAction {
  const kind = random.pick(TITLE_ACTIONS);
  switch (kind) {
    case "Transfer":
    case "Enforce":
      return { kind, newHolder: random.hex(28) };
    case "Pledge":
      return { kind, pledge: randomPledge(random) };
    case "List":
      return { kind, terms: randomTerms(random) };
    case "ConfirmRelease":
      return { kind, paymentRef: random.hex(32) };
    default:
      return { kind };
  }
}

const randomMint = (random: Random): TitleMint =>
  random.below(2) === 0 ? { kind: "Issue", seed: randomSeed(random) } : { kind: "Retire" };

function randomRegistry(random: Random): RegistryDatum {
  const admins = Array.from({ length: 1 + random.below(4) }, () => random.hex(28));
  return {
    version: 1 + random.below(1000),
    carriers: Array.from({ length: random.below(4) }, (_, index) => ({
      keyHash: random.hex(28),
      code: `C${index}${random.pick(["DEMO", "MAEU", "X", "ABCDEFGH12345"])}`,
    })),
    banks: Array.from({ length: random.below(4) }, () => random.hex(28)),
    admins,
    threshold: 1 + random.below(admins.length),
  };
}

/** Encode, write as CBOR, read the CBOR back, decode: the value must come back unchanged. */
function roundTrip<T>(value: T, encode: (value: T) => PlutusJson, decode: (data: unknown) => T): void {
  const data = encode(value);
  expect(decode(data)).toEqual(value);
  const cbor = toCbor(data);
  expect(decode(fromCbor(cbor))).toEqual(value);
  // And the bytes are stable: what was read writes the same bytes again.
  expect(toCbor(fromCbor(cbor))).toBe(cbor);
}

const RUNS = 300;

describe("round trips over random values", () => {
  const cases: [string, (random: Random) => void][] = [
    ["TitleDatum", (random) => roundTrip(randomTitle(random), encodeTitleDatum, decodeTitleDatum)],
    ["TitleStatus", (random) => roundTrip(randomStatus(random), encodeTitleStatus, decodeTitleStatus)],
    ["Pledge", (random) => roundTrip(randomPledge(random), encodePledge, decodePledge)],
    ["SaleTerms", (random) => roundTrip(randomTerms(random), encodeSaleTerms, decodeSaleTerms)],
    ["Settlement", (random) => roundTrip(randomSettlement(random), encodeSettlement, decodeSettlement)],
    ["TitleAction", (random) => roundTrip(randomAction(random), encodeTitleAction, decodeTitleAction)],
    ["TitleMint", (random) => roundTrip(randomMint(random), encodeTitleMint, decodeTitleMint)],
    [
      "OutputReference",
      (random) => roundTrip(randomSeed(random), encodeOutputReference, decodeOutputReference),
    ],
    [
      "RegistryDatum",
      (random) => roundTrip(randomRegistry(random), encodeRegistryDatum, decodeRegistryDatum),
    ],
  ];
  it.each(cases)(`%s: ${RUNS} values`, (_, run) => {
    const random = generator(20261210);
    for (let i = 0; i < RUNS; i++) run(random);
  });

  it("covers every constructor of TitleAction and TitleStatus in those runs", () => {
    const random = generator(20261210);
    const actions = new Set<string>();
    const statuses = new Set<string>();
    for (let i = 0; i < RUNS; i++) {
      actions.add(randomAction(random).kind);
      const status = randomStatus(random);
      statuses.add(status.kind === "Listed" ? `Listed/${status.pledge ? "pledged" : "free"}` : status.kind);
    }
    expect([...actions].sort()).toEqual([...TITLE_ACTIONS].sort());
    expect([...statuses].sort()).toEqual(["Active", "Listed/free", "Listed/pledged", "Pledged"]);
  });

  it("round-trips the two redeemers with one constructor", () => {
    roundTrip({ kind: "Bootstrap" }, encodeRegistryMint, decodeRegistryMint);
    roundTrip({ kind: "Update" }, encodeRegistryAction, decodeRegistryAction);
  });

  it("round-trips every golden fixture through its codec and through CBOR", () => {
    for (const fixture of Object.values(goldenFixtures))
      if (fixture.kind === "data") roundTrip(fixture.value, () => fixture.encode(), fixture.decode);
  });
});

describe("the on-chain form", () => {
  it("gives each TitleAction the constructor index of redeemers.ak", () => {
    const sample: Record<TitleAction["kind"], TitleAction> = {
      Transfer: { kind: "Transfer", newHolder: pledge.lender },
      Pledge: { kind: "Pledge", pledge },
      ReleasePledge: { kind: "ReleasePledge" },
      Enforce: { kind: "Enforce", newHolder: pledge.lender },
      List: { kind: "List", terms: atomicSwapTerms },
      CancelListing: { kind: "CancelListing" },
      Buy: { kind: "Buy" },
      ConfirmRelease: { kind: "ConfirmRelease", paymentRef: pledge.reportHash },
      Surrender: { kind: "Surrender" },
    };
    expect(
      TITLE_ACTIONS.map((kind) => (encodeTitleAction(sample[kind]) as { constructor: number }).constructor),
    ).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("writes a Listed status as the issue specifies: Some = constructor 0, None = constructor 1", () => {
    expect(encodeTitleStatus({ kind: "Active" })).toEqual(constr(0, []));
    expect(encodeTitleStatus({ kind: "Pledged", pledge })).toEqual(constr(1, [encodePledge(pledge)]));
    expect(encodeTitleStatus({ kind: "Listed", pledge, terms: atomicSwapTerms })).toEqual(
      constr(2, [constr(0, [encodePledge(pledge)]), encodeSaleTerms(atomicSwapTerms)]),
    );
    expect(encodeTitleStatus({ kind: "Listed", pledge: null, terms: bankConfirmedTerms })).toEqual(
      constr(2, [constr(1, []), encodeSaleTerms(bankConfirmedTerms)]),
    );
  });

  it("builds the same JSON as Mesh's helpers", () => {
    const hash = pledge.lender;
    expect(constr(0, [bytes(hash), int(5)])).toEqual(conStr0([byteString(hash), integer(5)]));
    expect(constr(7, [])).toEqual(conStr(7, []));
    expect(list([int(1), int(2)])).toEqual(meshList([integer(1), integer(2)]));
    expect(map([[bytes(hash), bytes("44454d4f")]])).toEqual(
      assocMap([[byteString(hash), byteString("44454d4f")]]),
    );
  });

  it("gives the same bytes as Mesh's own serialiser for every title fixture", () => {
    for (const datum of Object.values(titleDatums)) {
      const data = encodeTitleDatum(datum);
      expect(core.fromJsonToPlutusData(data).toCbor()).toBe(toCbor(data));
    }
  });

  it("decodes what Mesh reads from CBOR (bigint constructor tags and integers)", () => {
    const cbor = toCbor(encodeTitleDatum(titleListedSwapPledged));
    const viaMesh: unknown = core.fromPlutusDataToJson(core.deserializePlutusData(cbor));
    expect(decodeTitleDatum(viaMesh)).toEqual(titleListedSwapPledged);
  });

  it("decodes Koios's JSON form, where integers are numbers", () => {
    const koios: unknown = JSON.parse(
      JSON.stringify(encodeTitleDatum(titlePledged), (_, value: unknown) =>
        typeof value === "bigint" ? Number(value) : value,
      ),
    );
    expect(decodeTitleDatum(koios)).toEqual(titlePledged);
  });

  it("names a different title for a different seed", () => {
    const first = titleAssetName(seed);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(titleAssetName({ ...seed, outputIndex: 1 })).not.toBe(first);
    expect(titleAssetName({ txHash: `5eee${"00".repeat(30)}`, outputIndex: 0 })).not.toBe(first);
    expect(titleAssetName({ ...seed })).toBe(first);
  });
});

// --- Strict decoding ----------------------------------------------------------------------------

type Json = Record<string, unknown>;
/** A deep copy that can be edited, with a helper to reach a field by constructor field indices. */
const copy = (data: PlutusJson): Json => structuredClone(data);
/** Sets a constructor index (a plain assignment would be to the `constructor` every object inherits). */
const setIndex = (node: Json, index: number): void => {
  node["constructor"] = index;
};
const field = (data: Json, ...indices: number[]): Json =>
  indices.reduce((node, index) => (node.fields as Json[])[index] as Json, data);

function refusal(run: () => unknown): DatumDecodeError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(DatumDecodeError);
    return error as DatumDecodeError;
  }
  throw new Error("the decoder accepted the data");
}

describe("the title decoder is strict", () => {
  const pledged = () => copy(encodeTitleDatum(titlePledged));
  const listed = () => copy(encodeTitleDatum(titleListedBankConfirmed));

  it("names the field of a short hash, as the issue's example does", () => {
    const data = pledged();
    field(data, 5, 0, 1).bytes = "c1".repeat(31);
    const error = refusal(() => decodeTitleDatum(data));
    expect(error.path).toBe("status.pledge.claim_commitment");
    expect(error.message).toBe("status.pledge.claim_commitment: expected 32 bytes, got 31");
  });

  it.each<[string, (data: Json) => void, string]>([
    [
      "a wrong constructor on the datum",
      (data) => setIndex(data, 1),
      "TitleDatum: expected constructor 0, got 1",
    ],
    [
      "an extra field on the datum",
      (data) => (data.fields as unknown[]).push(int(0)),
      "TitleDatum: expected 6 fields, got 7",
    ],
    [
      "a missing field on the datum",
      (data) => (data.fields as unknown[]).pop(),
      "TitleDatum: expected 6 fields, got 5",
    ],
    ["a version other than 1", (data) => (field(data, 0).int = 2), "version: expected 1, got 2"],
    [
      "a 27-byte carrier",
      (data) => (field(data, 1).bytes = "ca".repeat(27)),
      "carrier: expected 28 bytes, got 27",
    ],
    [
      "a 33-byte bl_commitment",
      (data) => (field(data, 2).bytes = "b1".repeat(33)),
      "bl_commitment: expected 32 bytes, got 33",
    ],
    [
      "an empty doc_commitment",
      (data) => (field(data, 3).bytes = ""),
      "doc_commitment: expected 32 bytes, got 0",
    ],
    [
      "an integer where the holder's bytes belong",
      (data) => ((data.fields as unknown[])[4] = int(7)),
      "holder: expected bytes, got an integer",
    ],
    [
      "bytes where an integer belongs",
      (data) => ((field(data, 5, 0).fields as unknown[])[3] = bytes("00")),
      "status.pledge.enforceable_after: expected an integer, got bytes",
    ],
    [
      "an unknown status",
      (data) => setIndex(field(data, 5), 3),
      "status: expected constructor 0 (Active), 1 (Pledged) or 2 (Listed), got 3",
    ],
    [
      "an Active status that carries a field",
      (data) => ((data.fields as unknown[])[5] = constr(0, [int(1)])),
      "status: expected 0 fields, got 1",
    ],
    [
      "a pledge with an extra field",
      (data) => (field(data, 5, 0).fields as unknown[]).push(int(1)),
      "status.pledge: expected 4 fields, got 5",
    ],
    [
      "a pledge with a wrong constructor",
      (data) => setIndex(field(data, 5, 0), 1),
      "status.pledge: expected constructor 0, got 1",
    ],
    [
      "a 29-byte lender",
      (data) => (field(data, 5, 0, 0).bytes = "1d".repeat(29)),
      "status.pledge.lender: expected 28 bytes, got 29",
    ],
    [
      "upper-case hexadecimal",
      (data) => (field(data, 5, 0, 2).bytes = "4E".repeat(32)),
      "status.pledge.report_hash: expected bytes as lower-case hexadecimal",
    ],
    [
      "a list where the status belongs",
      (data) => ((data.fields as unknown[])[5] = list([])),
      "status: expected a constructor, got a list",
    ],
    [
      "a node that is two kinds at once",
      (data) => (field(data, 1).int = 1),
      'carrier: expected bytes only, got also "int"',
    ],
    [
      "an integer that is not whole",
      (data) => (field(data, 5, 0, 3).int = 1.5),
      "status.pledge.enforceable_after: expected an integer",
    ],
  ])("refuses %s", (_, change, message) => {
    const data = pledged();
    change(data);
    expect(refusal(() => decodeTitleDatum(data)).message).toBe(message);
  });

  it.each<[string, (data: Json) => void, string]>([
    [
      "an Option that is neither Some nor None",
      (data) => setIndex(field(data, 5, 0), 2),
      "status.pledge: expected constructor 0 (Some) or 1 (None), got 2",
    ],
    [
      "a None that carries a field",
      (data) => ((field(data, 5).fields as unknown[])[0] = constr(1, [int(1)])),
      "status.pledge: expected 0 fields, got 1",
    ],
    [
      "a Some with two fields",
      (data) => (field(data, 5, 0).fields as unknown[]).push(int(1)),
      "status.pledge: expected 1 field, got 2",
    ],
    [
      "a short claim commitment inside Some",
      (data) => (field(data, 5, 0, 0, 1).bytes = "c1".repeat(31)),
      "status.pledge.claim_commitment: expected 32 bytes, got 31",
    ],
    [
      "terms with an extra field",
      (data) => (field(data, 5, 1).fields as unknown[]).push(int(1)),
      "status.terms: expected 3 fields, got 4",
    ],
    [
      "a short buyer",
      (data) => (field(data, 5, 1, 0).bytes = "1e".repeat(27)),
      "status.terms.buyer: expected 28 bytes, got 27",
    ],
    [
      "an unknown settlement",
      (data) => setIndex(field(data, 5, 1, 2), 2),
      "status.terms.settlement: expected constructor 0 (AtomicSwap) or 1 (BankConfirmed), got 2",
    ],
    [
      "a short terms hash",
      (data) => (field(data, 5, 1, 2, 1).bytes = "74".repeat(31)),
      "status.terms.settlement.terms_hash: expected 32 bytes, got 31",
    ],
    [
      "a 32-byte buyer bank",
      (data) => (field(data, 5, 1, 2, 0).bytes = "bc".repeat(32)),
      "status.terms.settlement.buyer_bank: expected 28 bytes, got 32",
    ],
    [
      "a settlement with three fields",
      (data) => (field(data, 5, 1, 2).fields as unknown[]).push(int(1)),
      "status.terms.settlement: expected 2 fields, got 3",
    ],
  ])("refuses a listed title with %s", (_, change, message) => {
    const data = listed();
    change(data);
    expect(refusal(() => decodeTitleDatum(data)).message).toBe(message);
  });

  it("refuses an atomic swap whose price is bytes", () => {
    const data = copy(encodeTitleDatum(titleListedSwapPledged));
    (field(data, 5, 1, 2).fields as unknown[])[0] = bytes("01");
    expect(refusal(() => decodeTitleDatum(data)).message).toBe(
      "status.terms.settlement.price: expected an integer, got bytes",
    );
  });

  it.each<[string, unknown]>([
    ["null", null],
    ["a number", 5],
    ["text", "d87980"],
    ["an array", []],
    ["an empty object", {}],
    ["an object whose only constructor is the inherited one", { fields: [] }],
    ["a constructor without a field list", { constructor: 0, fields: 7 }],
    ["a negative constructor index", { constructor: -1, fields: [] }],
    ["a fractional constructor index", { constructor: 0.5, fields: [] }],
    ["a constructor index too large for a number", { constructor: 2n ** 60n, fields: [] }],
    ["a constructor with a third key", { constructor: 0, fields: [], extra: 1 }],
  ])("refuses %s with a typed error and does not crash", (_, data) => {
    expect(() => decodeTitleDatum(data)).toThrow(DatumDecodeError);
    expect(refusal(() => decodeTitleDatum(data)).path).toBe("TitleDatum");
    expect(() => decodeTitleAction(data)).toThrow(DatumDecodeError);
    expect(() => decodeRegistryDatum(data)).toThrow(DatumDecodeError);
    expect(() => decodeOutputReference(data)).toThrow(DatumDecodeError);
  });

  it.each<[string, unknown, string]>([
    [
      "an object whose only constructor is the one every object inherits",
      { fields: [] },
      "TitleDatum: expected a constructor, got an object that is not Plutus data",
    ],
    [
      "a negative constructor index",
      { constructor: -1, fields: [] },
      "TitleDatum: expected a constructor index that is a whole number from 0",
    ],
    [
      "a fractional constructor index",
      { constructor: 0.5, fields: [] },
      "TitleDatum: expected a constructor index that is a whole number from 0",
    ],
    [
      "a constructor index too large for a number",
      { constructor: 2n ** 60n, fields: [] },
      "TitleDatum: expected a constructor index that is a whole number from 0",
    ],
    [
      "a constructor without a field list",
      { constructor: 0, fields: 7 },
      "TitleDatum: expected a constructor with a field list",
    ],
    ["bytes at the top", { bytes: "00" }, "TitleDatum: expected a constructor, got bytes"],
  ])("says what is wrong with %s", (_, data, message) => {
    expect(refusal(() => decodeTitleDatum(data)).message).toBe(message);
  });

  it("keeps DatumDecodeError a PlutusJsonError, the error the first version threw", () => {
    expect(refusal(() => decodeTitleDatum(null))).toBeInstanceOf(PlutusJsonError);
  });
});

describe("the redeemer decoders are strict", () => {
  it.each<[string, PlutusJson, string]>([
    [
      "an unknown action",
      constr(9, []),
      "TitleAction: expected a constructor from 0 (Transfer) to 8 (Surrender), got 9",
    ],
    ["Buy with a field", constr(6, [int(1)]), "TitleAction: expected 0 fields, got 1"],
    ["Surrender with a field", constr(8, [bytes("00")]), "TitleAction: expected 0 fields, got 1"],
    ["ReleasePledge with a field", constr(2, [int(1)]), "TitleAction: expected 0 fields, got 1"],
    ["CancelListing with a field", constr(5, [int(1)]), "TitleAction: expected 0 fields, got 1"],
    ["Transfer without its field", constr(0, []), "TitleAction: expected 1 field, got 0"],
    ["Transfer to a short key", constr(0, [bytes("1e".repeat(27))]), "new_holder: expected 28 bytes, got 27"],
    ["Enforce to a long key", constr(3, [bytes("1e".repeat(29))]), "new_holder: expected 28 bytes, got 29"],
    ["Transfer with an integer", constr(0, [int(1)]), "new_holder: expected bytes, got an integer"],
    [
      "ConfirmRelease with a short reference",
      constr(7, [bytes("9a".repeat(31))]),
      "payment_ref: expected 32 bytes, got 31",
    ],
    [
      "ConfirmRelease with two fields",
      constr(7, [bytes("9a".repeat(32)), int(1)]),
      "TitleAction: expected 1 field, got 2",
    ],
    [
      "Pledge with a short claim commitment",
      constr(1, [
        constr(0, [bytes("1d".repeat(28)), bytes("c1".repeat(31)), bytes("4e".repeat(32)), int(1)]),
      ]),
      "pledge.claim_commitment: expected 32 bytes, got 31",
    ],
    [
      "List with terms of two fields",
      constr(4, [constr(0, [bytes("1e".repeat(28)), int(1)])]),
      "terms: expected 3 fields, got 2",
    ],
  ])("TitleAction refuses %s", (_, data, message) => {
    expect(refusal(() => decodeTitleAction(data)).message).toBe(message);
  });

  it.each<[string, PlutusJson, string]>([
    [
      "an unknown constructor",
      constr(2, []),
      "TitleMint: expected constructor 0 (Issue) or 1 (Retire), got 2",
    ],
    ["Retire with a field", constr(1, [int(1)]), "TitleMint: expected 0 fields, got 1"],
    ["Issue without a seed", constr(0, []), "TitleMint: expected 1 field, got 0"],
    [
      "Issue with a 31-byte transaction ID",
      constr(0, [constr(0, [bytes("5e".repeat(31)), int(0)])]),
      "seed.transaction_id: expected 32 bytes, got 31",
    ],
    [
      "Issue with the V2 form of a seed, its transaction ID wrapped in a constructor",
      constr(0, [constr(0, [constr(0, [bytes("5e".repeat(32))]), int(0)])]),
      "seed.transaction_id: expected bytes, got a constructor",
    ],
    [
      "Issue with a negative output index",
      constr(0, [constr(0, [bytes("5e".repeat(32)), int(-1)])]),
      "seed.output_index: expected an integer from 0 to 2^53 - 1, got -1",
    ],
    [
      "Issue with an output index a number cannot hold",
      constr(0, [constr(0, [bytes("5e".repeat(32)), int(2n ** 53n)])]),
      "seed.output_index: expected an integer from 0 to 2^53 - 1, got 9007199254740992",
    ],
    [
      "Issue with a seed of three fields",
      constr(0, [constr(0, [bytes("5e".repeat(32)), int(0), int(0)])]),
      "seed: expected 2 fields, got 3",
    ],
  ])("TitleMint refuses %s", (_, data, message) => {
    expect(refusal(() => decodeTitleMint(data)).message).toBe(message);
  });

  it("RegistryMint and RegistryAction refuse another constructor or a field", () => {
    expect(refusal(() => decodeRegistryMint(constr(1, []))).message).toBe(
      "RegistryMint: expected constructor 0 (Bootstrap), got 1",
    );
    expect(refusal(() => decodeRegistryMint(constr(0, [int(1)]))).message).toBe(
      "RegistryMint: expected 0 fields, got 1",
    );
    expect(refusal(() => decodeRegistryAction(constr(1, []))).message).toBe(
      "RegistryAction: expected constructor 0 (Update), got 1",
    );
    expect(refusal(() => decodeRegistryAction(constr(0, [int(1)]))).message).toBe(
      "RegistryAction: expected 0 fields, got 1",
    );
  });

  it("an OutputReference names itself when its outermost value is wrong", () => {
    expect(refusal(() => decodeOutputReference(constr(1, [bytes("5e".repeat(32)), int(0)]))).message).toBe(
      "OutputReference: expected constructor 0, got 1",
    );
  });
});

describe("the registry decoder is strict", () => {
  const registry = () => copy(encodeRegistryDatum(registryDatum));
  type Entry = { k: Json; v: Json };

  it.each<[string, (data: Json) => void, string]>([
    ["a wrong constructor", (data) => setIndex(data, 1), "RegistryDatum: expected constructor 0, got 1"],
    [
      "an extra field",
      (data) => (data.fields as unknown[]).push(int(1)),
      "RegistryDatum: expected 5 fields, got 6",
    ],
    [
      "a short carrier key",
      (data) => (((field(data, 1).map as Entry[])[0] as Entry).k.bytes = "ca".repeat(27)),
      "carriers[0].key: expected 28 bytes, got 27",
    ],
    [
      "a carrier code that is not text",
      (data) => (((field(data, 1).map as Entry[])[0] as Entry).v.bytes = "ff"),
      "carriers[0].code: expected UTF-8 text",
    ],
    [
      "a carrier code that is an integer",
      (data) => (((field(data, 1).map as Entry[])[0] as Entry).v = int(1) as Json),
      "carriers[0].code: expected bytes, got an integer",
    ],
    [
      "a map entry with a third key",
      (data) => ((((field(data, 1).map as unknown[])[0] as Json).extra = 1), undefined),
      'carriers[0]: expected a map entry with k and v only, got also "extra"',
    ],
    [
      "a list where the carrier map belongs",
      (data) => ((data.fields as unknown[])[1] = list([])),
      "carriers: expected a map, got a list",
    ],
    [
      "a short bank key",
      (data) => (((field(data, 2).list as Json[])[1] as Json).bytes = "bc".repeat(27)),
      "banks[1]: expected 28 bytes, got 27",
    ],
    [
      "a long admin key",
      (data) => (((field(data, 3).list as Json[])[2] as Json).bytes = "ad".repeat(32)),
      "admins[2]: expected 28 bytes, got 32",
    ],
    [
      "a map where the bank list belongs",
      (data) => ((data.fields as unknown[])[2] = map([])),
      "banks: expected a list, got a map",
    ],
    [
      "a threshold a number cannot hold",
      (data) => (field(data, 4).int = 2n ** 64n),
      "threshold: expected an integer between -(2^53 - 1) and 2^53 - 1, got 18446744073709551616",
    ],
    [
      "a version that is bytes",
      (data) => ((data.fields as unknown[])[0] = bytes("01")),
      "version: expected an integer, got bytes",
    ],
  ])("refuses %s", (_, change, message) => {
    const data = registry();
    change(data);
    expect(refusal(() => decodeRegistryDatum(data)).message).toBe(message);
  });

  it("keeps a byte-order mark at the start of a carrier code, so the bytes round-trip", () => {
    const data = registry();
    ((field(data, 1).map as Entry[])[0] as Entry).v.bytes = "efbbbf44454d4f";
    const decoded = decodeRegistryDatum(data);
    expect(decoded.carriers[0]?.code).toBe("\uFEFFDEMO");
  });
});

describe("the encoders refuse what could not be valid on-chain", () => {
  function encodeRefusal(run: () => unknown): string {
    try {
      run();
    } catch (error) {
      expect(error).toBeInstanceOf(DatumEncodeError);
      return (error as Error).message;
    }
    throw new Error("the encoder accepted the value");
  }

  it.each<[string, () => unknown, string]>([
    [
      "a short carrier",
      () => encodeTitleDatum({ ...titleActive, carrier: "ca".repeat(27) }),
      "carrier: expected 28 bytes, got 27",
    ],
    [
      "a long doc commitment",
      () => encodeTitleDatum({ ...titleActive, docCommitment: "d0".repeat(33) }),
      "doc_commitment: expected 32 bytes, got 33",
    ],
    [
      "upper-case hexadecimal",
      () => encodeTitleDatum({ ...titleActive, holder: "E1".repeat(28) }),
      "holder: expected bytes as lower-case hexadecimal",
    ],
    [
      "a version other than 1",
      () => encodeTitleDatum({ ...titleActive, version: 2n }),
      "version: expected 1, got 2",
    ],
    [
      "a short claim commitment in a pledge",
      () =>
        encodeTitleDatum({
          ...titlePledged,
          status: { kind: "Pledged", pledge: { ...pledge, claimCommitment: "c1" } },
        }),
      "status.pledge.claim_commitment: expected 32 bytes, got 1",
    ],
    [
      "a time given as a number",
      () => encodePledge({ ...pledge, enforceableAfter: 1_797_465_600_000 as unknown as bigint }),
      "enforceable_after: expected a bigint, got a number",
    ],
    [
      "a price given as text",
      () => encodeSettlement({ kind: "AtomicSwap", price: "5" as unknown as bigint, lenderAmount: 0n }),
      "price: expected a bigint, got a string",
    ],
    [
      "a short buyer bank",
      () =>
        encodeSaleTerms({
          ...bankConfirmedTerms,
          settlement: { kind: "BankConfirmed", buyerBank: "bc", termsHash: "74".repeat(32) },
        }),
      "settlement.buyer_bank: expected 28 bytes, got 1",
    ],
    [
      "an unknown settlement",
      () => encodeSettlement({ kind: "Barter" } as unknown as Settlement),
      "Settlement: expected a settlement of kind AtomicSwap or BankConfirmed",
    ],
    [
      "an unknown status",
      () => encodeTitleDatum({ ...titleActive, status: { kind: "Lost" } as unknown as TitleStatus }),
      "status: expected a status of kind Active, Pledged or Listed",
    ],
    [
      "an unknown status on its own",
      () => encodeTitleStatus({ kind: "Lost" } as unknown as TitleStatus),
      "TitleStatus: expected a status of kind Active, Pledged or Listed",
    ],
    [
      "an unknown action",
      () => encodeTitleAction({ kind: "Steal" } as unknown as TitleAction),
      `TitleAction: expected a kind among ${TITLE_ACTIONS.join(", ")}`,
    ],
    [
      "a short new holder",
      () => encodeTitleAction({ kind: "Transfer", newHolder: "1e" }),
      "new_holder: expected 28 bytes, got 1",
    ],
    [
      "a short payment reference",
      () => encodeTitleAction({ kind: "ConfirmRelease", paymentRef: "9a".repeat(31) }),
      "payment_ref: expected 32 bytes, got 31",
    ],
    [
      "a seed with a short transaction ID",
      () => encodeTitleMint({ kind: "Issue", seed: { txHash: "5e", outputIndex: 0 } }),
      "seed.transaction_id: expected 32 bytes, got 1",
    ],
    [
      "a seed with a negative index",
      () => encodeOutputReference({ ...seed, outputIndex: -1 }),
      "output_index: expected a whole number from 0 to 2^53 - 1",
    ],
    [
      "a seed with a fractional index",
      () => encodeOutputReference({ ...seed, outputIndex: 0.5 }),
      "output_index: expected a whole number from 0 to 2^53 - 1",
    ],
    [
      "an unknown mint redeemer",
      () => encodeTitleMint({ kind: "Forge" } as unknown as TitleMint),
      "TitleMint: expected kind Issue or Retire",
    ],
    [
      "an unknown registry mint redeemer",
      () => encodeRegistryMint({ kind: "Update" } as unknown as { kind: "Bootstrap" }),
      "RegistryMint: expected kind Bootstrap",
    ],
    [
      "an unknown registry action",
      () => encodeRegistryAction({ kind: "Bootstrap" } as unknown as { kind: "Update" }),
      "RegistryAction: expected kind Update",
    ],
  ])("refuses %s", (_, run, message) => {
    expect(encodeRefusal(run)).toBe(message);
  });

  it("never throws a title asset name for a seed it would not encode", () => {
    expect(() => titleAssetName({ txHash: "5e", outputIndex: 0 })).toThrow(DatumEncodeError);
  });
});

describe("tryDecode gives a result where the decoders throw", () => {
  it("gives the value for good data and for good CBOR", () => {
    const data = encodeTitleDatum(titlePledged);
    expect(tryDecode(decodeTitleDatum, data)).toEqual({ ok: true, value: titlePledged });
    expect(tryDecode(decodeTitleDatum, toCbor(data))).toEqual({ ok: true, value: titlePledged });
  });

  it("gives the reason for a datum in the wrong shape", () => {
    const result = tryDecode(decodeTitleDatum, toCbor(encodeRegistryDatum(registryDatum)));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(DatumDecodeError);
      expect(result.error.message).toBe("TitleDatum: expected 6 fields, got 5");
    }
  });

  it("gives the reason for bytes that are not Plutus data", () => {
    const result = tryDecode(decodeTitleDatum, "f5");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(PlutusCborError);
  });

  it("lets a fault that is not about the data through", () => {
    expect(() =>
      tryDecode(
        () => {
          throw new TypeError("a bug");
        },
        constr(0, []),
      ),
    ).toThrow(TypeError);
  });
});
