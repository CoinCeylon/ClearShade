import { blake2b224 } from "@clearshade/shared";

import { writeWitnessSet } from "@/lib/admin/witness";
import { bech32Encode } from "@/lib/cardano/address";
import { bytesToHex, hexToBytes } from "@/lib/cardano/cbor";
import { preprodSlotAt } from "@/lib/cardano/slots";
import { encodeRegistryDatum, encodeTransaction, type BodyToWrite } from "@/lib/cardano/write";
import type { RegistryDatum } from "@/lib/chain/registry-datum";

import * as f from "./chain-fixtures";

/* What the consortium admin's screens are shown in tests (issue #57). Every key and name is made up. */

export const NOW = Date.parse("2026-12-10T09:00:00.000Z");

export const [ADMIN_1, ADMIN_2, ADMIN_3] = f.ADMINS as [string, string, string];
export const NEW_KEY = "7b".repeat(28);

export const registry = (change: Partial<RegistryDatum> = {}): RegistryDatum => ({
  version: 1,
  carriers: [{ key: f.CARRIER, codeHex: f.DEMO_CODE, code: "DEMO" }],
  banks: [f.LENDER, f.BANK_C],
  admins: [...f.ADMINS],
  threshold: 2,
  ...change,
});

export const REGISTRY_UTXO = { txHash: "5e".repeat(32), index: 0 };
/** The registry script's own address on a test network: type 7, then the script's hash. */
export const REGISTRY_ADDRESS_HEX = `70${f.REGISTRY_POLICY}`;
export const REGISTRY_TOKEN = {
  policyId: f.REGISTRY_POLICY,
  assetName: f.REGISTRY_NAME,
  address: bech32Encode("addr_test", hexToBytes(REGISTRY_ADDRESS_HEX)),
};

/** What the stand-in says Cardano holds of the registry. */
export const CHAIN_REGISTRY = "GET /v1/demo/chain/registry";
export const chainRegistry = (datum: RegistryDatum = registry(), utxo = REGISTRY_UTXO) => ({
  registry: REGISTRY_TOKEN,
  utxo,
  datum: bytesToHex(encodeRegistryDatum(datum)),
});

export const MEMBER_NAMES = "GET /v1/admin/members";
export const memberNames = () => ({
  items: [
    { keyHash: f.CARRIER, kind: "carrier", name: "Serendib Ocean Lines" },
    { keyHash: f.LENDER, kind: "bank", name: "Bank A (Colombo)" },
    { keyHash: f.BANK_C, kind: "bank", name: "Bank C (Hamburg)" },
    { keyHash: ADMIN_1, kind: "admin", name: "Admin key 1" },
    { keyHash: ADMIN_2, kind: "admin", name: "Admin key 2" },
    { keyHash: ADMIN_3, kind: "admin", name: "Admin key 3" },
  ],
});

export const MIDNIGHT_MEMBERS = "GET /v1/admin/midnight-members";
export const CONTRACT_ADDRESS = `02${"c4".repeat(32)}`;
export const LEAF_A = "a7".repeat(32);
export const LEAF_B = "b8".repeat(32);
export const midnightMembers = (change: Record<string, unknown> = {}) => ({
  network: "preview",
  contractAddress: CONTRACT_ADDRESS,
  leaves: [
    { index: 0, leafHash: LEAF_A, removed: false },
    { index: 1, leafHash: "0".repeat(64), removed: true },
    { index: 2, leafHash: LEAF_B, removed: false },
  ],
  blockHeight: 412_345,
  readAt: new Date(NOW - 4000).toISOString(),
  ...change,
});

export const HEALTH = "GET /v1/admin/health";
export const SPONSOR_ADDRESS = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq";
export const LAST_TX = "3f".repeat(32);
export const health = (change: Record<string, unknown> = {}) => ({
  checkedAt: new Date(NOW - 2000).toISOString(),
  dependencies: [
    { name: "Database", state: "ok", detail: "Answered in 3 ms" },
    { name: "Blockfrost", state: "ok", detail: "Answered in 212 ms" },
    { name: "Proof server", state: "ok", detail: "Answered in 48 ms" },
    { name: "Midnight indexer", state: "ok", detail: "Answered in 95 ms" },
  ],
  indexer: { lastIndexedBlock: 3_100_118, tip: 3_100_120 },
  jobs: { open: 3, failed: 0 },
  feeSponsor: { address: SPONSOR_ADDRESS, lovelace: "1840500000", lowBelowLovelace: "100000000" },
  lastConfirmedTransaction: {
    id: "tx-1",
    purpose: "confirm_release",
    txHash: LAST_TX,
    confirmedAt: new Date(NOW - 90_000).toISOString(),
  },
  ...change,
});

export const AUDIT = "GET /v1/admin/audit-log";
export const auditEntry = (number: number, change: Record<string, unknown> = {}) => ({
  id: `audit-${number}`,
  at: new Date(NOW - number * 60_000).toISOString(),
  actor: { name: "Nimal Perera", organisation: "Serendib Ocean Lines" },
  action: "title.issue",
  target: `Bill SOLU26112800${String(number).padStart(2, "0")}`,
  transactionId: `tx-${number}`,
  txHash: number.toString(16).padStart(2, "0").repeat(32),
  redacted: [],
  ...change,
});

