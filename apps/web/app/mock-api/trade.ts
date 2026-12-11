import { randomUUID } from "node:crypto";

import { isDocumentType, DOCUMENT_TYPES, type DocumentType } from "./check-engine";
import {
  awaitsWallet,
  BANKS,
  canSee,
  checkFrom,
  confirmedAt,
  COUNTERPARTY_AFTER,
  DAY,
  documentFrom,
  fakeHash,
  holderByKey,
  holderKey,
  HOLDERS,
  HOUR,
  isConfirmed,
  isFinal,
  iso,
  lenderShare,
  listingInProgress,
  startTx,
  statusOf,
  store,
  type Bank,
  type StoredCheck,
  type StoredFinancing,
  type StoredListing,
  type StoredTitle,
  type Viewer,
} from "./store";

/*
 * STAND-IN for what an exporter does with a title: documents and checks (#41, #42), financing
 * requests, listings and the Mode A confirmation (#43). Delete with this folder when those are
 * merged.
 *
 * Two parties that do not exist here act by the clock so the screens can be followed to the end:
 * the lender of a pledged title approves a listing after a few seconds, and the importer's bank
 * asks for the release a few seconds after the exporter confirms the money. A financing request
 * stays "open": no bank node answers it.
 */

type Refused<Reason extends string> = { ok: false; reason: Reason; detail?: string };
type Outcome<Answer, Reason extends string> = { ok: true; answer: Answer } | Refused<Reason>;
const refuse = <Reason extends string>(reason: Reason, detail?: string): Refused<Reason> => ({
  ok: false,
  reason,
  ...(detail ? { detail } : {}),
});

const holds = (title: StoredTitle, viewer: Viewer) => title.holder.id === viewer.organisationId;
const visibleTitle = (viewer: Viewer, titleId: string) =>
  store().titles.find((candidate) => candidate.id === titleId && canSee(candidate, viewer));

/** The titles the viewer holds now. */
const heldBy = (viewer: Viewer) => store().titles.filter((title) => holds(title, viewer));
/** Titles whose off-chain records belong to the viewer: the ones it holds or has held. */
const tradedBy = (viewer: Viewer) =>
  store().titles.filter(
    (title) => holds(title, viewer) || title.formerHolders.includes(viewer.organisationId),
  );

/** Newest first, without the sort key. */
const newestFirst = <T>(rows: { at: number; item: T }[]): T[] =>
  rows.sort((a, b) => b.at - a.at).map((row) => row.item);

/* Documents */

export function listDocuments(viewer: Viewer, titleId: string) {
  const title = visibleTitle(viewer, titleId);
  if (!title) return undefined;
  return {
    items: DOCUMENT_TYPES.flatMap((type) => {
      const document = title.documents[type];
      return document
        ? [
            {
              id: document.id,
              type,
              fileName: document.fileName,
              sizeBytes: document.sizeBytes,
              sha256: document.sha256,
              uploadedAt: iso(document.uploadedAt),
            },
          ]
        : [];
    }),
  };
}

export function uploadDocument(
  viewer: Viewer,
  titleId: string,
  type: DocumentType,
  file: { name: string; bytes: Uint8Array },
): Outcome<{ documentId: string; sha256: string }, "not-found" | "not-holder"> {
  const title = visibleTitle(viewer, titleId);
  if (!title) return refuse("not-found");
  if (!holds(title, viewer)) return refuse("not-holder");
  const document = documentFrom(type, file.name.slice(0, 120), file.bytes, Date.now());
  // A new upload of a type becomes the latest version of it (#41).
  title.documents[type] = document;
  return { ok: true, answer: { documentId: document.id, sha256: document.sha256 } };
}

/* Checks */

const QUEUED_FOR = 1500;
const EXTRACTING_FOR = 3500;

function checkStatus(check: StoredCheck, now: number): "queued" | "extracting" | "completed" {
  const age = now - check.startedAt;
  return age < QUEUED_FOR ? "queued" : age < QUEUED_FOR + EXTRACTING_FOR ? "extracting" : "completed";
}

function checkSummary(title: StoredTitle, check: StoredCheck, now: number) {
  const status = checkStatus(check, now);
  return {
    id: check.id,
    titleId: title.id,
    blNumber: title.request.blNumber,
    status,
    ...(status === "completed" ? { outcome: check.signed.outcome } : {}),
    createdAt: iso(check.startedAt),
  };
}

