import { createHash, randomBytes, randomUUID } from "node:crypto";

import { containerCheckDigit, type TitleIssueRequest } from "@clearshade/shared";

import { extract, runCheck, type DocumentType, type Extraction, type SignedCheck } from "./check-engine";
import { sampleDocument, type SampleName, type SampleTitle } from "./sample-documents";
import type { AdminState } from "./admin";
import type { StoredChallenge, StoredTusdRequest, StoredWallet } from "./wallet";

/*
 * STAND-IN data for the platform API's title, transaction and API-key endpoints: the records, the
 * seed and the clock. What the exporter does with a title (documents, checks, financing requests,
 * listings) is in `trade.ts`. Delete this folder when #15, #32, #41, #42 and #43 are merged.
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

export type Organisation = { id: string; name: string };

const EXPORTERS: Organisation[] = [ORGANISATIONS.exporter, ORGANISATIONS.exporter2];
/** Organisations that can hold a title. */
export const HOLDERS: Organisation[] = [...EXPORTERS, ORGANISATIONS.importer];

/** With no role: every organisation that can hold a title, for the transfer picker. */
export function organisationsWithRole(role: string | null): Organisation[] {
  if (role === null) return HOLDERS;
  if (role === "importer") return [ORGANISATIONS.importer];
  return role === "exporter" ? EXPORTERS : [];
}

export type Bank = { id: string; name: string; city: string };

/** A and B lend, as members of the financing registry. C is the importer's bank, in the Cardano registry. */
export const BANKS = {
  a: { id: "5e7e0d1b-00a1-4000-8000-0000000000a1", name: "Bank A", city: "Colombo" },
  b: { id: "5e7e0d1b-00b2-4000-8000-0000000000b2", name: "Bank B", city: "Colombo" },
  c: { id: "5e7e0d1b-00c3-4000-8000-0000000000c3", name: "Bank C", city: "Hamburg" },
} as const satisfies Record<string, Bank>;

/* Transactions */

type TxPurpose =
  | "issue"
  | "surrender"
  | "transfer"
  | "list"
  | "cancel_listing"
  | "confirm_release"
  | "buy"
  | "registry_update";
type Refusal = { title: string; detail: string; nodeMessage: string };
export type StoredTx = {
  id: string;
  purpose: TxPurpose;
  txHash: string;
  builtAt: number;
  /** Who signs, when it is not the usual set for the purpose: a pledged title also needs its lender. */
  signers?: string[];
  /** Set for a transaction the node will refuse: it is built and signed, then fails when sent. */
  refusal?: Refusal;
  /**
   * Set for a transaction the importer's own wallet signs (#47). Its clock does not start until the
   * wallet's witness arrives; if none arrives before `validTo`, it expires.
   */
  wallet?: {
    unsignedTx: string;
    validTo: number;
    organisationId: string;
    /** Which of the signers the wallet is. */
    role: string;
    /**
     * A registry update (#57) waits for several admins. Then this lists the signers whose witness
     * has arrived, and the clock starts when the last one has.
     */
    signed?: string[];
    witnessedAt?: number;
  };
};

const SIGNERS: Record<TxPurpose, string[]> = {
  issue: ["carrier", "fee sponsor"],
  surrender: ["holder", "carrier", "fee sponsor"],
  transfer: ["holder", "fee sponsor"],
  list: ["holder", "fee sponsor"],
  cancel_listing: ["holder", "fee sponsor"],
  confirm_release: ["importer's bank", "holder", "fee sponsor"],
  // The importer's wallet pays the fee of a Buy itself (DESIGN §5.5).
  buy: ["buyer"],
  // Always replaced by the admins the update names: see `admin.ts`.
  registry_update: ["admins", "fee sponsor"],
};

const SIGNED_AFTER = 1500;
const SUBMITTED_AFTER = 3500;
const BLOCK_EVERY = 2500;
const BLOCKS_NEEDED = 3;
const CONFIRMED_AFTER = SUBMITTED_AFTER + BLOCK_EVERY * BLOCKS_NEEDED;

