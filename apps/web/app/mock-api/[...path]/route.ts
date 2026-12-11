import { createHash } from "node:crypto";

import { TitleIssueRequest } from "@clearshade/shared";
import { NextResponse, type NextRequest } from "next/server";

import { config } from "@/lib/config";
import type { Role } from "@/lib/nav";

import {
  addRegistryWitness,
  buildRegistryUpdate,
  chainRegistry,
  findRegistryUpdate,
  health,
  isRegistryUpdateTx,
  listAudit,
  listMemberNames,
  listRegistryUpdates,
  midnightMembers,
  practiceWitness,
} from "../admin";
import {
  addWitness,
  approveSurrenderFor,
  buildBuy,
  buildSurrender,
  chainTitle,
  findOffer,
  listHeldTitles,
  listOffers,
  requestSurrender,
} from "../importer";
import { isSampleName, sampleDocument } from "../sample-documents";
import {
  createApiKey,
  findStoredTitle,
  findTitle,
  findTransaction,
  issueTitle,
  listApiKeys,
  listTitles,
  once,
  ORGANISATIONS,
  organisationsWithRole,
  resetStore,
  revokeApiKey,
  sampleTitleOf,
  transferTitle,
} from "../store";
import {
  cancelListing,
  confirmFunds,
  createFinancingRequest,
  createListing,
  findCheck,
  findListing,
  isDocumentType,
  bankView,
  listBanks,
  listChecks,
  listDocuments,
  listEvents,
  listFinancingRequests,
  listOwnListings,
  startCheck,
  uploadDocument,
} from "../trade";
import { linkedWallet, linkWallet, requestTusd, walletChallenge } from "../wallet";

/*
 * STAND-IN for the platform API: sessions (#15), the title, transaction and API-key endpoints the
 * carrier and exporter portals use (#32), and the exporter's documents, checks, financing requests
 * and listings (#41, #42, #43). Delete this folder when those are merged.
 *
 * It exists so the screens can be built and shown before the API exists. It answers only when
 * no API URL is configured (`NEXT_PUBLIC_API_URL` unset); with a real API configured every path
 * here is a 404. It protects nothing: the users and titles are fictional (see `../store.ts`), the
 * cookie is just a user ID, and nothing reaches a chain.
 * It copies the API's contract (httpOnly cookie, CSRF header on POST, problem details) so that the
 * client code written against it works unchanged against the real thing.
 */

type StandInUser = {
  id: string;
  name: string;
  email: string;
  organisation: { id: string; name: string };
  role: Role;
};

const USERS: StandInUser[] = [
  {
    id: "demo-carrier",
    name: "Nimal Perera",
    email: "nimal@serendib-lines.example",
    organisation: ORGANISATIONS.carrier,
    role: "carrier",
  },
  {
    id: "demo-exporter",
    name: "Ayesha Fernando",
    email: "ayesha@ceylon-leaf.example",
    organisation: ORGANISATIONS.exporter,
    role: "exporter",
  },
  {
    id: "demo-importer",
    name: "Jonas Weber",
    email: "jonas@hanse-tea.example",
    organisation: ORGANISATIONS.importer,
    role: "importer",
  },
  {
    id: "demo-admin",
    name: "Dilini Jayasuriya",
    email: "dilini@clearshade.example",
    organisation: ORGANISATIONS.admin,
    role: "admin",
  },
];

/** Not a secret: the one password the stand-in accepts for the fictional users above. */
const STAND_IN_PASSWORD = "clearshade-demo";
const COOKIE = "cs_standin_session";

function problem(
  status: number,
  slug: string,
  title: string,
  request: NextRequest,
  detail?: string,
): NextResponse {
  const requestId = crypto.randomUUID();
  return NextResponse.json(
    {
      type: `urn:clearshade:problem:${slug}`,
      title,
      status,
      ...(detail ? { detail } : {}),
      instance: request.nextUrl.pathname,
      requestId,
    },
    { status, headers: { "content-type": "application/problem+json", "x-request-id": requestId } },
  );
}

function currentUser(request: NextRequest): StandInUser | undefined {
  const id = request.cookies.get(COOKIE)?.value;
  return USERS.find((user) => user.id === id);
}

