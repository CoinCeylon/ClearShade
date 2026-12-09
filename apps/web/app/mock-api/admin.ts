import { blake2b224 } from "@clearshade/shared";

import { bech32Encode } from "@/lib/cardano/address";
import { bytesToHex, hexToBytes } from "@/lib/cardano/cbor";
import { encodeRegistryDatum } from "@/lib/cardano/write";
import type { RegistryDatum } from "@/lib/chain/registry-datum";

import { bankKey, carrierKey, sponsorKey } from "./importer";
import {
  BANKS,
  confirmedAt,
  DAY,
  fakeHash,
  fakeUuid,
  HOUR,
  isConfirmed,
  isFinal,
  iso,
  ORGANISATIONS,
  store,
  type Store,
  type StoredTx,
} from "./store";

/*
 * STAND-IN for what the consortium admin reads from the platform (issue #57): the names behind
 * the registry's keys, the member leaves on Midnight, health, and the audit log. Delete with the
 * rest of this folder when the platform has these calls.
 *
 * Nothing here is on a chain. So that the admin's screens can be shown, the stand-in also answers
 * for Cardano: `chainRegistry` gives the registry's output and datum as Cardano would hold them.
 * The web app asks it only while no API is configured, and says on the page that it did.
 *
 * Every key here is made up. An admin's "verification key" is 32 bytes of a hash, and its key hash
 * is worked out from it as Cardano does. No private key exists for any of them.
 */

export type StoredAudit = {
  id: string;
  at: number;
  actor: { name: string; organisation?: string };
  action: string;
  target?: string;
  transactionId?: string;
  txHash?: string;
  redacted?: string[];
};

export type AdminState = {
  /** The registry's datum, and how many times it has been replaced. */
  registry: { datum: RegistryDatum; revision: number };
  /** What the admin did here, beside what is read off the titles. */
  audit: StoredAudit[];
  seededAt: number;
};

/* The registry */

const registryPolicy = fakeHash("registry-script").slice(0, 56);
export const STAND_IN_REGISTRY = {
  policyId: registryPolicy,
  /** "registry" */
  assetName: "7265676973747279",
  // Type 7: the script alone, on a test network.
  address: bech32Encode("addr_test", hexToBytes(`70${registryPolicy}`)),
};

/** A made-up verification key for admin `number`, and the key hash Cardano would give it. */
export const adminVkey = (number: number) => fakeHash(`admin-vkey:${number}`);
export const adminKey = (number: number) => bytesToHex(blake2b224(hexToBytes(adminVkey(number))));

const textHex = (text: string) => bytesToHex(new TextEncoder().encode(text));

function seedRegistry(): RegistryDatum {
  return {
    version: 1,
    carriers: [{ key: carrierKey, codeHex: textHex("SOLU"), code: "SOLU" }],
    banks: [bankKey(BANKS.a.id), bankKey(BANKS.b.id), bankKey(BANKS.c.id)],
    admins: [adminKey(1), adminKey(2), adminKey(3)],
    threshold: 2,
  };
}

function state(data: Store): AdminState {
  data.admin ??= { registry: { datum: seedRegistry(), revision: 0 }, audit: [], seededAt: Date.now() };
  return data.admin;
}

/** The output that holds the registry now: another one after each update. */
export const registryUtxo = (admin: AdminState) => ({
  txHash: fakeHash(`registry:utxo:${admin.registry.revision}`),
  index: 0,
});

/** `GET /v1/demo/chain/registry`: what Cardano would hold of the stand-in's registry. Stand-in only. */
export function chainRegistry() {
  const admin = state(store());
  return {
    registry: STAND_IN_REGISTRY,
    utxo: registryUtxo(admin),
    datum: bytesToHex(encodeRegistryDatum(admin.registry.datum)),
  };
}

/* Members */

const ADMIN_NAMES = ["Admin key 1", "Admin key 2", "Admin key 3"];

