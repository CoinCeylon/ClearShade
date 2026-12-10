import {
  bytes,
  constr,
  decodeOutputReference,
  decodeRegistryAction,
  decodeRegistryDatum,
  decodeRegistryMint,
  decodeTitleAction,
  decodeTitleDatum,
  decodeTitleMint,
  encodeOutputReference,
  encodeRegistryAction,
  encodeRegistryDatum,
  encodeRegistryMint,
  encodeTitleAction,
  encodeTitleDatum,
  encodeTitleMint,
  int,
  list,
  map,
  titleAssetName,
  type OutputReference,
  type Pledge,
  type PlutusJson,
  type RegistryDatum,
  type SaleTerms,
  type TitleDatum,
} from "../src/codecs/index.js";

/*
 * The values of contracts/cardano/lib/clearshade/fixtures.ak, written again in TypeScript, and the
 * table the golden test walks. Every byte string is made up: none is a real key, and no private
 * key exists for any. The golden test proves these are the same values as the Aiken ones: the
 * bytes Aiken writes for its fixtures must decode to exactly these.
 */

const keyHash = (first: string, last: string) => `${first}${"00".repeat(26)}${last}`;
const hash32 = (first: string, last: string) => `${first}${"00".repeat(30)}${last}`;

export const carrier = keyHash("ca", "01");
export const exporter = keyHash("e1", "02");
export const importer = keyHash("1e", "03");
export const lender = keyHash("1d", "04");
export const bankC = keyHash("bc", "05");
export const admin1 = keyHash("ad", "11");
export const admin2 = keyHash("ad", "12");
export const admin3 = keyHash("ad", "13");

export const blCommitment = hash32("b1", "01");
export const docCommitment = hash32("d0", "02");
export const claimCommitment = hash32("c1", "03");
export const reportHash = hash32("4e", "04");
export const termsHash = hash32("74", "05");
export const paymentRef = hash32("9a", "06");

export const seed: OutputReference = { txHash: `5eed${"00".repeat(30)}`, outputIndex: 0 };

/** Thu 17 Dec 2026 00:00 UTC. */
export const enforceableAfter = 1_797_465_600_000n;
/** Sun 13 Dec 2026 00:00 UTC. */
export const listingExpiresAt = 1_797_120_000_000n;
export const price = 48_500_000_000n;
export const lenderAmount = 30_000_000_000n;

export const registryDatum: RegistryDatum = {
  version: 1,
  carriers: [{ keyHash: carrier, code: "DEMO" }],
  banks: [lender, bankC],
  admins: [admin1, admin2, admin3],
  threshold: 2,
};

export const pledge: Pledge = { lender, claimCommitment, reportHash, enforceableAfter };

export const atomicSwapTerms: SaleTerms = {
  buyer: importer,
  expiresAt: listingExpiresAt,
  settlement: { kind: "AtomicSwap", price, lenderAmount },
};

export const atomicSwapTermsUnpledged: SaleTerms = {
  buyer: importer,
  expiresAt: listingExpiresAt,
  settlement: { kind: "AtomicSwap", price, lenderAmount: 0n },
};

export const bankConfirmedTerms: SaleTerms = {
  buyer: importer,
  expiresAt: listingExpiresAt,
  settlement: { kind: "BankConfirmed", buyerBank: bankC, termsHash },
};

export const titleActive: TitleDatum = {
  version: 1n,
  carrier,
  blCommitment,
  docCommitment,
  holder: exporter,
  status: { kind: "Active" },
};

export const titlePledged: TitleDatum = { ...titleActive, status: { kind: "Pledged", pledge } };

export const titleListedSwapUnpledged: TitleDatum = {
  ...titleActive,
  status: { kind: "Listed", pledge: null, terms: atomicSwapTermsUnpledged },
};

export const titleListedSwapPledged: TitleDatum = {
  ...titleActive,
  status: { kind: "Listed", pledge, terms: atomicSwapTerms },
};

export const titleListedBankConfirmed: TitleDatum = {
  ...titleActive,
  status: { kind: "Listed", pledge, terms: bankConfirmedTerms },
};

/** Every title datum fixture, by name. */
export const titleDatums = {
  titleActive,
  titlePledged,
  titleListedSwapUnpledged,
  titleListedSwapPledged,
  titleListedBankConfirmed,
};

// --- The golden table ---------------------------------------------------------------------------

/**
 * One golden fixture: either a value with its codec, or bytes worked out some other way (the
 * title asset name, which is a hash and has nothing to decode).
 */