function csrfFor(user: StandInUser): string {
  return `standin-csrf-${user.id}`;
}

function signedIn(user: StandInUser): NextResponse {
  const response = new NextResponse(null, { status: 204 });
  response.cookies.set(COOKIE, user.id, {
    httpOnly: true,
    sameSite: "strict",
    path: "/",
    maxAge: 8 * 60 * 60,
  });
  return response;
}

function route(request: NextRequest): string | undefined {
  if (!config.standIn) return undefined;
  return request.nextUrl.pathname.replace(/^\/mock-api/, "");
}

const TITLE = /^\/v1\/titles\/([0-9a-f]{64})$/;
const TITLE_SURRENDER = /^\/v1\/titles\/([0-9a-f]{64})\/surrender$/;
const TITLE_SURRENDER_TX = /^\/v1\/titles\/([0-9a-f]{64})\/surrender-transaction$/;
const TITLE_TRANSFER = /^\/v1\/titles\/([0-9a-f]{64})\/transfer$/;
const TITLE_DOCUMENTS = /^\/v1\/titles\/([0-9a-f]{64})\/documents$/;
const TITLE_CHECKS = /^\/v1\/titles\/([0-9a-f]{64})\/checks$/;
const TITLE_LISTINGS = /^\/v1\/titles\/([0-9a-f]{64})\/listings$/;
const CHECK = /^\/v1\/checks\/([\w-]{1,64})$/;
const LISTING = /^\/v1\/listings\/([\w-]{1,64})$/;
const LISTING_ACTION = /^\/v1\/listings\/([\w-]{1,64})\/(cancel|confirm-funds)$/;
const LISTING_BUY = /^\/v1\/listings\/([\w-]{1,64})\/buy-transaction$/;
const WITNESSES = /^\/v1\/transactions\/([\w-]{1,64})\/witnesses$/;
const CHAIN_TITLE = /^\/v1\/demo\/chain\/titles\/([0-9a-f]{64})$/;
const SAMPLE_DOCUMENT = /^\/v1\/demo\/sample-documents\/([0-9a-f]{64})\/([a-z-]{1,40})\.pdf$/;
const KEY_HASH = /^[0-9a-f]{56}$/;
const TRANSACTION = /^\/v1\/transactions\/([\w-]{1,64})$/;
const REGISTRY_UPDATE = /^\/v1\/admin\/registry-updates\/([\w-]{1,64})$/;
const API_KEY_REVOKE = /^\/v1\/api-keys\/([\w-]{1,64})\/revoke$/;

const viewerOf = (user: StandInUser) => ({ organisationId: user.organisation.id, role: user.role });

