import { createHash, randomBytes, randomUUID } from "node:crypto";

import { containerCheckDigit, type TitleIssueRequest } from "@clearshade/shared";

/*
 * STAND-IN data for the platform API's title, transaction and API-key endpoints. Delete this folder
 * when #15 and #32 are merged.
 *
 * Everything here is fictional and lives in this process's memory: nothing is written to disk and
 * nothing reaches a chain. A "transaction" is a clock: it moves from built to confirmed over a few
 * seconds so the screens can be built and shown before the API exists. The hashes are made up, so
 * explorer links for stand-in titles lead to nothing.
 */

export const ORGANISATIONS = {
  carrier: { id: "5e7e0d1b-0001-4000-8000-000000000001", name: "Serendib Ocean Lines" },
  exporter: { id: "5e7e0d1b-0002-4000-8000-000000000002", name: "Ceylon Leaf Exports" },
  importer: { id: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" },
  admin: { id: "5e7e0d1b-0004-4000-8000-000000000004", name: "ClearShade Consortium" },
  exporter2: { id: "5e7e0d1b-0005-4000-8000-000000000005", name: "Kandy Spice Traders" },
} as const;

type Organisation = { id: string; name: string };

const EXPORTERS: Organisation[] = [ORGANISATIONS.exporter, ORGANISATIONS.exporter2];

export function organisationsWithRole(role: string | null): Organisation[] {
  return role === "exporter" ? EXPORTERS : [];
}

/* Transactions */

type TxPurpose = "issue" | "surrender";
type StoredTx = { id: string; purpose: TxPurpose; txHash: string; builtAt: number };

const SIGNED_AFTER = 1500;
const SUBMITTED_AFTER = 3500;
const BLOCK_EVERY = 2500;
const BLOCKS_NEEDED = 3;
const CONFIRMED_AFTER = SUBMITTED_AFTER + BLOCK_EVERY * BLOCKS_NEEDED;

function txView(tx: StoredTx, now: number) {
  const age = now - tx.builtAt;
  const status =
    age < SIGNED_AFTER
      ? "built"
      : age < SUBMITTED_AFTER
        ? "signed"
        : age < CONFIRMED_AFTER
          ? "submitted"
          : "confirmed";
  const signed = status !== "built";
  return {
    id: tx.id,
    purpose: tx.purpose,
    status,
    txHash: tx.txHash,
    requiredSigners: [
      { role: "carrier", signed },
      { role: "fee sponsor", signed },
    ],
    validTo: new Date(tx.builtAt + 10 * 60_000).toISOString(),
    ...(status === "submitted"
      ? {
          confirmations: {
            have: Math.min(BLOCKS_NEEDED - 1, Math.floor((age - SUBMITTED_AFTER) / BLOCK_EVERY)),
            need: BLOCKS_NEEDED,
          },
        }
      : {}),
  };
}

const confirmedAt = (tx: StoredTx) => tx.builtAt + CONFIRMED_AFTER;
const isConfirmed = (tx: StoredTx, now: number) => now >= confirmedAt(tx);

/* Titles */

type HistoryEntry = { kind: string; at: number; txHash?: string };

type StoredTitle = {
  id: string;
  carrierOrg: string;
  holder: Organisation;
  request: Omit<TitleIssueRequest, "holderOrganisationId">;
  docSalt: string;
  documentSha256: string;
  issue: StoredTx;
  pledged: boolean;
  listed: boolean;
  surrenderRequest?: { id: string; requestedAt: number };
  surrender?: StoredTx;
  /** Everything after the issue and before a surrender. */
  history: HistoryEntry[];
};

type ApiKey = {
  id: string;
  organisationId: string;
  name: string;
  prefix: string;
  scopes: string[];
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

type Store = {
  titles: StoredTitle[];
  transactions: Map<string, StoredTx>;
  apiKeys: ApiKey[];
  /** Answers already given, by organisation and idempotency key. */
  idempotent: Map<string, unknown>;
};

const fakeHash = (tag: string) => createHash("sha256").update(`clearshade-stand-in:${tag}`).digest("hex");

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type Seed = {
  bl: string;
  vessel: string;
  voyage: string;
  from: string;
  to: string;
  consignee: string;
  /** The first ten characters of the container number; its check digit is worked out. */
  container: string;
  holder: Organisation;
  issuedDaysAgo: number;
  state?: "pledged" | "listed" | "listed-pledged" | "surrender-requested" | "surrender-pledged" | "retired";
};

const SEEDS: Seed[] = [
  // The newest first, as the list shows them.
  {
    bl: "SOLU2612040017",
    vessel: "Serendib Pearl",
    voyage: "048W",
    from: "LKCMB",
    to: "DEHAM",
    consignee: "Hanse Tea Import GmbH",
    container: "CSQU305438",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 0.2,
  },
  {
    bl: "SOLU2612030011",
    vessel: "Serendib Pearl",
    voyage: "048W",
    from: "LKCMB",
    to: "NLRTM",
    consignee: "Maas Koffie en Thee BV",
    container: "MSKU601167",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 1.1,
    state: "pledged",
  },
  {
    bl: "SOLU2612020009",
    vessel: "Lanka Meridian",
    voyage: "112E",
    from: "LKCMB",
    to: "SGSIN",
    consignee: "Straits Provisions Pte Ltd",
    container: "TCLU123456",
    holder: ORGANISATIONS.exporter2,
    issuedDaysAgo: 2.3,
    state: "listed",
  },
  {
    bl: "SOLU2611300042",
    vessel: "Lanka Meridian",
    voyage: "111E",
    from: "LKCMB",
    to: "AEJEA",
    consignee: "Gulf Tea Trading LLC",
    container: "HLXU500500",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 4.6,
    state: "listed-pledged",
  },
  {
    bl: "SOLU2611280031",
    vessel: "Serendib Pearl",
    voyage: "047W",
    from: "LKCMB",
    to: "DEHAM",
    consignee: "Hanse Tea Import GmbH",
    container: "CSQU305438",
    holder: ORGANISATIONS.importer,
    issuedDaysAgo: 9.4,
    state: "surrender-requested",
  },
  {
    bl: "SOLU2611270028",
    vessel: "Serendib Pearl",
    voyage: "047W",
    from: "LKCMB",
    to: "GBFXT",
    consignee: "Thames Leaf Merchants Ltd",
    container: "MSKU601167",
    holder: ORGANISATIONS.importer,
    issuedDaysAgo: 10.2,
    state: "surrender-pledged",
  },
  {
    bl: "SOLU2611200019",
    vessel: "Lanka Meridian",
    voyage: "110E",
    from: "LKCMB",
    to: "SGSIN",
    consignee: "Straits Provisions Pte Ltd",
    container: "TCLU123456",
    holder: ORGANISATIONS.importer,
    issuedDaysAgo: 18.5,
    state: "retired",
  },
  {
    bl: "SOLU2611180014",
    vessel: "Serendib Pearl",
    voyage: "046W",
    from: "LKCMB",
    to: "NLRTM",
    consignee: "Maas Koffie en Thee BV",
    container: "HLXU500500",
    holder: ORGANISATIONS.exporter2,
    issuedDaysAgo: 20.1,
  },
  {
    bl: "SOLU2611150008",
    vessel: "Lanka Meridian",
    voyage: "109E",
    from: "LKCMB",
    to: "AEJEA",
    consignee: "Gulf Tea Trading LLC",
    container: "CSQU305438",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 23.7,
    state: "pledged",
  },
  {
    bl: "SOLU2611120005",
    vessel: "Serendib Pearl",
    voyage: "045W",
    from: "LKCMB",
    to: "DEHAM",
    consignee: "Hanse Tea Import GmbH",
    container: "MSKU601167",
    holder: ORGANISATIONS.importer,
    issuedDaysAgo: 26.9,
    state: "retired",
  },
  {
    bl: "SOLU2611100002",
    vessel: "Lanka Meridian",
    voyage: "108E",
    from: "LKCMB",
    to: "GBFXT",
    consignee: "Thames Leaf Merchants Ltd",
    container: "TCLU123456",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 28.4,
  },
];

function seedTitle(seed: Seed, now: number): StoredTitle {
  const issuedAt = now - seed.issuedDaysAgo * DAY;
  const tag = seed.bl;
  const history: HistoryEntry[] = [];
  const step = (kind: string, hoursAfterIssue: number, onChain = true) =>
    history.push({
      kind,
      at: issuedAt + hoursAfterIssue * HOUR,
      ...(onChain ? { txHash: fakeHash(`${tag}:${kind}`) } : {}),
    });

  const state = seed.state;
  const pledged = state === "pledged" || state === "listed-pledged" || state === "surrender-pledged";
  const listed = state === "listed" || state === "listed-pledged";
  const withImporter = seed.holder.id === ORGANISATIONS.importer.id;

  if (pledged && !withImporter) step("pledged", 3);
  if (listed) step("listed", 5);
  if (withImporter) {
    step("listed", 30);
    step("sold", 54);
  }
  if (state === "surrender-pledged") step("pledged", 60);

  const surrenderRequested =
    state === "surrender-requested" || state === "surrender-pledged" || state === "retired";
  const requestedAt = issuedAt + 150 * HOUR;
  if (surrenderRequested) history.push({ kind: "surrender_requested", at: requestedAt });

  // An issue that was built long ago is long confirmed.
  const issue: StoredTx = {
    id: `tx-${fakeHash(`${tag}:issue-id`).slice(0, 12)}`,
    purpose: "issue",
    txHash: fakeHash(`${tag}:issued`),
    builtAt: issuedAt - CONFIRMED_AFTER,
  };

  return {
    id: fakeHash(`${tag}:title`),
    carrierOrg: ORGANISATIONS.carrier.id,
    holder: seed.holder,
    request: {
      blNumber: seed.bl,
      vessel: { name: seed.vessel },
      voyage: seed.voyage,
      portOfLoading: seed.from,
      portOfDischarge: seed.to,
      shipper: { name: withImporter ? ORGANISATIONS.exporter.name : seed.holder.name },
      consignee: { name: seed.consignee },
      containers: [`${seed.container}${containerCheckDigit(seed.container)}`],
      shippedOnBoardDate: new Date(issuedAt - 6 * HOUR).toISOString().slice(0, 10),
    },
    docSalt: fakeHash(`${tag}:doc-salt`),
    documentSha256: fakeHash(`${tag}:pdf`),
    issue,
    pledged,
    listed,
    ...(surrenderRequested
      ? { surrenderRequest: { id: `sr-${fakeHash(`${tag}:sr`).slice(0, 10)}`, requestedAt } }
      : {}),
    ...(state === "retired"
      ? {
          surrender: {
            id: `tx-${fakeHash(`${tag}:surrender-id`).slice(0, 12)}`,
            purpose: "surrender" as const,
            txHash: fakeHash(`${tag}:surrendered`),
            builtAt: requestedAt + 2 * HOUR - CONFIRMED_AFTER,
          },
        }
      : {}),
    history,
  };
}

function seedStore(): Store {
  const now = Date.now();
  const titles = SEEDS.map((seed) => seedTitle(seed, now));
  const transactions = new Map<string, StoredTx>();
  for (const title of titles) {
    transactions.set(title.issue.id, title.issue);
    if (title.surrender) transactions.set(title.surrender.id, title.surrender);
  }
  return {
    titles,
    transactions,
    apiKeys: [
      {
        id: "key-erp",
        organisationId: ORGANISATIONS.carrier.id,
        name: "Booking system",
        prefix: "cs_test_Zq3v",
        scopes: ["title:issue"],
        createdAt: now - 21 * DAY,
        lastUsedAt: now - 5 * HOUR,
        revokedAt: null,
      },
      {
        id: "key-old",
        organisationId: ORGANISATIONS.carrier.id,
        name: "Port agent pilot",
        prefix: "cs_test_b81K",
        scopes: ["title:issue", "title:approve-surrender"],
        createdAt: now - 60 * DAY,
        lastUsedAt: now - 33 * DAY,
        revokedAt: now - 30 * DAY,
      },
    ],
    idempotent: new Map(),
  };
}

// One store per server process. Kept on `globalThis` so a development reload does not empty it.
const slot = globalThis as typeof globalThis & { clearShadeStandIn?: Store };

function store(): Store {
  slot.clearShadeStandIn ??= seedStore();
  return slot.clearShadeStandIn;
}

export function resetStore(): void {
  slot.clearShadeStandIn = seedStore();
}

function statusOf(title: StoredTitle, now: number): string {
  if (!isConfirmed(title.issue, now)) return "issuing";
  if (title.surrender && isConfirmed(title.surrender, now)) return "retired";
  if (title.surrenderRequest) return "surrender_requested";
  if (title.listed) return "listed";
  if (title.pledged) return "pledged";
  return "active";
}

function summary(title: StoredTitle, now: number) {
  const status = statusOf(title, now);
  return {
    id: title.id,
    status,
    pledged: title.pledged,
    listed: title.listed,
    blNumber: title.request.blNumber,
    vessel: { name: title.request.vessel.name },
    voyage: title.request.voyage,
    holder: { organisationId: title.holder.id, name: title.holder.name },
    issuedAt: new Date(confirmedAt(title.issue)).toISOString(),
    issueTxHash: title.issue.txHash,
    ...(title.surrenderRequest && status === "surrender_requested"
      ? {
          surrenderRequest: {
            id: title.surrenderRequest.id,
            requestedAt: new Date(title.surrenderRequest.requestedAt).toISOString(),
          },
        }
      : {}),
  };
}

function detail(title: StoredTitle, now: number) {
  const status = statusOf(title, now);
  const history: HistoryEntry[] = [];
  if (status !== "issuing")
    history.push({ kind: "issued", at: confirmedAt(title.issue), txHash: title.issue.txHash });
  history.push(...title.history);
  if (title.surrender && status === "retired")
    history.push({ kind: "surrendered", at: confirmedAt(title.surrender), txHash: title.surrender.txHash });

  const pending = [title.surrender, title.issue].find((tx) => tx && !isConfirmed(tx, now));
  const { request } = title;
  return {
    ...summary(title, now),
    bl: {
      portOfLoading: request.portOfLoading,
      portOfDischarge: request.portOfDischarge,
      shipper: request.shipper,
      consignee: request.consignee,
      ...(request.notifyParty ? { notifyParty: request.notifyParty } : {}),
      containers: request.containers,
      shippedOnBoardDate: request.shippedOnBoardDate,
    },
    carrierCode: "SOLU",
    docSalt: title.docSalt,
    documentSha256: title.documentSha256,
    history: history
      .sort((a, b) => b.at - a.at)
      .map((entry) => ({ ...entry, at: new Date(entry.at).toISOString() })),
    indexedAt: new Date(now).toISOString(),
    ...(pending ? { pendingTransactionId: pending.id } : {}),
  };
}

type Viewer = { organisationId: string; role: string };

const canSee = (title: StoredTitle, viewer: Viewer) =>
  title.carrierOrg === viewer.organisationId || title.holder.id === viewer.organisationId;

export const PAGE_SIZE = 8;

export function listTitles(viewer: Viewer, status: string | null, cursor: string | null) {
  const now = Date.now();
  const visible = store()
    .titles.filter((title) => canSee(title, viewer))
    .map((title) => summary(title, now))
    .filter((title) => {
      if (!status) return true;
      // A listed title can also be pledged, so those two filters go by the flag.
      if (status === "pledged") return title.pledged && title.status !== "retired";
      if (status === "listed") return title.listed && title.status !== "retired";
      return title.status === status;
    });
  const start = Math.max(0, Number.parseInt(cursor ?? "0", 10) || 0);
  const items = visible.slice(start, start + PAGE_SIZE);
  const next = start + PAGE_SIZE;
  return { items, nextCursor: next < visible.length ? String(next) : null };
}

export function findTitle(viewer: Viewer, id: string) {
  const title = store().titles.find((candidate) => candidate.id === id && canSee(candidate, viewer));
  return title ? detail(title, Date.now()) : undefined;
}

export function findTransaction(id: string) {
  const tx = store().transactions.get(id);
  return tx ? txView(tx, Date.now()) : undefined;
}

/** Runs an action once per organisation and idempotency key; a repeat gets the first answer. */
export function once<T>(organisationId: string, key: string, action: () => T): T {
  const slotKey = `${organisationId}:${key}`;
  const known = store().idempotent;
  if (known.has(slotKey)) return known.get(slotKey) as T;
  const answer = action();
  known.set(slotKey, answer);
  return answer;
}

export function issueTitle(viewer: Viewer, request: TitleIssueRequest, documentSha256: string) {
  const holder = EXPORTERS.find((organisation) => organisation.id === request.holderOrganisationId);
  if (!holder) return undefined;
  const rest: Omit<TitleIssueRequest, "holderOrganisationId"> & { holderOrganisationId?: string } = {
    ...request,
  };
  delete rest.holderOrganisationId;
  const issue: StoredTx = {
    id: `tx-${randomUUID().slice(0, 12)}`,
    purpose: "issue",
    txHash: randomBytes(32).toString("hex"),
    builtAt: Date.now(),
  };
  const title: StoredTitle = {
    id: randomBytes(32).toString("hex"),
    carrierOrg: viewer.organisationId,
    holder,
    request: rest,
    docSalt: randomBytes(32).toString("hex"),
    documentSha256,
    issue,
    pledged: false,
    listed: false,
    history: [],
  };
  const data = store();
  data.titles.unshift(title);
  data.transactions.set(issue.id, issue);
  return { titleId: title.id, transactionId: issue.id, txHash: issue.txHash };
}

export type SurrenderOutcome =
  | { ok: true; answer: { transactionId: string; txHash: string } }
  | { ok: false; reason: "not-found" | "no-request" | "not-free" };

export function approveSurrender(viewer: Viewer, titleId: string, requestId: unknown): SurrenderOutcome {
  const data = store();
  const title = data.titles.find(
    (candidate) => candidate.id === titleId && candidate.carrierOrg === viewer.organisationId,
  );
  if (!title) return { ok: false, reason: "not-found" };
  if (title.surrender)
    return { ok: true, answer: { transactionId: title.surrender.id, txHash: title.surrender.txHash } };
  if (!title.surrenderRequest || title.surrenderRequest.id !== requestId)
    return { ok: false, reason: "no-request" };
  if (title.pledged || title.listed) return { ok: false, reason: "not-free" };

  const surrender: StoredTx = {
    id: `tx-${randomUUID().slice(0, 12)}`,
    purpose: "surrender",
    txHash: randomBytes(32).toString("hex"),
    builtAt: Date.now(),
  };
  title.surrender = surrender;
  data.transactions.set(surrender.id, surrender);
  return { ok: true, answer: { transactionId: surrender.id, txHash: surrender.txHash } };
}

/* API keys */

const keyView = (key: ApiKey) => ({
  id: key.id,
  name: key.name,
  prefix: key.prefix,
  scopes: key.scopes,
  createdAt: new Date(key.createdAt).toISOString(),
  lastUsedAt: key.lastUsedAt === null ? null : new Date(key.lastUsedAt).toISOString(),
  revokedAt: key.revokedAt === null ? null : new Date(key.revokedAt).toISOString(),
});

export function listApiKeys(organisationId: string) {
  return store()
    .apiKeys.filter((key) => key.organisationId === organisationId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(keyView);
}

export function createApiKey(organisationId: string, name: string, scopes: string[]) {
  // Not a credential: the stand-in accepts no API keys at all. It only has the real key's form.
  const secret = `cs_test_${randomBytes(32).toString("base64url")}`;
  const key: ApiKey = {
    id: `key-${randomUUID().slice(0, 8)}`,
    organisationId,
    name,
    prefix: secret.slice(0, 12),
    scopes,
    createdAt: Date.now(),
    lastUsedAt: null,
    revokedAt: null,
  };
  store().apiKeys.push(key);
  return { ...keyView(key), key: secret };
}

export function revokeApiKey(organisationId: string, id: string): boolean {
  const key = store().apiKeys.find(
    (candidate) => candidate.id === id && candidate.organisationId === organisationId,
  );
  if (!key) return false;
  key.revokedAt ??= Date.now();
  return true;
}