/** Whether a transaction for the importer's wallet still waits for the wallet's witness. */
export const awaitsWallet = (tx: StoredTx) => tx.wallet !== undefined && tx.wallet.witnessedAt === undefined;

function txView(tx: StoredTx, now: number) {
  const signers = tx.signers ?? SIGNERS[tx.purpose];
  if (tx.wallet && awaitsWallet(tx))
    return {
      id: tx.id,
      purpose: tx.purpose,
      status: now >= tx.wallet.validTo ? "expired" : "built",
      txHash: tx.txHash,
      // Custody has signed for the others when the transaction is offered to the wallet. The fee
      // sponsor signs last, after the wallet.
      requiredSigners: signers.map((role) => ({
        role,
        signed: tx.wallet?.signed
          ? tx.wallet.signed.includes(role)
          : role !== tx.wallet?.role && role !== "fee sponsor",
      })),
      validTo: new Date(tx.wallet.validTo).toISOString(),
    };

  const age = now - tx.builtAt;
  const status =
    age < SIGNED_AFTER
      ? "built"
      : age < SUBMITTED_AFTER
        ? "signed"
        : tx.refusal
          ? "failed"
          : age < CONFIRMED_AFTER
            ? "submitted"
            : "confirmed";
  // The fee sponsor signs last.
  return {
    id: tx.id,
    purpose: tx.purpose,
    status,
    txHash: tx.txHash,
    requiredSigners: signers.map((role, index) => ({
      role,
      signed: status !== "built" || (index < signers.length - 1 && age > SIGNED_AFTER / 2),
    })),
    validTo: new Date(tx.wallet?.validTo ?? tx.builtAt + 10 * 60_000).toISOString(),
    ...(status === "failed" && tx.refusal ? { error: tx.refusal } : {}),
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

export const confirmedAt = (tx: StoredTx) => tx.builtAt + CONFIRMED_AFTER;
export const isConfirmed = (tx: StoredTx, now: number) =>
  !tx.refusal && !awaitsWallet(tx) && now >= confirmedAt(tx);
/** Confirmed, refused or expired: nothing more will happen to it. */
export const isFinal = (tx: StoredTx, now: number) =>
  tx.wallet && awaitsWallet(tx)
    ? now >= tx.wallet.validTo
    : tx.refusal
      ? now >= tx.builtAt + SUBMITTED_AFTER
      : now >= confirmedAt(tx);

/** The wallet's witness has arrived: from here the transaction moves by the clock like any other. */
export function witnessed(tx: StoredTx, now: number): void {
  if (!tx.wallet) return;
  tx.wallet.witnessedAt = now;
  tx.builtAt = now - SIGNED_AFTER;
}

/* Titles */

type HistoryEntry = { kind: string; at: number; txHash?: string };

export type StoredDocument = {
  id: string;
  type: DocumentType;
  fileName: string;
  sizeBytes: number;
  sha256: string;
  uploadedAt: number;
  /** What the stand-in check reads from the file. The file itself is not kept. */
  extraction: Extraction;
};

export type StoredCheck = {
  id: string;
  startedAt: number;
  /** How each document read, as it was when the check started. Not part of the signed report. */
  extraction: Pick<Extraction, "type" | "status" | "suspectedInstructions">[];
  signed: SignedCheck;
};

export type StoredFinancing = {
  id: string;
  bank: Bank;
  /** Against the title, or against the invoice alone (#43). */
  instrument: "title" | "invoice";
  status: "open" | "pledged" | "declined";
  reasonCode?: "already_financed" | "verification_failed" | "credit_declined" | "other";
  at: number;
  /** When the stand-in bank declines: set for a shipment that is already financed. */
  declinesAt?: number;
};

export type StoredListing = {
  id: string;
  settlement: "atomic_swap" | "bank_confirmed";
  buyer: Organisation;
  buyerBank?: Bank;
  /** Mode B: whole tUSD-D, public on Cardano. */
  price?: string;
  /** Mode B: the part of the price that goes to the lender of a pledged title. Public on Cardano. */
  lenderAmount?: string;
  /** Mode B: the buyer's Buy, once its wallet has asked for one. */
  buyTx?: StoredTx;
  /** Mode A: all that Cardano gets of the terms. */
  termsHash?: string;
  createdAt: number;
  expiresAt: number;
  /** A pledged title waits for its lender. The stand-in lender approves by itself at this time. */
  lenderApprovesAt?: number;
  listTx?: StoredTx;
  /** The List transaction has been applied to the title. */
  listed?: boolean;
  cancelTx?: StoredTx;
  cancelledAt?: number;
  /** Mode A: the exporter said the money has arrived. */
  fundsConfirmedAt?: number;
  releaseTx?: StoredTx;
  soldAt?: number;
};

export type StoredTitle = {
  id: string;
  carrierOrg: string;
  holder: Organisation;
  request: Omit<TitleIssueRequest, "holderOrganisationId">;
  docSalt: string;
  documentSha256: string;
  issue: StoredTx;
  pledged: boolean;
  listed: boolean;
  /** `approvedAt`: the carrier has approved, and the holder's own wallet has yet to sign (#47). */
  surrenderRequest?: { id: string; requestedAt: number; approvedAt?: number };
  surrender?: StoredTx;
  /** A transfer that is not final yet. */
  transfer?: { tx: StoredTx; to: Organisation };
  /** Organisations that held the title before. They may still read it, as a party to its history. */
  formerHolders: string[];
  /** Everything after the issue and before a surrender. */
  history: HistoryEntry[];
  /** Off-chain records of the exporter's trade. The latest document of each type. */
  documents: Partial<Record<DocumentType, StoredDocument>>;
  /** Oldest first. */
  checks: StoredCheck[];
  financing: StoredFinancing[];
  /** Oldest first; only the last can still be open. */
  listings: StoredListing[];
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

export type Store = {
  titles: StoredTitle[];
  transactions: Map<string, StoredTx>;
  apiKeys: ApiKey[];
  /** Answers already given, by organisation and idempotency key. */
  idempotent: Map<string, unknown>;
  /** The importer's wallet (see `wallet.ts`): the linked key by organisation, open nonces, demo requests. */
  wallets: Map<string, StoredWallet>;
  walletChallenges: Map<string, StoredChallenge>;
  tusdRequests: StoredTusdRequest[];
  /** The consortium admin's records (see `admin.ts`), made on first use. */
  admin?: AdminState;
};

export const fakeHash = (tag: string) =>
  createHash("sha256").update(`clearshade-stand-in:${tag}`).digest("hex");

/** A made-up ID in the form of a UUID, the same each time for the same tag. */
export const fakeUuid = (tag: string) => {
  const h = fakeHash(`uuid:${tag}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const iso = (at: number) => new Date(at).toISOString();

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
  check?: "pass" | "fail" | "review";
  /** Banks asked for finance, in the order they were asked. */
  financing?: { bank: "a" | "b"; status: StoredFinancing["status"] }[];
  listing?: StoredListing["settlement"];
  /** Mode B: the price, when it is not the usual one. */
  price?: string;
};

/** What the stand-in lender of a pledged title is owed out of a Mode B price: seven tenths. */
export const lenderShare = (price: string) => String((BigInt(price) * 7n) / 10n);

const SEEDS: Seed[] = [
  // The newest first, as the list shows them.
  {
    // The demonstration's atomic swap: pledged, and offered to the importer for tUSD-D.
    bl: "SOLU2612050023",
    vessel: "Lanka Meridian",
    voyage: "113E",
    from: "LKCMB",
    to: "DEHAM",
    consignee: "Hanse Tea Import GmbH",
    container: "HLXU500500",
    holder: ORGANISATIONS.exporter,
    issuedDaysAgo: 0.6,
    state: "listed-pledged",
    check: "pass",
    financing: [{ bank: "a", status: "pledged" }],
    listing: "atomic_swap",
    price: "50000",
  },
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
    check: "pass",
    financing: [{ bank: "a", status: "pledged" }],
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
    check: "pass",
    listing: "atomic_swap",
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
    check: "pass",
    financing: [{ bank: "a", status: "pledged" }],
    listing: "bank_confirmed",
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
    check: "pass",
    financing: [
      { bank: "b", status: "declined" },
      { bank: "a", status: "pledged" },
    ],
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
    check: "review",
    financing: [{ bank: "a", status: "open" }],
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
    // A title sold to the importer was the first exporter's before.
    formerHolders: withImporter ? [ORGANISATIONS.exporter.id] : [],
    history,
    documents: {},
    checks: [],
    financing: (seed.financing ?? []).map((request, index) => ({
      id: fakeUuid(`${tag}:financing:${index}`),
      bank: BANKS[request.bank],
      instrument: "title" as const,
      status: request.status,
      ...(request.status === "declined" ? { reasonCode: "credit_declined" as const } : {}),
      at: issuedAt + (2 + index * 0.4) * HOUR,
    })),
    listings: seed.listing
      ? [
          {
            id: fakeUuid(`${tag}:listing`),
            settlement: seed.listing,
            buyer: ORGANISATIONS.importer,
            ...(seed.listing === "atomic_swap"
              ? {
                  price: seed.price ?? "48500",
                  lenderAmount: pledged ? lenderShare(seed.price ?? "48500") : "0",
                }
              : { buyerBank: BANKS.c, termsHash: fakeHash(`${tag}:terms`) }),
            createdAt: issuedAt + 4.5 * HOUR,
            expiresAt: now + 5 * DAY,
            listTx: {
              id: `tx-${fakeHash(`${tag}:list-id`).slice(0, 12)}`,
              purpose: "list" as const,
              txHash: fakeHash(`${tag}:listed`),
              builtAt: issuedAt + 5 * HOUR - CONFIRMED_AFTER,
            },
            listed: true,
          },
        ]
      : [],
  };
}

/* Documents and checks: used by the seed here and by the uploads in `trade.ts`. */

export function documentFrom(
  type: DocumentType,
  fileName: string,
  bytes: Uint8Array,
  uploadedAt: number,
  id: string = randomUUID(),
): StoredDocument {
  return {
    id,
    type,
    fileName,
    sizeBytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    uploadedAt,
    extraction: extract(type, bytes),
  };
}

/** Runs the stand-in check on the title's documents as they are now. All four must be there. */
export function checkFrom(title: StoredTitle, startedAt: number, id: string = randomUUID()): StoredCheck {
  const documents = Object.values(title.documents);
  return {
    id,
    startedAt,
    extraction: documents.map(({ extraction }) => ({
      type: extraction.type,
      status: extraction.status,
      suspectedInstructions: extraction.suspectedInstructions,
    })),
    signed: runCheck(
      title.id,
      documents.map(({ type, sha256, extraction }) => ({ type, sha256, extraction })),
      {
        title: { vessel: title.request.vessel.name, voyage: title.request.voyage },
        presentationDate: iso(startedAt).slice(0, 10),
      },
      iso(startedAt),
    ),
  };
}

export const sampleTitleOf = (title: StoredTitle): SampleTitle => ({
  blNumber: title.request.blNumber,
  vessel: title.request.vessel.name,
  voyage: title.request.voyage,
  portOfLoading: title.request.portOfLoading,
  portOfDischarge: title.request.portOfDischarge,
  shipper: title.request.shipper.name,
  consignee: title.request.consignee.name,
  shippedOnBoardDate: title.request.shippedOnBoardDate,
});

/** Which sample documents give a seeded title the check outcome it is meant to have. */
const SAMPLES_FOR: Record<NonNullable<Seed["check"]>, SampleName[]> = {
  pass: ["invoice", "packing-list", "bill-of-lading", "lc-terms"],
  fail: ["invoice-over-amount", "packing-list", "bill-of-lading", "lc-terms"],
  review: ["invoice", "packing-list", "bill-of-lading-scanned", "lc-terms"],
};
const SAMPLE_TYPE: Record<SampleName, DocumentType> = {
  invoice: "invoice",
  "invoice-over-amount": "invoice",
  "invoice-with-instruction": "invoice",
  "packing-list": "packing_list",
  "bill-of-lading": "bill_of_lading",
  "bill-of-lading-scanned": "bill_of_lading",
  "lc-terms": "lc_terms",
};

function seedCheck(title: StoredTitle, outcome: NonNullable<Seed["check"]>): void {
  const issuedAt = confirmedAt(title.issue);
  const tag = title.request.blNumber;
  for (const name of SAMPLES_FOR[outcome]) {
    const type = SAMPLE_TYPE[name];
    title.documents[type] = documentFrom(
      type,
      `${name}.pdf`,
      sampleDocument(name, sampleTitleOf(title)),
      issuedAt + 0.5 * HOUR,
      fakeUuid(`${tag}:document:${type}`),
    );
  }
  title.checks.push(checkFrom(title, issuedAt + 1 * HOUR, fakeUuid(`${tag}:check`)));
}

function seedStore(): Store {
  const now = Date.now();
  const titles = SEEDS.map((seed) => {
    const title = seedTitle(seed, now);
    if (seed.check) seedCheck(title, seed.check);
    return title;
  });
  const transactions = new Map<string, StoredTx>();
  for (const title of titles) {
    transactions.set(title.issue.id, title.issue);
    if (title.surrender) transactions.set(title.surrender.id, title.surrender);
    for (const listing of title.listings)
      if (listing.listTx) transactions.set(listing.listTx.id, listing.listTx);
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
    wallets: new Map(),
    walletChallenges: new Map(),
    tusdRequests: [],
  };
}

// One store per server process. Kept on `globalThis` so a development reload does not empty it.
const slot = globalThis as typeof globalThis & { clearShadeStandIn?: Store };

export function store(): Store {
  slot.clearShadeStandIn ??= seedStore();
  settle(slot.clearShadeStandIn, Date.now());
  return slot.clearShadeStandIn;
}

/** A holder outside the platform is kept as an organisation whose ID is its key. */
const KEY_PREFIX = "key:";

/**
 * The key that holds a title for an organisation: the key of the wallet it has linked (the
 * importer, #47), or else a made-up one, like every hash here.
 */
export const holderKey = (organisation: Organisation) =>
  organisation.id.startsWith(KEY_PREFIX)
    ? organisation.id.slice(KEY_PREFIX.length)
    : (slot.clearShadeStandIn?.wallets.get(organisation.id)?.keyHash ??
      fakeHash(`holder-key:${organisation.id}`).slice(0, 56));

/** A holder or buyer named by key hash: one of the organisations here, or a key outside the platform. */
export const holderByKey = (keyHash: string): Organisation =>
  HOLDERS.find((organisation) => holderKey(organisation) === keyHash) ?? {
    id: `${KEY_PREFIX}${keyHash}`,
    name: `Key ${keyHash.slice(0, 8)}…`,
  };

/** Starts a stand-in transaction: from here on it is only a clock. */
export function startTx(
  data: Store,
  purpose: TxPurpose,
  builtAt: number,
  more: Partial<StoredTx> = {},
): StoredTx {
  const tx: StoredTx = {
    id: `tx-${randomUUID().slice(0, 12)}`,
    purpose,
    txHash: randomBytes(32).toString("hex"),
    builtAt,
    ...more,
  };
  data.transactions.set(tx.id, tx);
  return tx;
}

/** How long the stand-in lender takes to approve a listing, and the importer's bank to ask for a release. */
export const COUNTERPARTY_AFTER = 6000;

/** Applies what time has done: finished transfers, and each step of a listing. */
function settle(data: Store, now: number): void {
  for (const title of data.titles) {
    const transfer = title.transfer;
    if (transfer && isFinal(transfer.tx, now)) {
      delete title.transfer;
      if (!transfer.tx.refusal) moveTo(title, transfer.to, "transferred", transfer.tx);
    }

    const listing = title.listings.at(-1);
    if (!listing || listing.cancelledAt || listing.soldAt) continue;
    const withLender = title.pledged ? ["holder", "lender", "fee sponsor"] : undefined;

    // The lender of a pledged title approves; only then is the List transaction built.
    if (!listing.listTx && listing.lenderApprovesAt && now >= listing.lenderApprovesAt) {
      listing.listTx = startTx(
        data,
        "list",
        listing.lenderApprovesAt,
        withLender ? { signers: withLender } : {},
      );
      if (listing.settlement === "bank_confirmed") listing.termsHash ??= fakeHash(`${listing.id}:terms`);
    }
    if (listing.listTx && !listing.listed && isConfirmed(listing.listTx, now)) {
      listing.listed = true;
      title.listed = true;
      title.history.push({ kind: "listed", at: confirmedAt(listing.listTx), txHash: listing.listTx.txHash });
    }
    if (listing.cancelTx && isConfirmed(listing.cancelTx, now)) {
      listing.cancelledAt = confirmedAt(listing.cancelTx);
      title.listed = false;
      title.history.push({
        kind: "listing_cancelled",
        at: listing.cancelledAt,
        txHash: listing.cancelTx.txHash,
      });
      continue;
    }
    // Mode B: the buyer's wallet signed the Buy, and it is confirmed.
    if (listing.buyTx && isConfirmed(listing.buyTx, now)) {
      listing.soldAt = confirmedAt(listing.buyTx);
      title.listed = false;
      title.pledged = false;
      moveTo(title, listing.buyer, "sold", listing.buyTx);
      continue;
    }
    // Mode A: once the exporter has confirmed the money, the importer's bank asks for the release.
    const releaseAt = (listing.fundsConfirmedAt ?? Infinity) + COUNTERPARTY_AFTER;
    if (!listing.releaseTx && now >= releaseAt) {
      listing.releaseTx = startTx(data, "confirm_release", releaseAt, {
        signers: ["importer's bank", "holder", ...(title.pledged ? ["lender"] : []), "fee sponsor"],
      });
    }
    if (listing.releaseTx && isConfirmed(listing.releaseTx, now)) {
      listing.soldAt = confirmedAt(listing.releaseTx);
      title.listed = false;
      title.pledged = false;
      moveTo(title, listing.buyer, "sold", listing.releaseTx);
    }
  }
}

function moveTo(title: StoredTitle, holder: Organisation, kind: string, tx: StoredTx): void {
  title.formerHolders.push(title.holder.id);
  title.holder = holder;
  title.history.push({ kind, at: confirmedAt(tx), txHash: tx.txHash });
}

export function resetStore(): void {
  slot.clearShadeStandIn = seedStore();
}

export function statusOf(title: StoredTitle, now: number): string {
  if (!isConfirmed(title.issue, now)) return "issuing";
  if (title.surrender && isConfirmed(title.surrender, now)) return "retired";
  if (title.surrenderRequest) return "surrender_requested";
  if (title.listed) return "listed";
  if (title.pledged) return "pledged";
  return "active";
}

export function summary(title: StoredTitle, now: number) {
  const status = statusOf(title, now);
  return {
    id: title.id,
    status,
    pledged: title.pledged,
    listed: title.listed,
    blNumber: title.request.blNumber,
    vessel: { name: title.request.vessel.name },
    voyage: title.request.voyage,
    holder: {
      organisationId: title.holder.id,
      name: title.holder.name,
      keyHash: holderKey(title.holder),
    },
    issuedAt: new Date(confirmedAt(title.issue)).toISOString(),
    issueTxHash: title.issue.txHash,
    ...(title.surrenderRequest && status === "surrender_requested"
      ? {
          surrenderRequest: {
            id: title.surrenderRequest.id,
            requestedAt: new Date(title.surrenderRequest.requestedAt).toISOString(),
            ...(title.surrenderRequest.approvedAt
              ? { approvedAt: new Date(title.surrenderRequest.approvedAt).toISOString() }
              : {}),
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

  const listing = title.listings.at(-1);
  const pending = [
    title.transfer?.tx,
    listing?.buyTx,
    listing?.releaseTx,
    listing?.cancelTx,
    listing?.listTx,
    title.surrender,
    title.issue,
  ].find((tx) => tx && !isFinal(tx, now));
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

export type Viewer = { organisationId: string; role: string };

/** Whether the title is in the viewer's list: the carrier's issues, or a holder's own titles. */
const isOwn = (title: StoredTitle, viewer: Viewer) =>
  title.carrierOrg === viewer.organisationId || title.holder.id === viewer.organisationId;

/** A former holder is a party to the title's history, so it may still open the title. */
export const canSee = (title: StoredTitle, viewer: Viewer) =>
  isOwn(title, viewer) || title.formerHolders.includes(viewer.organisationId);

export const PAGE_SIZE = 8;

export function listTitles(viewer: Viewer, status: string | null, cursor: string | null) {
  const now = Date.now();
  const visible = store()
    .titles.filter((title) => isOwn(title, viewer))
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

/** The stored title itself, for the parts of the stand-in that need more than its public view. */
export function findStoredTitle(viewer: Viewer, id: string): StoredTitle | undefined {
  return store().titles.find((candidate) => candidate.id === id && canSee(candidate, viewer));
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
    formerHolders: [],
    history: [],
    documents: {},
    checks: [],
    financing: [],
    listings: [],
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

/* Transfers */

/**
 * What a Cardano node answers when a script refuses a transaction. Made up for the stand-in, in the
 * node's style; the real text comes from the node through #38.
 */
const refusalFor = (title: StoredTitle): Refusal => ({
  title: "The Cardano node rejected the transaction.",
  detail: "The title is pledged, so the title contract refused the transfer.",
  nodeMessage: [
    "ShelleyTxValidationError ShelleyBasedEraConway (ApplyTxError (ConwayUtxowFailure (UtxoFailure",
    "(UtxosFailure (ValidationTagMismatch (IsValid True) (FailedUnexpectedly (PlutusFailure",
    `"The PlutusV3 script failed. Script hash: ${fakeHash("title-script").slice(0, 56)}`,
    `Purpose: Spending. Title: ${title.id}`,
    "Trace: title.spend: Transfer",
    "Trace: a pledged title cannot be transferred",
    "The machine terminated because of an error, either from a built-in function or from an",
    `explicit use of 'error'."))))) :| []))`,
  ].join("\n"),
});

/** Whether a sale of this title is still under way: proposed, listed, or being released. */
export const listingInProgress = (title: StoredTitle) => {
  const listing = title.listings.at(-1);
  return listing !== undefined && !listing.cancelledAt && !listing.soldAt;
};

export type TransferOutcome =
  | { ok: true; answer: { transactionId: string; txHash: string } }
  | {
      ok: false;
      reason: "not-found" | "not-holder" | "same-holder" | "unknown-recipient" | "busy" | "state";
    };

export function transferTitle(
  viewer: Viewer,
  titleId: string,
  to: { organisationId?: string | undefined; keyHash?: string | undefined },
): TransferOutcome {
  const data = store();
  const now = Date.now();
  const title = data.titles.find((candidate) => candidate.id === titleId && canSee(candidate, viewer));
  if (!title) return { ok: false, reason: "not-found" };
  if (title.holder.id !== viewer.organisationId) return { ok: false, reason: "not-holder" };

  const recipient = to.keyHash
    ? holderByKey(to.keyHash)
    : HOLDERS.find((organisation) => organisation.id === to.organisationId);
  if (!recipient) return { ok: false, reason: "unknown-recipient" };
  if (recipient.id === title.holder.id) return { ok: false, reason: "same-holder" };

  const status = statusOf(title, now);
  if (title.transfer || status === "issuing") return { ok: false, reason: "busy" };
  // A sale that is proposed, listed or being released holds the title.
  if (status === "retired" || status === "surrender_requested" || title.listed || listingInProgress(title))
    return { ok: false, reason: "state" };

  // The stand-in runs in demo mode: a pledged title's transfer is sent, and the node refuses it.
  const tx = startTx(data, "transfer", now, title.pledged ? { refusal: refusalFor(title) } : {});
  title.transfer = { tx, to: recipient };
  return { ok: true, answer: { transactionId: tx.id, txHash: tx.txHash } };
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