export function GET(request: NextRequest): NextResponse {
  const path = route(request);
  if (path === undefined) return problem(404, "not-found", "Not found", request);

  const user = currentUser(request);
  if (path === "/v1/auth/session") {
    if (!user) return problem(401, "unauthenticated", "Not signed in", request);
    const { organisation, role, ...person } = user;
    return NextResponse.json({
      user: person,
      organisation,
      role,
      csrfToken: csrfFor(user),
      demoMode: true,
      orgAdmin: true,
    });
  }
  if (path === "/v1/auth/demo-users")
    return NextResponse.json(
      USERS.map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        organisation: candidate.organisation.name,
        role: candidate.role,
      })),
    );

  // Everything below is for a signed-in user.
  if (!user) return problem(401, "unauthenticated", "Not signed in", request);
  const query = request.nextUrl.searchParams;

  if (path === "/v1/titles") {
    // With a holder: the titles that key holds (#47). Without: the caller's own list.
    if (query.has("holder")) {
      const outcome = listHeldTitles(viewerOf(user), query.get("holder"));
      return outcome.ok
        ? NextResponse.json(outcome.answer)
        : problem(400, "validation-error", "The titles could not be listed", request, outcome.detail);
    }
    return NextResponse.json(listTitles(viewerOf(user), query.get("status"), query.get("cursor")));
  }
  const title = TITLE.exec(path);
  if (title) {
    const found = findTitle(viewerOf(user), title[1]!);
    // An unrelated organisation gets the same answer as for a title that does not exist.
    return found ? NextResponse.json(found) : problem(404, "not-found", "Not found", request);
  }
  const transaction = TRANSACTION.exec(path);
  if (transaction) {
    const found = findTransaction(transaction[1]!);
    return found ? NextResponse.json(found) : problem(404, "not-found", "Not found", request);
  }
  if (path === "/v1/organisations") return NextResponse.json(organisationsWithRole(query.get("role")));
  if (path === "/v1/api-keys") return NextResponse.json(listApiKeys(user.organisation.id));

  // The exporter's trade. Each list holds only the caller's own organisation's records.
  const viewer = viewerOf(user);
  const notFound = () => problem(404, "not-found", "Not found", request);
  if (path === "/v1/checks") return NextResponse.json(listChecks(viewer, query.get("titleId")));
  if (path === "/v1/financing-requests") return NextResponse.json(listFinancingRequests(viewer));
  if (path === "/v1/listings") {
    // With a buyer: the offers addressed to that key (#47). Without: the caller's own sales.
    if (!query.has("buyer")) return NextResponse.json(listOwnListings(viewer, query.get("titleId")));
    const outcome = listOffers(viewer, query.get("buyer"));
    if (outcome.ok) return NextResponse.json(outcome.answer);
    return outcome.reason === "forbidden"
      ? problem(403, "forbidden", "Only an importer reads offers", request, outcome.detail)
      : problem(400, "validation-error", "The offers could not be listed", request, outcome.detail);
  }
  // What Cardano would hold of a stand-in title. Stand-in only: the real titles are read from Cardano.
  const chain = CHAIN_TITLE.exec(path);
  if (chain) {
    const found = chainTitle(chain[1]!);
    return found ? NextResponse.json(found) : notFound();
  }
  // What Cardano would hold of the stand-in's registry. Stand-in only: the real one is read from Cardano.
  if (path === "/v1/demo/chain/registry") return NextResponse.json(chainRegistry());
  // The consortium admin's reads (issue #57). Every other role gets the same refusal for all of them.
  if (path.startsWith("/v1/admin/") || path === "/v1/demo/admin/practice-witness") {
    if (user.role !== "admin")
      return problem(403, "forbidden", "Only a consortium admin reads this", request);
    if (path === "/v1/admin/registry-updates") return NextResponse.json(listRegistryUpdates());
    const update = REGISTRY_UPDATE.exec(path);
    if (update) {
      const found = findRegistryUpdate(update[1]!);
      return found ? NextResponse.json(found) : notFound();
    }
    // A made-up witness for a made-up admin key. Stand-in only: the platform has no such call.
    if (path === "/v1/demo/admin/practice-witness") {
      const found = practiceWitness(query.get("update"), query.get("keyHash"));
      return found ? NextResponse.json(found) : notFound();
    }
    if (path === "/v1/admin/members") return NextResponse.json(listMemberNames());
    if (path === "/v1/admin/midnight-members") return NextResponse.json(midnightMembers());
    if (path === "/v1/admin/health") return NextResponse.json(health());
    if (path === "/v1/admin/audit-log") {
      const outcome = listAudit({
        actor: query.get("actor"),
        organisation: query.get("organisation"),
        action: query.get("action"),
        from: query.get("from"),
        to: query.get("to"),
        cursor: query.get("cursor"),
      });
      return outcome.ok
        ? NextResponse.json(outcome.answer)
        : problem(400, "validation-error", "The audit log could not be read", request, outcome.detail);
    }
    return notFound();
  }
  if (path === "/v1/banks") return NextResponse.json(listBanks(query.get("purpose")).map(bankView));
  if (path === "/v1/me/wallet") return NextResponse.json(linkedWallet(viewer));
  if (path === "/v1/events") {
    const limit = Number.parseInt(query.get("limit") ?? "10", 10) || 10;
    return NextResponse.json(listEvents(viewer, limit, query.get("titleId")));
  }
  const documents = TITLE_DOCUMENTS.exec(path);
  if (documents) {
    const found = listDocuments(viewer, documents[1]!);
    return found ? NextResponse.json(found) : notFound();
  }
  const check = CHECK.exec(path);
  if (check) {
    const found = findCheck(viewer, check[1]!);
    return found ? NextResponse.json(found) : notFound();
  }
  const listing = LISTING.exec(path);
  if (listing) {
    // An importer reads a listing as its buyer; everyone else as its seller.
    const found =
      user.role === "importer" ? findOffer(viewer, listing[1]!) : findListing(viewer, listing[1]!);
    return found ? NextResponse.json(found) : notFound();
  }

  // Fictional documents to try the upload with, made for the title asked about. Stand-in only.
  const sample = SAMPLE_DOCUMENT.exec(path);
  if (sample) {
    const stored = findStoredTitle(viewer, sample[1]!);
    const name = sample[2]!;
    if (!stored || !isSampleName(name)) return notFound();
    return new NextResponse(Buffer.from(sampleDocument(name, sampleTitleOf(stored))), {
      headers: {
        "content-type": "application/pdf",
        "content-disposition": `attachment; filename="${name}.pdf"`,
        "cache-control": "no-store",
      },
    });
  }

  return notFound();
}