export function startCheck(
  viewer: Viewer,
  titleId: string,
): Outcome<{ checkId: string }, "not-found" | "not-holder" | "documents-missing"> {
  const title = visibleTitle(viewer, titleId);
  if (!title) return refuse("not-found");
  if (!holds(title, viewer)) return refuse("not-holder");
  const missing = DOCUMENT_TYPES.filter((type) => !title.documents[type]);
  if (missing.length) return refuse("documents-missing", `Missing: ${missing.join(", ")}`);
  const check = checkFrom(title, Date.now());
  title.checks.push(check);
  return { ok: true, answer: { checkId: check.id } };
}

export function findCheck(viewer: Viewer, checkId: string) {
  const now = Date.now();
  for (const title of tradedBy(viewer)) {
    const check = title.checks.find((candidate) => candidate.id === checkId);
    if (!check) continue;
    const summary = checkSummary(title, check, now);
    if (summary.status !== "completed") return summary;
    const { report, reportHash, signature, publicKey } = check.signed;
    return {
      ...summary,
      report,
      reportHash,
      signature,
      publicKey,
      rulesetVersion: report.rulesetVersion,
      model: report.model,
      // Not part of the signed report: how each document read, and any text that addressed the reader.
      extraction: { documents: check.extraction },
    };
  }
  return undefined;
}

/** With a title: every check of that title. Without: the latest check of each title held. */
export function listChecks(viewer: Viewer, titleId: string | null) {
  const now = Date.now();
  const titles = titleId ? tradedBy(viewer).filter((title) => title.id === titleId) : heldBy(viewer);
  const rows = titles.flatMap((title) =>
    (titleId ? title.checks : title.checks.slice(-1)).map((check) => ({
      at: check.startedAt,
      item: checkSummary(title, check, now),
    })),
  );
  return { items: newestFirst(rows) };
}

/**
 * The terms of a bank-confirmed sale of an unpledged title, as the API takes them (#43): exactly
 * these four members, with no lender's share because there is no lender.
 */
function isModeATerms(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  const terms = value as Record<string, unknown>;
  const names = Object.keys(terms).sort().join(",");
  return (
    names === "currency,lender_amount,price,remittance_account" &&
    Number.isInteger(terms.price) &&
    (terms.price as number) >= 1 &&
    terms.lender_amount === 0 &&
    typeof terms.currency === "string" &&
    /^[A-Z]{3}$/.test(terms.currency) &&
    typeof terms.remittance_account === "string" &&
    terms.remittance_account.length >= 1 &&
    terms.remittance_account.length <= 64
  );
}

/* Banks and financing requests */

/**
 * A bank as the API names it (#43): its organisation's ID and its display name, which carries the
 * city. No key, no address, and no field of its own for the city.
 */
export const bankView = (bank: Bank): { id: string; name: string } => ({
  id: bank.id,
  name: `${bank.name} (${bank.city})`,
});

export function listBanks(purpose: string | null): Bank[] {
  if (purpose === "settlement") return [BANKS.c];
  return [BANKS.a, BANKS.b];
}

/**
 * A request about a shipment that a bank has already financed is declined after a few seconds, as
 * that bank's node would on finding the claim in the financing registry. Nothing else answers.
 */
function financingState(request: StoredFinancing, now: number) {
  if (request.status === "open" && request.declinesAt && now >= request.declinesAt)
    return { status: "declined" as const, reasonCode: "already_financed" as const };
  return { status: request.status, ...(request.reasonCode ? { reasonCode: request.reasonCode } : {}) };
}

export function listFinancingRequests(viewer: Viewer) {
  const now = Date.now();
  const rows = heldBy(viewer).flatMap((title) =>
    title.financing.map((request) => ({
      at: request.at,
      item: {
        id: request.id,
        titleId: title.id,
        blNumber: title.request.blNumber,
        bank: request.bank,
        instrument: request.instrument,
        ...financingState(request, now),
        createdAt: iso(request.at),
      },
    })),
  );
  return { items: newestFirst(rows) };
}

type FinancingBody = {
  instrument?: unknown;
  titleId?: unknown;
  bankOrganisationId?: unknown;
  checkId?: unknown;
  invoiceDocumentId?: unknown;
  consent?: unknown;
};

/** Field names that would carry a loan's terms. A financing request has none (DESIGN §8.6). */
const TERMS = /amount|price|tenor|rate|principal/i;

export function createFinancingRequest(
  viewer: Viewer,
  body: FinancingBody,
): Outcome<
  { id: string; status: "open" },
  "invalid" | "not-found" | "not-holder" | "unknown-bank" | "check" | "state" | "duplicate"
