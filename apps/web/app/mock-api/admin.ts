import { blake2b224 } from "@clearshade/shared";

import { bech32Encode } from "@/lib/cardano/address";
import { z } from "zod";

import { keepsRegistryRules } from "@/lib/admin/registry-draft";
import { readWitness, WitnessError, writeWitnessSet } from "@/lib/admin/witness";
import { bytesToHex, hexToBytes } from "@/lib/cardano/cbor";
import { preprodSlotAt } from "@/lib/cardano/slots";
import { encodeRegistryDatum, encodeTransaction } from "@/lib/cardano/write";
import type { RegistryDatum } from "@/lib/chain/registry-datum";

import { bankKey, carrierKey, sponsorKey } from "./importer";
import {
  BANKS,
  confirmedAt,
  DAY,
  fakeHash,
  fakeUuid,
  findTransaction,
  HOUR,
  isConfirmed,
  isFinal,
  iso,
  ORGANISATIONS,
  startTx,
  store,
  witnessed,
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

/** A change to the registry that an admin prepared: its transaction waits for the named admins. */
export type StoredUpdate = {
  id: string;
  createdAt: number;
  createdBy: string;
  /** The registry the transaction would put in place. */
  datum: RegistryDatum;
  /** The registry output it spends. */
  basedOn: { txHash: string; index: number };
  /** The admin keys the transaction names. Every one of them must sign. */
  signers: string[];
  signatures: { keyHash: string; signedAt: number }[];
  tx: StoredTx;
  /** True once the confirmed update has replaced the registry. */
  applied: boolean;
};

export type AdminState = {
  /** The registry's datum, and how many times it has been replaced. */
  registry: { datum: RegistryDatum; revision: number };
  updates: StoredUpdate[];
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
  data.admin ??= {
    registry: { datum: seedRegistry(), revision: 0 },
    updates: [],
    audit: [],
    seededAt: Date.now(),
  };
  applyConfirmedUpdates(data.admin, Date.now());
  return data.admin;
}

const log = (admin: AdminState, entry: Omit<StoredAudit, "id" | "at">, at: number) =>
  admin.audit.push({ id: fakeUuid(`audit:admin:${admin.audit.length}:${at}`), at, ...entry });

/** A confirmed update replaces the registry: from then on every read here gives the new one. */
function applyConfirmedUpdates(admin: AdminState, now: number): void {
  for (const update of admin.updates) {
    if (update.applied || !isConfirmed(update.tx, now)) continue;
    update.applied = true;
    admin.registry = { datum: update.datum, revision: admin.registry.revision + 1 };
    log(
      admin,
      {
        actor: { name: "Platform worker" },
        action: "registry.update.confirmed",
        target: `Registry update ${update.id}`,
        transactionId: update.tx.id,
        txHash: update.tx.txHash,
      },
      confirmedAt(update.tx),
    );
  }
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

/* Registry updates */

type Refused<Reason extends string> = { ok: false; reason: Reason; detail: string };
type Outcome<Answer, Reason extends string> = { ok: true; answer: Answer } | Refused<Reason>;
const refuse = <Reason extends string>(reason: Reason, detail: string): Refused<Reason> => ({
  ok: false,
  reason,
  detail,
});

/** Long enough to carry a transaction to a second admin and back. */
export const UPDATE_LIFE = 30 * 60_000;

const KEY = z.string().regex(/^[0-9a-f]{56}$/);
const UpdateRequest = z.strictObject({
  datum: z.strictObject({
    version: z.literal(1),
    carriers: z.array(z.strictObject({ keyHash: z.string(), code: z.string().max(64) })).max(200),
    banks: z.array(z.string()).max(200),
    admins: z.array(z.string()).max(50),
    threshold: z.number().int(),
  }),
  basedOn: z.strictObject({ txHash: z.string().regex(/^[0-9a-f]{64}$/), index: z.number().int().min(0) }),
  signers: z.array(KEY).min(1).max(50),
});

/** How a signer is written in the transaction's progress: the platform's name for the key, or the key. */
const signerLabel = (keyHash: string) => {
  const number = [1, 2, 3].find((candidate) => adminKey(candidate) === keyHash);
  return number === undefined ? `admin ${keyHash.slice(0, 8)}…` : `admin key ${number}`;
};

function updateView(update: StoredUpdate) {
  const tx = findTransaction(update.tx.id);
  return {
    id: update.id,
    createdAt: iso(update.createdAt),
    createdBy: update.createdBy,
    transactionId: update.tx.id,
    status: tx?.status ?? "failed",
    unsignedTx: update.tx.wallet?.unsignedTx ?? "",
    validTo: tx?.validTo ?? iso(update.createdAt + UPDATE_LIFE),
    basedOn: update.basedOn,
    signers: update.signers,
    signatures: update.signatures.map(({ keyHash, signedAt }) => ({ keyHash, signedAt: iso(signedAt) })),
  };
}

/** `GET /v1/admin/registry-updates`: newest first. */
export function listRegistryUpdates() {
  const admin = state(store());
  return { items: [...admin.updates].sort((a, b) => b.createdAt - a.createdAt).map(updateView) };
}

/** `GET /v1/admin/registry-updates/{id}`. */
export function findRegistryUpdate(id: string) {
  const update = state(store()).updates.find((candidate) => candidate.id === id);
  return update ? updateView(update) : undefined;
}

/**
 * `POST /v1/admin/registry-updates`: builds the `Update` transaction. The fee sponsor pays; the
 * named admins sign. Nothing here is on Cardano: the transaction spends outputs that do not exist.
 */
export function buildRegistryUpdate(
  createdBy: string,
  body: unknown,
): Outcome<ReturnType<typeof updateView>, "invalid" | "state"> {
  const parsed = UpdateRequest.safeParse(body);
  if (!parsed.success)
    return refuse(
      "invalid",
      "Expected the new registry, the registry output it replaces, and the admins that will sign.",
    );
  const data = store();
  const admin = state(data);
  const now = Date.now();
  const { basedOn, signers } = parsed.data;

  const datum: RegistryDatum = {
    version: 1,
    carriers: parsed.data.datum.carriers.map(({ keyHash, code }) => ({
      key: keyHash,
      codeHex: textHex(code),
      code,
    })),
    banks: parsed.data.datum.banks,
    admins: parsed.data.datum.admins,
    threshold: parsed.data.datum.threshold,
  };
  // The validator's rules, and the two the platform adds (DESIGN §5.2).
  if (!keepsRegistryRules(datum))
    return refuse(
      "invalid",
      "The new registry breaks the registry's rules: the threshold is from 1 to the number of admins, no key or carrier code appears twice, a key hash is 28 bytes, and a carrier code is upper-case letters and digits.",
    );

  const current = admin.registry.datum;
  const utxo = registryUtxo(admin);
  if (basedOn.txHash !== utxo.txHash || basedOn.index !== utxo.index)
    return refuse(
      "state",
      "The registry on Cardano has changed since this draft was made. Start again from the registry as it is now.",
    );
  if (new Set(signers).size !== signers.length || !signers.every((key) => current.admins.includes(key)))
    return refuse("invalid", "Each signer must be an admin of the registry as it is now, named once.");
  if (signers.length < current.threshold)
    return refuse(
      "invalid",
      `The registry needs ${current.threshold} admin signatures. Name at least that many signers.`,
    );

  const validTo = Math.floor((now + UPDATE_LIFE) / 1000) * 1000;
  const sponsor = `60${sponsorKey}`;
  const sponsorTx = fakeHash("fee-sponsor-utxo");
  const unsignedTx = encodeTransaction({
    inputs: [utxo, { txHash: sponsorTx, index: 0 }],
    outputs: [
      {
        address: `70${STAND_IN_REGISTRY.policyId}`,
        lovelace: 2_500_000n,
        assets: [
          { policyId: STAND_IN_REGISTRY.policyId, assetName: STAND_IN_REGISTRY.assetName, quantity: 1n },
        ],
        inlineDatum: encodeRegistryDatum(datum),
      },
      { address: sponsor, lovelace: 41_587_655n },
    ],
    fee: 412_345n,
    validUntil: BigInt(preprodSlotAt(validTo)),
    scriptDataHash: fakeHash(`registry-update:${admin.updates.length}:script-data`),
    collateral: [{ txHash: sponsorTx, index: 1 }],
    collateralReturn: { address: sponsor, lovelace: 4_381_482n },
    totalCollateral: 618_518n,
    requiredSigners: signers,
    referenceInputs: [{ txHash: fakeHash("registry-reference-script"), index: 0 }],
  });

  const tx = startTx(data, "registry_update", now, {
    signers: [...signers.map(signerLabel), "fee sponsor"],
    wallet: { unsignedTx, validTo, organisationId: ORGANISATIONS.admin.id, role: "admins", signed: [] },
  });
  const update: StoredUpdate = {
    id: `ru-${fakeHash(`registry-update:${admin.updates.length}:${now}`).slice(0, 12)}`,
    createdAt: now,
    createdBy,
    datum,
    basedOn: utxo,
    signers,
    signatures: [],
    tx,
    applied: false,
  };
  admin.updates.push(update);
  log(
    admin,
    {
      actor: PEOPLE.admin,
      action: "registry.update.built",
      target: `Registry update ${update.id}`,
      transactionId: tx.id,
    },
    now,
  );
  return { ok: true, answer: updateView(update) };
}

/** Whether a transaction is a registry update's: its witnesses are an admin's, and are handled here. */
export const isRegistryUpdateTx = (transactionId: string) =>
  state(store()).updates.some((update) => update.tx.id === transactionId);

/**
 * `POST /v1/transactions/{id}/witnesses` for a registry update: an admin's witness.
 *
 * What it does NOT do: it does not verify the signature, because the stand-in's admin keys are
 * made up and nothing could sign for them. It checks the witness's form, and that the key it is
 * for is one the transaction names. The platform must verify each signature against the body hash.
 */
export function addRegistryWitness(
  transactionId: string,
  body: Record<string, unknown>,
): Outcome<
  { status: "built" | "signed" },
  "invalid" | "not-a-signer" | "already-signed" | "expired" | "state"
> {
  const data = store();
  const admin = state(data);
  const update = admin.updates.find((candidate) => candidate.tx.id === transactionId);
  const wallet = update?.tx.wallet;
  if (!update || !wallet) return refuse("state", "No such registry update.");

  let keys: string[];
  try {
    if (typeof body.witnessSet !== "string") throw new WitnessError("empty");
    keys = readWitness(body.witnessSet).witnesses.map((witness) => witness.keyHash);
  } catch (error) {
    if (error instanceof WitnessError)
      return refuse("invalid", "Expected witnessSet: a witness set of keys and signatures, in hexadecimal.");
    throw error;
  }

  const now = Date.now();
  if (wallet.witnessedAt !== undefined)
    return refuse("already-signed", "Every signature this update needs has already arrived.");
  if (now >= wallet.validTo)
    return refuse("expired", "The transaction's validity has ended. Prepare the update again.");
  const stranger = keys.find((key) => !update.signers.includes(key));
  if (stranger !== undefined)
    return refuse(
      "not-a-signer",
      admin.registry.datum.admins.includes(stranger)
        ? "This key is an admin's, but this transaction does not name it as a signer."
        : "This signature is from a key that is not an admin of the registry.",
    );
  const signed = new Set(update.signatures.map((signature) => signature.keyHash));
  if (keys.some((key) => signed.has(key)))
    return refuse("already-signed", "This admin's signature has already been collected.");

  const complete = signed.size + keys.length === update.signers.length;
  if (complete) {
    const utxo = registryUtxo(admin);
    if (update.basedOn.txHash !== utxo.txHash || update.basedOn.index !== utxo.index)
      return refuse(
        "state",
        "The registry on Cardano has changed since this update was built. Prepare it again.",
      );
    if (
      admin.updates.some(
        (other) => other !== update && other.tx.wallet?.witnessedAt !== undefined && !other.applied,
      )
    )
      return refuse("state", "Another registry update is on its way to Cardano. Wait until it is confirmed.");
  }

  for (const key of keys) {
    update.signatures.push({ keyHash: key, signedAt: now });
    wallet.signed?.push(signerLabel(key));
    log(
      admin,
      {
        actor: PEOPLE.admin,
        action: "registry.update.witness-added",
        target: `Registry update ${update.id}`,
        transactionId: update.tx.id,
      },
      now,
    );
  }
  // Cardano needs a signature from every key the transaction names. With the last one, it is sent.
  if (complete) witnessed(update.tx, now);
  return { ok: true, answer: { status: complete ? "signed" : "built" } };
}

/**
 * `GET /v1/demo/admin/practice-witness`: STAND-IN ONLY. A made-up witness for one of the three
 * made-up admin keys, so the signing screens can be tried. The "signature" is 64 bytes of a hash.
 * It would verify against nothing: it works here because the stand-in does not verify.
 */
export function practiceWitness(updateId: string | null, keyHash: string | null) {
  const update = state(store()).updates.find((candidate) => candidate.id === updateId);
  const number = [1, 2, 3].find((candidate) => adminKey(candidate) === keyHash);
  if (!update || number === undefined) return undefined;
  const signature =
    fakeHash(`practice:${update.id}:${number}:a`) + fakeHash(`practice:${update.id}:${number}:b`);
  return { witness: writeWitnessSet([{ vkey: adminVkey(number), signature }]) };
}