const MAX_BL_PDF_BYTES = 10 * 1024 * 1024;
const PDF_MAGIC = "%PDF-";

/**
 * `POST /v1/titles/{id}/documents`. The API sends the PDF as the body, with `type` and `filename`
 * on the query. A multipart body (`type` and `document`) is still accepted.
 */
async function upload(request: NextRequest, user: StandInUser, titleId: string): Promise<NextResponse> {
  const key = request.headers.get("idempotency-key");
  if (!key) return problem(400, "idempotency-key-required", "Idempotency-Key is required", request);

  const contentType = request.headers.get("content-type") ?? "";
  let type: string | null;
  let name: string;
  let bytes: Buffer;
  if (contentType.includes("multipart/form-data")) {
    const form = await request.formData().catch(() => undefined);
    const part = form?.get("type");
    const document = form?.get("document");
    if (!isDocumentType(part) || !(document instanceof File))
      return problem(400, "validation-error", "Expected the parts type and document", request);
    type = part;
    name = document.name;
    if (document.size > MAX_BL_PDF_BYTES)
      return problem(413, "payload-too-large", "The PDF is larger than 10 MB", request);
    bytes = Buffer.from(await document.arrayBuffer());
  } else {
    type = request.nextUrl.searchParams.get("type");
    const filename = request.nextUrl.searchParams.get("filename");
    if (!isDocumentType(type)) return problem(400, "validation-error", "Expected type on the query", request);
    name = filename && filename.trim() !== "" ? filename : `${type}.pdf`;
    bytes = Buffer.from(await request.arrayBuffer());
    if (bytes.length > MAX_BL_PDF_BYTES)
      return problem(413, "payload-too-large", "The PDF is larger than 10 MB", request);
  }
  if (!isDocumentType(type)) return problem(400, "validation-error", "Expected type on the query", request);
  if (!bytes.subarray(0, 1024).includes(PDF_MAGIC))
    return problem(415, "unsupported-media-type", "The document is not a PDF", request);

  const outcome = once(user.organisation.id, key, () =>
    uploadDocument(viewerOf(user), titleId, type, { name, bytes }),
  );
  if (outcome.ok) return NextResponse.json(outcome.answer, { status: 201 });
  return outcome.reason === "not-found"
    ? problem(404, "not-found", "Not found", request)
    : problem(403, "forbidden", "Only the holder uploads documents for a title", request);
}

