import { bytesToHex } from "@/lib/cardano/cbor";
import { encodeRegistryDatum } from "@/lib/cardano/write";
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
export const REGISTRY_TOKEN = {
  policyId: f.REGISTRY_POLICY,
  assetName: f.REGISTRY_NAME,
  address: f.REGISTRY_ADDRESS,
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