/** `GET /v1/admin/members`: the names the platform keeps for keys in the registry. */
export function listMemberNames() {
  const { datum } = state(store()).registry;
  const known = new Map<string, string>([
    [carrierKey, ORGANISATIONS.carrier.name],
    ...Object.values(BANKS).map((bank): [string, string] => [
      bankKey(bank.id),
      `${bank.name} (${bank.city})`,
    ]),
    ...ADMIN_NAMES.map((name, index): [string, string] => [adminKey(index + 1), name]),
  ]);
  // A key that was added here has no name yet: the platform learns names when it onboards a member.
  const named = (kind: string, keys: string[]) =>
    keys.flatMap((keyHash) => (known.has(keyHash) ? [{ keyHash, kind, name: known.get(keyHash)! }] : []));
  return {
    items: [
      ...named(
        "carrier",
        datum.carriers.map((carrier) => carrier.key),
      ),
      ...named("bank", datum.banks),
      ...named("admin", datum.admins),
    ],
  };
}

/** `GET /v1/admin/midnight-members`: the member leaves of the financing registry, as the indexer reads them. */
export function midnightMembers() {
  const now = Date.now();
  return {
    network: "preview",
    contractAddress: `02${fakeHash("financing-registry")}`,
    leaves: [
      { index: 0, leafHash: fakeHash("midnight-leaf:bank-a"), removed: false },
      // A member that was removed: the admin overwrote its leaf with zero (DESIGN §6.2).
      { index: 1, leafHash: "0".repeat(64), removed: true },
      { index: 2, leafHash: fakeHash("midnight-leaf:bank-b"), removed: false },
    ],
    blockHeight: 412_000 + Math.floor((now % DAY) / 6000),
    readAt: iso(now),
  };
}

/* Health */

const LOW_SPONSOR_BALANCE = 100_000_000n;

/** `GET /v1/admin/health`: every part answers here, because nothing here is real. */
export function health() {
  const data = store();
  const now = Date.now();
  const transactions = [...data.transactions.values()];
  const confirmed = transactions
    .filter((tx) => isConfirmed(tx, now))
    .sort((a, b) => confirmedAt(b) - confirmedAt(a))[0];
  const tip = 3_100_000 + Math.floor((now % (30 * DAY)) / 20_000);
  return {
    checkedAt: iso(now),
    dependencies: [
      { name: "Database", state: "ok", detail: "Answered in 3 ms" },
      { name: "Blockfrost", state: "ok", detail: "Answered in 212 ms" },
      { name: "Proof server", state: "ok", detail: "Answered in 48 ms" },
      { name: "Midnight indexer", state: "ok", detail: "Answered in 95 ms" },
    ],
    indexer: { lastIndexedBlock: tip - 1, tip },
    jobs: { open: transactions.filter((tx) => !isFinal(tx, now)).length, failed: 0 },
    feeSponsor: {
      address: bech32Encode("addr_test", hexToBytes(`60${sponsorKey}`)),
      // Each confirmed transaction has cost the sponsor a little.
      lovelace: String(1_840_000_000n - BigInt(transactions.length) * 420_000n),
      lowBelowLovelace: String(LOW_SPONSOR_BALANCE),
    },
    ...(confirmed
      ? {
          lastConfirmedTransaction: {
            id: confirmed.id,
            purpose: confirmed.purpose,
            txHash: confirmed.txHash,
            confirmedAt: iso(confirmedAt(confirmed)),
          },
        }
      : {}),
  };
}

/* Audit log */

const PEOPLE = {
  carrier: { name: "Nimal Perera", organisation: ORGANISATIONS.carrier.name },
  exporter: { name: "Ayesha Fernando", organisation: ORGANISATIONS.exporter.name },
  importer: { name: "Jonas Weber", organisation: ORGANISATIONS.importer.name },
  admin: { name: "Dilini Jayasuriya", organisation: ORGANISATIONS.admin.name },
};
export const ADMIN_PERSON = PEOPLE.admin;

/** What happened before this process started, so the log is not empty on a first visit. */
function seededAudit(seededAt: number): StoredAudit[] {
  const entry = (tag: string, ago: number, more: Omit<StoredAudit, "id" | "at">): StoredAudit => ({
    id: fakeUuid(`audit:${tag}`),
    at: seededAt - ago,
    ...more,
  });
  return [
    entry("sign-in:admin", 20 * 60_000, { actor: PEOPLE.admin, action: "auth.sign-in", redacted: ["ip"] }),
    entry("sign-in:carrier", 3 * HOUR, { actor: PEOPLE.carrier, action: "auth.sign-in", redacted: ["ip"] }),
    entry("sign-in:refused", 5 * HOUR, {
      actor: { name: "Unknown" },
      action: "auth.sign-in.refused",
      redacted: ["email", "ip"],
    }),
    entry("api-key", 21 * DAY, {
      actor: PEOPLE.carrier,
      action: "api-key.create",
      target: "Booking system",
      redacted: ["key"],
    }),
    entry("api-key:revoke", 30 * DAY, {
      actor: PEOPLE.carrier,
      action: "api-key.revoke",
      target: "Port agent pilot",
    }),
  ];
}