/** `POST /v1/titles`: multipart, `data` (the bill as JSON) and `document` (the PDF). */
async function issue(request: NextRequest, user: StandInUser): Promise<NextResponse> {
  if (user.role !== "carrier") return problem(403, "forbidden", "Only a carrier issues titles", request);
  const key = request.headers.get("idempotency-key");
  if (!key) return problem(400, "idempotency-key-required", "Idempotency-Key is required", request);

  const form = await request.formData().catch(() => undefined);
  const data = form?.get("data");
  const document = form?.get("document");
  if (typeof data !== "string" || !(document instanceof File))
    return problem(400, "validation-error", "Expected the parts data and document", request);

  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return problem(400, "validation-error", "The data part is not JSON", request);
  }
  const parsed = TitleIssueRequest.safeParse(json);
  if (!parsed.success) {
    const response = problem(400, "validation-error", "The bill of lading details are not valid", request);
    const body = (await response.json()) as Record<string, unknown>;
    return NextResponse.json(
      {
        ...body,
        errors: parsed.error.issues.map((item) => ({ path: item.path.join("."), message: item.message })),
      },
      { status: 400, headers: response.headers },
    );
  }

  if (document.size > MAX_BL_PDF_BYTES)
    return problem(413, "payload-too-large", "The PDF is larger than 10 MB", request);
  const bytes = Buffer.from(await document.arrayBuffer());
  if (!bytes.subarray(0, 1024).includes(PDF_MAGIC))
    return problem(415, "unsupported-media-type", "The document is not a PDF", request);

  const answer = once(user.organisation.id, key, () =>
    issueTitle(viewerOf(user), parsed.data, createHash("sha256").update(bytes).digest("hex")),
  );
  if (!answer) return problem(400, "validation-error", "Unknown holder organisation", request);
  return NextResponse.json(answer, { status: 202 });
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const path = route(request);
  if (path === undefined) return problem(404, "not-found", "Not found", request);

  // The two multipart calls are handled before the body is read as JSON.
  const documents = TITLE_DOCUMENTS.exec(path);
  if (path === "/v1/titles" || documents) {
    const sender = currentUser(request);
    if (!sender) return problem(401, "unauthenticated", "Not signed in", request);
    if (request.headers.get("x-csrf-token") !== csrfFor(sender))
      return problem(403, "csrf-failed", "CSRF check failed", request);
    return documents ? upload(request, sender, documents[1]!) : issue(request, sender);
  }

  const body: unknown = await request.json().catch(() => undefined);
  const field = (name: string): string | undefined => {
    const value =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>)[name] : undefined;
    return typeof value === "string" ? value : undefined;
  };

  if (path === "/v1/auth/sign-in") {
    const user = USERS.find((candidate) => candidate.email === field("email")?.toLowerCase());
    // One answer for a wrong email and a wrong password, as the real API gives.
    if (!user || field("password") !== STAND_IN_PASSWORD)
      return problem(401, "unauthenticated", "Sign-in failed", request);
    return signedIn(user);
  }
  if (path === "/v1/auth/demo-sign-in") {
    const user = USERS.find((candidate) => candidate.id === field("userId"));
    if (!user) return problem(400, "validation-error", "Unknown demo user", request);
    return signedIn(user);
  }

  // Everything below needs a session and its CSRF token, as on the real API.
  const user = currentUser(request);
  if (path === "/v1/auth/sign-out") {
    const response = new NextResponse(null, { status: 204 });
    response.cookies.delete(COOKIE);
    return response;
  }
  if (!user) return problem(401, "unauthenticated", "Not signed in", request);
  if (request.headers.get("x-csrf-token") !== csrfFor(user))
    return problem(403, "csrf-failed", "CSRF check failed", request);

  if (path === "/v1/demo/reset") {
    resetStore();
    return new NextResponse(null, { status: 204 });
  }

  const surrender = TITLE_SURRENDER.exec(path);
  if (surrender) {
    const key = request.headers.get("idempotency-key");
    if (!key) return problem(400, "idempotency-key-required", "Idempotency-Key is required", request);
    // The holder asks; the carrier approves (DESIGN §8.2).
    if (user.role !== "carrier") {
      const asked = once(user.organisation.id, key, () => requestSurrender(viewerOf(user), surrender[1]!));
      if (asked.ok) return NextResponse.json(asked.answer, { status: 202 });
      return asked.reason === "not-found"
        ? problem(404, "not-found", "Not found", request)
        : problem(409, "conflict", "The title cannot be surrendered", request, asked.detail);
    }
    const outcome = once(user.organisation.id, key, () =>
      approveSurrenderFor(viewerOf(user), surrender[1]!, field("requestId")),
    );
    if (outcome.ok) return NextResponse.json(outcome.answer, { status: 202 });
    if (outcome.reason === "not-found") return problem(404, "not-found", "Not found", request);
    return problem(
      409,
      "conflict",
      "The title cannot be surrendered",
      request,
      outcome.reason === "not-free"
        ? "Only an active, unpledged title can be surrendered."
        : "There is no open surrender request with this ID.",
    );
  }

  const transfer = TITLE_TRANSFER.exec(path);
  if (transfer) {
    const key = request.headers.get("idempotency-key");
    if (!key) return problem(400, "idempotency-key-required", "Idempotency-Key is required", request);
    const keyHash = field("newHolder");
    const organisationId = field("newHolderOrganisationId");
    // Exactly one of the two names the new holder.
    if ((keyHash === undefined) === (organisationId === undefined) || (keyHash && !KEY_HASH.test(keyHash)))
      return problem(400, "validation-error", "Name the new holder by organisation or by key hash", request);
    const outcome = once(user.organisation.id, key, () =>
      transferTitle(viewerOf(user), transfer[1]!, { keyHash, organisationId }),
    );
    if (outcome.ok) return NextResponse.json(outcome.answer, { status: 202 });
    switch (outcome.reason) {
      case "not-found":
        return problem(404, "not-found", "Not found", request);
      case "not-holder":
        return problem(403, "forbidden", "Only the holder transfers a title", request);
      case "unknown-recipient":
        return problem(400, "validation-error", "Unknown organisation", request);
      case "same-holder":
        return problem(400, "validation-error", "The new holder already holds the title", request);
      case "busy":
        return problem(
          409,
          "conflict",
          "The title cannot be transferred",
          request,
          "Another transaction for this title is in progress.",
        );
      case "state":
        return problem(
          409,
          "conflict",
          "The title cannot be transferred",
          request,
          "Only an active title that is not listed can be transferred.",
        );
    }
  }

  const viewer = viewerOf(user);
  const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  /** The answer to an action the stand-in refused. */
  const refused = (what: string, outcome: { reason: string; detail?: string }): NextResponse => {
    switch (outcome.reason) {
      case "not-found":
        return problem(404, "not-found", "Not found", request);
      case "not-holder":
        return problem(403, "forbidden", "Only the holder of the title can do this", request);
      case "invalid":
      case "unknown-bank":
        return problem(400, "validation-error", what, request, outcome.detail ?? "Unknown bank.");
      case "documents-missing":
        return problem(422, "documents-missing", what, request, outcome.detail);
      case "busy":
        return problem(409, "conflict", what, request, "Another transaction for this title is in progress.");
      default:
        return problem(409, "conflict", what, request, outcome.detail);
    }
  };
  const idempotent = <T>(action: () => T): T | NextResponse => {
    const key = request.headers.get("idempotency-key");
    if (!key) return problem(400, "idempotency-key-required", "Idempotency-Key is required", request);
    return once(user.organisation.id, key, action);
  };

  const checks = TITLE_CHECKS.exec(path);
  if (checks) {
    const outcome = idempotent(() => startCheck(viewer, checks[1]!));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 202 })
      : refused("The check could not be started", outcome);
  }
  if (path === "/v1/financing-requests") {
    const outcome = idempotent(() => createFinancingRequest(viewer, record));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 201 })
      : refused("The financing request could not be sent", outcome);
  }
  const listings = TITLE_LISTINGS.exec(path);
  if (listings) {
    const outcome = idempotent(() => createListing(viewer, listings[1]!, record));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 202 })
      : refused("The title could not be listed", outcome);
  }
  const listingAction = LISTING_ACTION.exec(path);
  if (listingAction) {
    const [, listingId, action] = listingAction;
    if (action === "cancel") {
      const outcome = idempotent(() => cancelListing(viewer, listingId!));
      if (outcome instanceof NextResponse) return outcome;
      return outcome.ok
        ? NextResponse.json(outcome.answer, { status: outcome.answer.transactionId ? 202 : 200 })
        : refused("The listing could not be cancelled", outcome);
    }
    if (record.confirmed !== true)
      return problem(400, "validation-error", "The confirmation is required", request);
    const outcome = idempotent(() => confirmFunds(viewer, listingId!));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer)
      : refused("The confirmation could not be recorded", outcome);
  }

  // The importer's Buy (issue #47): built here, checked and signed in the importer's own wallet.
  const buy = LISTING_BUY.exec(path);
  if (buy) {
    const outcome = idempotent(() => buildBuy(viewer, buy[1]!, record));
    if (outcome instanceof NextResponse) return outcome;
    if (outcome.ok) return NextResponse.json(outcome.answer, { status: 201 });
    return outcome.reason === "forbidden"
      ? problem(403, "forbidden", "Only an importer pays for a title", request, outcome.detail)
      : outcome.reason === "busy"
        ? problem(409, "conflict", "The payment could not be prepared", request, outcome.detail)
        : refused("The payment could not be prepared", outcome);
  }
  // The holder's Surrender, once the carrier has approved: also signed in the importer's wallet.
  const surrenderTx = TITLE_SURRENDER_TX.exec(path);
  if (surrenderTx) {
    const outcome = idempotent(() => buildSurrender(viewer, surrenderTx[1]!));
    if (outcome instanceof NextResponse) return outcome;
    if (outcome.ok) return NextResponse.json(outcome.answer, { status: 201 });
    return outcome.reason === "not-found"
      ? problem(404, "not-found", "Not found", request)
      : problem(409, "conflict", "The surrender could not be prepared", request, outcome.detail);
  }
  // The consortium admin's registry update (issue #57).
  if (path.startsWith("/v1/admin/")) {
    if (user.role !== "admin") return problem(403, "forbidden", "Only a consortium admin does this", request);
    if (path !== "/v1/admin/registry-updates") return problem(404, "not-found", "Not found", request);
    const outcome = idempotent(() => buildRegistryUpdate(user.name, body));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 201 })
      : refused("The registry update could not be built", outcome);
  }
  const witnesses = WITNESSES.exec(path);
  // An admin's witness for a registry update. To anyone else the transaction does not exist.
  if (witnesses && isRegistryUpdateTx(witnesses[1]!)) {
    if (user.role !== "admin") return problem(404, "not-found", "Not found", request);
    const outcome = idempotent(() => addRegistryWitness(witnesses[1]!, record));
    if (outcome instanceof NextResponse) return outcome;
    if (outcome.ok) return NextResponse.json(outcome.answer, { status: 202 });
    return outcome.reason === "not-a-signer"
      ? problem(422, "witness-not-a-signer", "The signature was not accepted", request, outcome.detail)
      : refused("The signature was not accepted", outcome);
  }
  if (witnesses) {
    const outcome = idempotent(() => addWitness(viewer, witnesses[1]!, record));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 202 })
      : refused("The signature was not accepted", outcome);
  }

  // The importer's wallet (issue #47). The challenge and the link are not transactions: no key.
  const walletRefused = (what: string, outcome: { reason: string; detail: string }): NextResponse =>
    outcome.reason === "forbidden"
      ? problem(403, "forbidden", what, request, outcome.detail)
      : refused(what, outcome);
  if (path === "/v1/me/wallet/challenge") {
    const outcome = walletChallenge(viewer, record.address);
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 201 })
      : walletRefused("The wallet could not be linked", outcome);
  }
  if (path === "/v1/me/wallet") {
    const outcome = linkWallet(viewer, record);
    return outcome.ok
      ? NextResponse.json(outcome.answer)
      : walletRefused("The wallet could not be linked", outcome);
  }
  if (path === "/v1/demo/tusd-requests") {
    const outcome = idempotent(() => requestTusd(viewer, record.address));
    if (outcome instanceof NextResponse) return outcome;
    return outcome.ok
      ? NextResponse.json(outcome.answer, { status: 202 })
      : walletRefused("The request for test tUSD-D could not be sent", outcome);
  }

  if (path === "/v1/api-keys") {
    const name = field("name")?.trim();
    const scopes =
      typeof body === "object" && body !== null ? (body as Record<string, unknown>).scopes : undefined;
    if (!name || !Array.isArray(scopes) || !scopes.length || !scopes.every((s) => typeof s === "string"))
      return problem(400, "validation-error", "A key needs a name and at least one scope", request);
    return NextResponse.json(createApiKey(user.organisation.id, name.slice(0, 80), scopes), {
      status: 201,
    });
  }
  const revoke = API_KEY_REVOKE.exec(path);
  if (revoke) {
    return revokeApiKey(user.organisation.id, revoke[1]!)
      ? new NextResponse(null, { status: 204 })
      : problem(404, "not-found", "Not found", request);
  }
  return problem(404, "not-found", "Not found", request);
}