> {
  if (body.consent !== true) return refuse("invalid", "Consent is required.");
  if (Object.keys(body).some((key) => TERMS.test(key)))
    return refuse("invalid", "A financing request carries no amounts or terms.");
  const bank = [BANKS.a, BANKS.b].find((candidate) => candidate.id === body.bankOrganisationId);
  if (!bank) return refuse("unknown-bank");

  const now = Date.now();
  let title: StoredTitle | undefined;
  if (body.instrument === "title") {
    title = typeof body.titleId === "string" ? visibleTitle(viewer, body.titleId) : undefined;
    if (!title) return refuse("not-found");
    if (!holds(title, viewer)) return refuse("not-holder");
    const check = title.checks.find((candidate) => candidate.id === body.checkId);
    if (!check || checkStatus(check, now) !== "completed")
      return refuse("check", "The check is not a completed check of this title.");
    if (statusOf(title, now) !== "active" || listingInProgress(title))
      return refuse("state", "Only an active title can be offered as security.");
  } else if (body.instrument === "invoice") {
    title = heldBy(viewer).find((candidate) => candidate.documents.invoice?.id === body.invoiceDocumentId);
    if (!title) return refuse("not-found");
  } else {
    return refuse("invalid", "The instrument is title or invoice.");
  }

  const instrument = body.instrument;
  if (
    title.financing.some(
      (request) =>
        request.bank.id === bank.id &&
        request.instrument === instrument &&
        financingState(request, now).status === "open",
    )
  )
    return refuse("duplicate", "This bank already has an open request of this kind for the title.");

  const financed = title.pledged || title.financing.some((other) => other.status === "pledged");
  const request: StoredFinancing = {
    id: randomUUID(),
    bank,
    instrument,
    status: "open",
    at: now,
    ...(financed ? { declinesAt: now + COUNTERPARTY_AFTER } : {}),
  };
  title.financing.push(request);
  return { ok: true, answer: { id: request.id, status: "open" } };
}

/* Listings */

type ListingStatus = "awaiting_lender" | "pending" | "open" | "expired" | "cancelled" | "sold";

function listingStatus(listing: StoredListing, now: number): ListingStatus {
  if (listing.soldAt) return "sold";
  if (listing.cancelledAt) return "cancelled";
  if (!listing.listTx) return "awaiting_lender";
  if (!listing.listed) return "pending";
  // An expired listing is still on Cardano until someone cancels it.
  return now > listing.expiresAt ? "expired" : "open";
}

function listingView(title: StoredTitle, listing: StoredListing, now: number) {
  // A Buy counts once the buyer's wallet has signed it: before that it is only an offer to the wallet.
  const buyTx = listing.buyTx && !awaitsWallet(listing.buyTx) ? listing.buyTx : undefined;
  const pending = [buyTx, listing.releaseTx, listing.cancelTx, listing.listTx].find(
    (tx) => tx && !isFinal(tx, now),
  );
  // The transaction to show: the one under way, or the last one that finished.
  const latest = pending ?? buyTx ?? listing.releaseTx ?? listing.cancelTx ?? listing.listTx;
  return {
    id: listing.id,
    titleId: title.id,
    blNumber: title.request.blNumber,
    settlement: listing.settlement,
    status: listingStatus(listing, now),
    pledged: title.pledged,
    buyer: {
      ...(listing.buyer.id.startsWith("key:") ? {} : { name: listing.buyer.name }),
      keyHash: holderKey(listing.buyer),
    },
    ...(listing.buyerBank
      ? {
          buyerBank: bankView(listing.buyerBank),
        }
      : {}),
    ...(listing.price ? { price: listing.price } : {}),
    ...(listing.lenderAmount ? { lenderAmount: listing.lenderAmount } : {}),
    ...(listing.termsHash ? { termsHash: listing.termsHash } : {}),
    createdAt: iso(listing.createdAt),
    expiresAt: iso(listing.expiresAt),
    ...(listing.fundsConfirmedAt ? { fundsConfirmedAt: iso(listing.fundsConfirmedAt) } : {}),
    ...(latest ? { transactionId: latest.id } : {}),
    ...(listing.releaseTx ? { releaseTransactionId: listing.releaseTx.id } : {}),
  };
}