/* A registry update (part 2 of #57). */

/**
 * Made-up verification keys: 32 bytes each, with no private key behind them. Their key hashes are
 * worked out as Cardano does, so a witness "from" one of them names an admin of `signedRegistry`.
 */
export const VKEYS = ["a1", "a2", "a3"].map((byte) => byte.repeat(32)) as [string, string, string];
export const [SIGNER_1, SIGNER_2, SIGNER_3] = VKEYS.map((vkey) =>
  bytesToHex(blake2b224(hexToBytes(vkey))),
) as [string, string, string];
/** A key that is no admin, with its key hash. */
export const STRANGER_VKEY = "ee".repeat(32);
export const STRANGER = bytesToHex(blake2b224(hexToBytes(STRANGER_VKEY)));

/** The registry of the update tests: its admins are the three signers above, two of whom must sign. */
export const signedRegistry = (change: Partial<RegistryDatum> = {}): RegistryDatum =>
  registry({ admins: [SIGNER_1, SIGNER_2, SIGNER_3], ...change });

export const signerNames = () => ({
  items: [
    { keyHash: f.CARRIER, kind: "carrier", name: "Serendib Ocean Lines" },
    { keyHash: f.LENDER, kind: "bank", name: "Bank A (Colombo)" },
    { keyHash: f.BANK_C, kind: "bank", name: "Bank C (Hamburg)" },
    { keyHash: SIGNER_1, kind: "admin", name: "Admin key 1" },
    { keyHash: SIGNER_2, kind: "admin", name: "Admin key 2" },
    { keyHash: SIGNER_3, kind: "admin", name: "Admin key 3" },
  ],
});

/** A witness set holding one made-up signature for each given verification key. */
export const witnessFor = (...vkeys: string[]) =>
  writeWitnessSet(vkeys.map((vkey) => ({ vkey, signature: "5a".repeat(64) })));

export const UPDATE_SPONSOR = "c7".repeat(28);
export const UPDATE_VALID_TO = NOW + 30 * 60_000;
export const AUTH_NFT = { policyId: f.REGISTRY_POLICY, assetName: f.REGISTRY_NAME, quantity: 1n };

/** The registry with a carrier added: what the usual update puts in place. */
export const NEXT_CARRIER = { key: NEW_KEY, codeHex: "4e455731", code: "NEW1" };
export const nextRegistry = (): RegistryDatum =>
  signedRegistry({ carriers: [...signedRegistry().carriers, NEXT_CARRIER] });

/** The `Update` transaction the platform is expected to build. Each call gives a fresh one to change. */
export function updateBody(
  next: RegistryDatum = nextRegistry(),
  signers = [SIGNER_1, SIGNER_2],
): BodyToWrite {
  const sponsor = `60${UPDATE_SPONSOR}`;
  return {
    inputs: [REGISTRY_UTXO, { txHash: "d8".repeat(32), index: 0 }],
    outputs: [
      {
        address: REGISTRY_ADDRESS_HEX,
        lovelace: 2_500_000n,
        assets: [{ ...AUTH_NFT }],
        inlineDatum: encodeRegistryDatum(next),
      },
      { address: sponsor, lovelace: 41_587_655n },
    ],
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(UPDATE_VALID_TO)),
    scriptDataHash: "d6".repeat(32),
    collateral: [{ txHash: "d8".repeat(32), index: 1 }],
    collateralReturn: { address: sponsor, lovelace: 4_381_482n },
    totalCollateral: 618_518n,
    requiredSigners: [...signers],
    referenceInputs: [{ txHash: "e7".repeat(32), index: 0 }],
  };
}

export function updateTx(
  change?: (body: BodyToWrite) => void,
  next?: RegistryDatum,
  signers?: string[],
): string {
  const body = updateBody(next, signers);
  change?.(body);
  return encodeTransaction(body);
}

export const UPDATE_ID = "ru-0001";
export const UPDATE_TX_ID = "tx-update-1";
export const UPDATES = "GET /v1/admin/registry-updates";
export const UPDATE = `GET /v1/admin/registry-updates/${UPDATE_ID}`;
export const BUILD_UPDATE = "POST /v1/admin/registry-updates";
export const UPDATE_WITNESSES = `POST /v1/transactions/${UPDATE_TX_ID}/witnesses`;
export const UPDATE_TX = `GET /v1/transactions/${UPDATE_TX_ID}`;
export const PRACTICE_WITNESS = "GET /v1/demo/admin/practice-witness";

export const registryUpdate = (change: Record<string, unknown> = {}) => ({
  id: UPDATE_ID,
  createdAt: new Date(NOW - 5 * 60_000).toISOString(),
  createdBy: "Dilini Jayasuriya",
  transactionId: UPDATE_TX_ID,
  status: "built",
  unsignedTx: updateTx(),
  validTo: new Date(UPDATE_VALID_TO).toISOString(),
  basedOn: REGISTRY_UTXO,
  signers: [SIGNER_1, SIGNER_2],
  signatures: [],
  ...change,
});

export const signedBy = (...keys: string[]) =>
  keys.map((keyHash, index) => ({ keyHash, signedAt: new Date(NOW - (4 - index) * 60_000).toISOString() }));