export type GoldenFixture =
  | { kind: "data"; value: unknown; encode: () => PlutusJson; decode: (data: unknown) => unknown }
  | { kind: "bytes"; bytes: () => string };

function data<T>(value: T, encode: (value: T) => PlutusJson, decode: (data: unknown) => T): GoldenFixture {
  return { kind: "data", value, encode: () => encode(value), decode };
}

/** Plutus data that is no ClearShade type: it goes through no codec, only through the CBOR rules. */
const raw = (value: PlutusJson): GoldenFixture => ({
  kind: "data",
  value,
  encode: () => value,
  decode: (plain) => plain,
});

const filled = (byte: string, count: number) => bytes(byte.repeat(count));

/**
 * By the name of the constant in golden.ak, without its `golden_` prefix. The golden test fails
 * if a name here has no constant there, or a constant there has no name here.
 */
export const goldenFixtures: Record<string, GoldenFixture> = {
  registry_datum: data(registryDatum, encodeRegistryDatum, decodeRegistryDatum),
  title_active: data(titleActive, encodeTitleDatum, decodeTitleDatum),
  title_pledged: data(titlePledged, encodeTitleDatum, decodeTitleDatum),
  title_listed_swap_unpledged: data(titleListedSwapUnpledged, encodeTitleDatum, decodeTitleDatum),
  title_listed_swap_pledged: data(titleListedSwapPledged, encodeTitleDatum, decodeTitleDatum),
  title_listed_bank_confirmed: data(titleListedBankConfirmed, encodeTitleDatum, decodeTitleDatum),

  action_transfer: data({ kind: "Transfer", newHolder: importer }, encodeTitleAction, decodeTitleAction),
  action_pledge: data({ kind: "Pledge", pledge }, encodeTitleAction, decodeTitleAction),
  action_release_pledge: data({ kind: "ReleasePledge" }, encodeTitleAction, decodeTitleAction),
  action_enforce: data({ kind: "Enforce", newHolder: lender }, encodeTitleAction, decodeTitleAction),
  action_list: data({ kind: "List", terms: atomicSwapTerms }, encodeTitleAction, decodeTitleAction),
  action_cancel_listing: data({ kind: "CancelListing" }, encodeTitleAction, decodeTitleAction),
  action_buy: data({ kind: "Buy" }, encodeTitleAction, decodeTitleAction),
  action_confirm_release: data({ kind: "ConfirmRelease", paymentRef }, encodeTitleAction, decodeTitleAction),
  action_surrender: data({ kind: "Surrender" }, encodeTitleAction, decodeTitleAction),

  mint_issue: data({ kind: "Issue", seed }, encodeTitleMint, decodeTitleMint),
  mint_retire: data({ kind: "Retire" }, encodeTitleMint, decodeTitleMint),
  registry_bootstrap: data({ kind: "Bootstrap" }, encodeRegistryMint, decodeRegistryMint),
  registry_update: data({ kind: "Update" }, encodeRegistryAction, decodeRegistryAction),

  seed: data(seed, encodeOutputReference, decodeOutputReference),
  title_asset_name: { kind: "bytes", bytes: () => titleAssetName(seed) },

  data_integers: raw(
    list(
      [
        0n,
        23n,
        24n,
        255n,
        256n,
        65535n,
        65536n,
        4294967295n,
        4294967296n,
        18446744073709551615n,
        18446744073709551616n,
        -1n,
        -24n,
        -25n,
        -256n,
        -257n,
        -4294967296n,
        -4294967297n,
        -18446744073709551616n,
        -18446744073709551617n,
      ].map(int),
    ),
  ),
  data_integer_wide: raw(list([int(2n ** 600n), int(-(2n ** 600n) - 1n)])),
  data_byte_strings: raw(
    list([
      bytes(""),
      bytes("01"),
      filled("17", 23),
      filled("18", 24),
      filled("40", 64),
      filled("41", 65),
      filled("81", 129),
    ]),
  ),
  data_constructors: raw(
    list([
      constr(0),
      constr(6, [int(1n)]),
      constr(7),
      constr(7, [int(1n)]),
      constr(127, [bytes("7f")]),
      constr(128),
      constr(128, [int(1n), bytes("80")]),
      constr(65536, [constr(128)]),
    ]),
  ),
  data_maps_and_lists: raw(
    list([
      list([]),
      map([]),
      map([
        [int(2n), bytes("02")],
        [int(1n), list([int(1n)])],
        [bytes("00"), map([])],
      ]),
      list([list([]), list([list([])])]),
    ]),
  ),
};