/** The viewer's own listings, newest first: on the titles it holds, and the ones it sold. */
export function listOwnListings(viewer: Viewer, titleId: string | null) {
  const now = Date.now();
  const rows = tradedBy(viewer)
    .filter((title) => !titleId || title.id === titleId)
    .flatMap((title) =>
      title.listings
        // A title that has moved on keeps only the sale that moved it.
        .filter((listing) => holds(title, viewer) || listing.soldAt)
        .map((listing) => ({ at: listing.createdAt, item: listingView(title, listing, now) })),
    );
  return { items: newestFirst(rows) };
}

function ownListing(viewer: Viewer, listingId: string) {
  for (const title of tradedBy(viewer)) {
    const listing = title.listings.find((candidate) => candidate.id === listingId);
    if (listing) return { title, listing };
  }
  return undefined;
}

export function findListing(viewer: Viewer, listingId: string) {
  const found = ownListing(viewer, listingId);
  return found ? listingView(found.title, found.listing, Date.now()) : undefined;
}

type ListingBody = {
  settlement?: unknown;
  buyerOrganisationId?: unknown;
  buyerKeyHash?: unknown;
  price?: unknown;
  expiresAt?: unknown;
  buyerBankOrganisationId?: unknown;
  terms?: unknown;
};

const MAX_LISTING_DAYS = 30;

export function createListing(
  viewer: Viewer,
  titleId: string,
  body: ListingBody,
): Outcome<
  { listingId: string; status: ListingStatus; transactionId?: string; txHash?: string },
  "invalid" | "not-found" | "not-holder" | "state" | "busy"
> {
  const data = store();
  const now = Date.now();
  const title = visibleTitle(viewer, titleId);
  if (!title) return refuse("not-found");
  if (!holds(title, viewer)) return refuse("not-holder");

  const status = statusOf(title, now);
  if (title.transfer || status === "issuing") return refuse("busy");
  if ((status !== "active" && status !== "pledged") || listingInProgress(title))
    return refuse("state", "Only an active or pledged title that is not already offered can be listed.");

  const buyer =
    typeof body.buyerKeyHash === "string" && /^[0-9a-f]{56}$/.test(body.buyerKeyHash)
      ? holderByKey(body.buyerKeyHash)
      : HOLDERS.find((organisation) => organisation.id === body.buyerOrganisationId);
  if (!buyer) return refuse("invalid", "Unknown buyer.");
  if (holderKey(buyer) === holderKey(title.holder))
    return refuse("invalid", "The buyer already holds the title.");

  const expiresAt = typeof body.expiresAt === "number" ? body.expiresAt : Number.NaN;
  if (!(expiresAt > now) || expiresAt > now + MAX_LISTING_DAYS * DAY)
    return refuse("invalid", `The expiry must be in the future and at most ${MAX_LISTING_DAYS} days away.`);

  const listing: StoredListing = {
    id: randomUUID(),
    settlement: "atomic_swap",
    buyer,
    createdAt: now,
    expiresAt,
  };
  if (body.settlement === "atomic_swap") {
    if (typeof body.price !== "string" || !/^[1-9]\d*$/.test(body.price))
      return refuse("invalid", "The price is a whole number above 0.");
    listing.price = body.price;
    // What the lender of a pledged title is owed comes out of the price first (DESIGN §7.2).
    listing.lenderAmount = title.pledged ? lenderShare(body.price) : "0";
  } else if (body.settlement === "bank_confirmed") {
    listing.settlement = "bank_confirmed";
    const bank = listBanks("settlement").find((candidate) => candidate.id === body.buyerBankOrganisationId);
    if (!bank) return refuse("invalid", "The buyer's bank is not in the registry.");
    listing.buyerBank = bank;
    // The platform never receives the Mode A terms of a pledged title: its lender sends only their hash.
    if (title.pledged && body.terms !== undefined)
      return refuse("invalid", "The terms of a pledged title's sale are not sent to the platform.");
    if (!title.pledged) {
      if (!isModeATerms(body.terms))
        return refuse(
          "invalid",
          "The terms of a title that is not pledged: price, lender_amount 0, currency and remittance_account.",
        );
      listing.termsHash = fakeHash(`${listing.id}:terms`);
    }
  } else {
    return refuse("invalid", "The settlement is atomic_swap or bank_confirmed.");
  }

  title.listings.push(listing);
  if (title.pledged) {
    listing.lenderApprovesAt = now + COUNTERPARTY_AFTER;
    return { ok: true, answer: { listingId: listing.id, status: "awaiting_lender" } };
  }
  listing.listTx = startTx(data, "list", now);
  return {
    ok: true,
    answer: {
      listingId: listing.id,
      status: "pending",
      transactionId: listing.listTx.id,
      txHash: listing.listTx.txHash,
    },
  };
}