const txOf = (tx: StoredTx) => ({ transactionId: tx.id, txHash: tx.txHash });

function auditEntries(data: Store, now: number): StoredAudit[] {
  const admin = state(data);
  const entries = [...seededAudit(admin.seededAt), ...admin.audit];
  for (const title of data.titles) {
    const target = `Bill ${title.request.blNumber}`;
    const id = (tag: string) => fakeUuid(`audit:${title.id}:${tag}`);
    if (isConfirmed(title.issue, now))
      entries.push({
        id: id("issue"),
        at: confirmedAt(title.issue),
        actor: PEOPLE.carrier,
        action: "title.issue",
        target,
        ...txOf(title.issue),
      });
    title.history.forEach((event, index) =>
      entries.push({
        id: id(`history:${index}`),
        at: event.at,
        // A title's holder acts on it; only its carrier retires it.
        actor: event.kind === "surrendered" ? PEOPLE.carrier : { name: title.holder.name },
        action: `title.${event.kind.replaceAll("_", "-")}`,
        target,
        ...(event.txHash ? { txHash: event.txHash } : {}),
      }),
    );
    if (title.surrender && isConfirmed(title.surrender, now))
      entries.push({
        id: id("surrender"),
        at: confirmedAt(title.surrender),
        actor: PEOPLE.carrier,
        action: "title.surrender",
        target,
        ...txOf(title.surrender),
      });
  }
  // Nothing from the future. Newest first; the ID settles two entries of the same moment, so pages
  // never overlap.
  return entries.filter((entry) => entry.at <= now).sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}

export const AUDIT_PAGE_SIZE = 10;

type AuditQuery = {
  actor: string | null;
  organisation: string | null;
  action: string | null;
  from: string | null;
  to: string | null;
  cursor: string | null;
};

const has = (text: string | undefined, part: string | null) =>
  !part || (text ?? "").toLowerCase().includes(part.trim().toLowerCase());

/** `GET /v1/admin/audit-log`. Refuses a date or a cursor it cannot read. */
export function listAudit(query: AuditQuery): { ok: true; answer: object } | { ok: false; detail: string } {
  const now = Date.now();
  const from = query.from === null ? -Infinity : Date.parse(query.from);
  const to = query.to === null ? Infinity : Date.parse(query.to);
  if (Number.isNaN(from) || Number.isNaN(to)) return { ok: false, detail: "from and to are dates." };

  const matching = auditEntries(store(), now).filter(
    (entry) =>
      entry.at >= from &&
      entry.at <= to &&
      has(entry.actor.name, query.actor) &&
      has(entry.actor.organisation, query.organisation) &&
      has(entry.action, query.action),
  );
  let start = 0;
  if (query.cursor !== null) {
    // The cursor is the last entry of the page before.
    const last = matching.findIndex((entry) => entry.id === query.cursor);
    if (last < 0) return { ok: false, detail: "Unknown cursor." };
    start = last + 1;
  }
  const page = matching.slice(start, start + AUDIT_PAGE_SIZE);
  return {
    ok: true,
    answer: {
      items: page.map(({ at, redacted, ...entry }) => ({
        ...entry,
        at: iso(at),
        redacted: redacted ?? [],
      })),
      nextCursor: start + AUDIT_PAGE_SIZE < matching.length ? (page.at(-1)?.id ?? null) : null,
    },
  };
}

/** Adds what the admin did to the log. */
export function recordAudit(data: Store, entry: Omit<StoredAudit, "id" | "at">, at: number): void {
  const admin = state(data);
  admin.audit.push({ id: fakeUuid(`audit:admin:${admin.audit.length}:${at}`), at, ...entry });
}