export function cancelListing(
  viewer: Viewer,
  listingId: string,
): Outcome<
  { status: ListingStatus; transactionId?: string; txHash?: string },
  "not-found" | "not-holder" | "state" | "busy"
> {
  const data = store();
  const now = Date.now();
  const found = ownListing(viewer, listingId);
  if (!found) return refuse("not-found");
  const { title, listing } = found;
  if (!holds(title, viewer)) return refuse("not-holder");

  const status = listingStatus(listing, now);
  if (status === "sold" || status === "cancelled") return refuse("state", "This listing is already closed.");
  const buying = listing.buyTx !== undefined && !awaitsWallet(listing.buyTx) && !isFinal(listing.buyTx, now);
  if (listing.cancelTx || listing.releaseTx || buying || status === "pending") return refuse("busy");
  if (status === "awaiting_lender") {
    // Nothing is on Cardano yet, so there is nothing to undo there.
    listing.cancelledAt = now;
    return { ok: true, answer: { status: "cancelled" } };
  }
  listing.cancelTx = startTx(data, "cancel_listing", now);
  return {
    ok: true,
    answer: { status, transactionId: listing.cancelTx.id, txHash: listing.cancelTx.txHash },
  };
}

export function confirmFunds(
  viewer: Viewer,
  listingId: string,
): Outcome<{ fundsConfirmedAt: string }, "not-found" | "not-holder" | "state"> {
  const now = Date.now();
  const found = ownListing(viewer, listingId);
  if (!found) return refuse("not-found");
  const { title, listing } = found;
  if (!holds(title, viewer)) return refuse("not-holder");
  if (listing.settlement !== "bank_confirmed")
    return refuse("state", "Only a bank-confirmed sale is released on the seller's confirmation.");
  if (listingStatus(listing, now) !== "open" || listing.cancelTx)
    return refuse("state", "Only an open listing can be confirmed.");
  listing.fundsConfirmedAt ??= now;
  return { ok: true, answer: { fundsConfirmedAt: iso(listing.fundsConfirmedAt) } };
}

/* The event feed */

/** The viewer's feed, newest first. A stand-in for `GET /v1/events?order=desc&limit=&titleId=`. */
export function listEvents(viewer: Viewer, limit: number, titleId: string | null) {
  const now = Date.now();
  const events: { type: string; at: number; titleId: string; blNumber: string; txHash?: string }[] = [];
  for (const title of tradedBy(viewer)) {
    if (titleId && title.id !== titleId) continue;
    const about = { titleId: title.id, blNumber: title.request.blNumber };
    if (statusOf(title, now) !== "issuing")
      events.push({
        type: "title.issued",
        at: confirmedAt(title.issue),
        txHash: title.issue.txHash,
        ...about,
      });
    for (const entry of title.history)
      events.push({
        type: `title.${entry.kind}`,
        at: entry.at,
        ...(entry.txHash ? { txHash: entry.txHash } : {}),
        ...about,
      });
    if (title.surrender && isConfirmed(title.surrender, now))
      events.push({
        type: "title.surrendered",
        at: confirmedAt(title.surrender),
        txHash: title.surrender.txHash,
        ...about,
      });
    for (const check of title.checks)
      if (checkStatus(check, now) === "completed")
        events.push({ type: "check.completed", at: check.startedAt + QUEUED_FOR + EXTRACTING_FOR, ...about });
    for (const request of title.financing) {
      events.push({ type: "financing_request.sent", at: request.at, ...about });
      if (financingState(request, now).status === "declined")
        events.push({
          type: "financing_request.declined",
          at: request.declinesAt ?? request.at + 0.3 * HOUR,
          ...about,
        });
    }
    for (const listing of title.listings) {
      if (listing.lenderApprovesAt)
        events.push({ type: "listing.proposed", at: listing.createdAt, ...about });
      if (listing.fundsConfirmedAt)
        events.push({ type: "listing.funds_confirmed", at: listing.fundsConfirmedAt, ...about });
    }
  }
  const items = events
    .sort((a, b) => b.at - a.at)
    .slice(0, Math.max(1, Math.min(50, limit)))
    .map((event) => ({
      id: `ev-${event.titleId.slice(0, 8)}-${event.type}-${event.at}`,
      ...event,
      at: iso(event.at),
    }));
  return { items, nextCursor: null };
}

export { isDocumentType, listingStatus, listingView };
