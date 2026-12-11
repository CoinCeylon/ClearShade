/*
 * The bank node's client for the platform API (#30, step 6; DESIGN §8).
 *
 * What goes to the platform is public by design: a one-time key hash, a claim commitment, a
 * report hash, a date, a witness. This client has NO method that takes a loan amount, a client
 * reference or terms, and every request body is built from a strict schema below, so a field
 * that is not listed cannot be sent (DESIGN §9: "A bank node never sends loan amounts, client
 * data or terms to the platform").
 *
 * The paths are the ones in DESIGN §8.2. The transaction endpoints behind them are built by #32
 * and are not in the tree yet, so the response shapes read there are the least this node needs,
 * and loose about the rest. The event feed (#33), the B/L lookup and the decline (#43) are read
 * and written as the platform serves them: the decline's codes and the lookup's problem type
 * come from @clearshade/shared, which the platform uses too.
 */
import { randomUUID } from "node:crypto";

import { FinancingRequestDecline, PROBLEM_TYPES } from "@clearshade/shared";
import { z } from "zod";

/** Field names a request to the platform may never carry, at any depth. */
export const NEVER_SENT = [
  "amount",
  "loanAmount",
  "outstanding",
  "clientRef",
  "client",
  "terms",
  "tenorDays",
  "claimSecret",
  "nonce",
  "pepper",
  "shipmentKey",
  "memberSecret",
] as const;

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

/** The body of every POST this client makes. Strict: an extra field is an error, not a passenger. */
export const REQUEST_BODIES = {
  pledgeTransaction: z.strictObject({
    /** The one-time key hash that will hold the pledge. */
    lender: hex(28),
    /** blake2b-256("clearshade:claim" ‖ key ‖ nonce): opens only with the lender's nonce. */
    claimCommitment: hex(32),
    reportHash: hex(32),
    /** POSIX milliseconds. */
    enforceableAfter: z.number().int().positive(),
  }),
  witness: z.strictObject({
    /** A vkey witness set, CBOR as hex. */
    witness: z.string().regex(/^(?:[0-9a-f]{2})+$/),
  }),
  /**
   * A code only: the platform is never told why in words, and not whether the reason was credit.
   * `already_financed`, `verification_failed` or `declined`: the platform's own schema (#43).
   */
  decline: FinancingRequestDecline,
  /**
   * The lender's approval of a listing. Mode B: its share, in tUSD-D base units, which Cardano
   * shows by design. Mode A: the hash of the terms and nothing else.
   */
  listingApproval: z.union([
    z.strictObject({ lenderAmount: z.number().int().nonnegative() }),
    z.strictObject({ termsHash: hex(32) }),
  ]),
  /** The key that will hold the title after Enforce: a one-time key hash. */
  enforce: z.strictObject({ newHolder: hex(28) }),
  /** Mode A: blake2b-256 of the importer's bank's own payment reference. */
  release: z.strictObject({ paymentRef: hex(32) }),
  /** The demo faucet: test tUSD-D for an importer's wallet. A token quantity, not a loan amount. */
  tusdMint: z.strictObject({
    recipient: z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/),
    quantity: z.number().int().positive(),
  }),
  /** Burning a repayment where it was paid: the one-time key hash that holds it (#40). */
  tusdBurn: z.strictObject({ holder: hex(28) }),
} as const;

export type PledgeTransactionRequest = z.infer<typeof REQUEST_BODIES.pledgeTransaction>;

/* What the node reads back. Loose: the platform may add fields. */

export const PlatformEvent = z.looseObject({ id: z.string().min(1), type: z.string().min(1) });
export type PlatformEvent = z.infer<typeof PlatformEvent>;

/**
 * A page of the platform's event feed as `GET /v1/events` answers it (#33): each event has its
 * own cursor, its type, and the type's members under `data`.
 */
const EventsPage = z.looseObject({
  data: z.array(
    z.looseObject({
      cursor: z.string().min(1),
      type: z.string().min(1),
      data: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  /** The cursor to pass next; null or absent when there is nothing newer. */
  nextCursor: z.string().min(1).nullable().optional(),
});

export const PendingTransaction = z.looseObject({
  id: z.string().min(1),
  /** The unsigned transaction, CBOR as hex, while it can still be signed. */
  cbor: z.string().optional(),
  status: z.string().min(1),
  txHash: z.string().optional(),
});
export type PendingTransaction = z.infer<typeof PendingTransaction>;

/** `GET /v1/bl-lookup` as the platform answers it (#43): the titles issued for the bill, by ID only. */
const BlLookup = z.looseObject({
  matches: z.array(z.looseObject({ titleId: z.string().min(1) })).min(1),
});

/**
 * The platform knows more than one title for one bill. A bill has one title; two is the fraud the
 * consortium exists to stop (DESIGN §12.1, T8), so the node does not pick one.
 */
export class SeveralTitlesForBill extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`the platform knows ${count} titles for one bill`);
    this.name = "SeveralTitlesForBill";
    this.count = count;
  }
}

/** A proposed or open sale of a title, as the platform lists it. All of it is public on Cardano. */
export const PlatformListing = z.looseObject({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
  titleId: hex(32),
  mode: z.enum(["atomic_swap", "bank_confirmed"]),
  buyer: hex(28),
  /** POSIX milliseconds. */
  expiresAt: z.number().int().positive(),
  /** Mode B: the price in tUSD-D base units. */
  price: z.number().int().positive().optional(),
  /** Mode A: the importer's bank's key hash. */
  buyerBank: hex(28).optional(),
});
export type PlatformListing = z.infer<typeof PlatformListing>;
const Listings = z.looseObject({ listings: z.array(PlatformListing) });

/** A problem document the platform answered with (RFC 9457). */
export class PlatformProblem extends Error {
  readonly status: number;
  readonly type: string;
  readonly detail: string | undefined;
  readonly requestId: string | undefined;

  constructor(
    status: number,
    problem: { type?: string; title?: string; detail?: string; requestId?: string },
  ) {
    super(problem.title ?? `The platform answered HTTP ${status}`);
    this.name = "PlatformProblem";
    this.status = status;
    this.type = problem.type ?? "about:blank";
    this.detail = problem.detail;
    this.requestId = problem.requestId;
  }
}

/** The platform did not answer, or kept failing, after every retry. Holds no URL and no header. */
export class PlatformUnavailable extends Error {
  readonly attempts: number;
  constructor(attempts: number, reason: string) {
    super(`the platform API did not answer after ${attempts} attempt(s): ${reason}`);
    this.name = "PlatformUnavailable";
    this.attempts = attempts;
  }
}

/** A part of the API that is designed (DESIGN §8.2) and that #39 wires up. */
export class NotBuiltYet extends Error {
  constructor(what: string) {
    super(`${what} is not built yet: it needs the builder (#38) and the platform endpoint (#43)`);
    this.name = "NotBuiltYet";
  }
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export type PlatformClientOptions = {
  baseUrl: string;
  /** The bank's API key (cs_test_…). Sent in one header and nowhere else. */
  apiKey: string;
  fetch?: Fetch;
  /** Attempts in all for a network error or a 5xx. */
  attempts?: number;
  sleep?: (milliseconds: number) => Promise<void>;
  timeoutMs?: number;
};

/** What every call may carry. */
export type CallOptions = {
  /** The ID of the request this call is made for, passed on so both logs can be joined. */
  requestId?: string;
};

/**
 * The headers of one request. The ONLY place the API key and the idempotency key are put into
 * a request: #15 authenticates `Authorization: Bearer cs_test_…` and expects `Idempotency-Key`
 * on every POST that builds, signs or submits.
 */
export function platformHeaders(input: {
  apiKey: string;
  requestId: string;
  idempotencyKey?: string;
  hasBody: boolean;
}): Record<string, string> {
  return {
    accept: "application/json, application/problem+json",
    authorization: `Bearer ${input.apiKey}`,
    "x-request-id": input.requestId,
    ...(input.idempotencyKey === undefined ? {} : { "idempotency-key": input.idempotencyKey }),
    ...(input.hasBody ? { "content-type": "application/json" } : {}),
  };
}

const VALID_REQUEST_ID = /^[A-Za-z0-9-]{8,64}$/;
const VALID_IDEMPOTENCY_KEY = /^[A-Za-z0-9:_-]{8,128}$/;
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** 0.5 s, 1 s, 2 s, ... capped at 8 s. */
export const retryDelay = (failures: number) => Math.min(500 * 2 ** (failures - 1), 8_000);

export type PlatformClient = ReturnType<typeof createPlatformClient>;

export function createPlatformClient(options: PlatformClientOptions) {
  const fetcher = options.fetch ?? fetch;
  const attempts = options.attempts ?? 4;
  const sleep = options.sleep ?? defaultSleep;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const base = options.baseUrl.replace(/\/+$/, "");

  type Request = {
    method: "GET" | "POST";
    path: string;
    query?: Record<string, string>;
    body?: unknown;
    idempotencyKey?: string;
  } & CallOptions;

  /**
   * One call, retried on a network error and on a 5xx with the same idempotency key, so a retry
   * can never do the action twice. A 4xx is the platform's answer and is never retried.
   */
  async function call(request: Request): Promise<unknown> {
    if (request.method === "POST") {
      if (request.idempotencyKey === undefined || !VALID_IDEMPOTENCY_KEY.test(request.idempotencyKey))
        throw new Error("a POST to the platform needs an idempotency key of 8 to 128 safe characters");
    }
    const requestId =
      request.requestId !== undefined && VALID_REQUEST_ID.test(request.requestId)
        ? request.requestId
        : randomUUID();
    const url = new URL(`${base}${request.path}`);
    for (const [name, value] of Object.entries(request.query ?? {})) url.searchParams.set(name, value);
    const body = request.body === undefined ? undefined : JSON.stringify(request.body);

    let reason = "no answer";
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      let response: Response | undefined;
      try {
        response = await fetcher(url.toString(), {
          method: request.method,
          headers: platformHeaders({
            apiKey: options.apiKey,
            requestId,
            ...(request.idempotencyKey === undefined ? {} : { idempotencyKey: request.idempotencyKey }),
            hasBody: body !== undefined,
          }),
          ...(body === undefined ? {} : { body }),
          signal: AbortSignal.timeout(timeoutMs),
          redirect: "error",
        });
      } catch (error) {
        // The class of the failure only: its message can hold the URL, and the URL a bill number.
        reason = error instanceof Error ? error.name : "network error";
      }

      if (response !== undefined) {
        if (response.ok) return response.status === 204 ? undefined : await response.json();
        if (response.status < 500) throw await problemFrom(response);
        reason = `HTTP ${response.status}`;
      }
      if (attempt < attempts) await sleep(retryDelay(attempt));
    }
    throw new PlatformUnavailable(attempts, reason);
  }

  async function problemFrom(response: Response): Promise<PlatformProblem> {
    let problem: Record<string, unknown> = {};
    try {
      const parsed: unknown = await response.json();
      if (typeof parsed === "object" && parsed !== null) problem = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: the status is all there is.
    }
    const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 500) : undefined);
    const requestId = text(problem.requestId) ?? response.headers.get("x-request-id") ?? undefined;
    return new PlatformProblem(response.status, {
      ...(text(problem.type) ? { type: text(problem.type) } : {}),
      ...(text(problem.title) ? { title: text(problem.title) } : {}),
      ...(text(problem.detail) ? { detail: text(problem.detail) } : {}),
      ...(requestId ? { requestId } : {}),
    });
  }

  const segment = (value: string) => encodeURIComponent(id.parse(value));

  return {
    /** The event feed after `cursor` (from the start when null): financing requests, listings. */
    async getEvents(cursor: string | null, call_: CallOptions = {}) {
      const page = EventsPage.parse(
        await call({
          method: "GET",
          path: "/v1/events",
          ...(cursor === null ? {} : { query: { after: cursor } }),
          ...call_,
        }),
      );
      // Inside the node an event is flat: its cursor is its ID, and the type's members sit beside it.
      const events: PlatformEvent[] = page.data.map((event) => ({
        ...event.data,
        id: event.cursor,
        type: event.type,
      }));
      return { events, nextCursor: page.nextCursor ?? null };
    },

    /**
     * Does a title exist for this carrier code and bill number? Its ID, or null when the platform
     * answers that there is none (404 `bl-not-found`). Throws `SeveralTitlesForBill` if there are
     * more than one, and `PlatformProblem` for any other refusal.
     */
    async blLookup(input: { carrierCode: string; blNumber: string }, call_: CallOptions = {}) {
      let answer;
      try {
        answer = BlLookup.parse(
          await call({
            method: "GET",
            path: "/v1/bl-lookup",
            query: { carrierCode: input.carrierCode, blNumber: input.blNumber },
            ...call_,
          }),
        );
      } catch (error) {
        // The lookup's own "no": the same answer for an unknown carrier and an unknown bill.
        if (
          error instanceof PlatformProblem &&
          error.status === 404 &&
          error.type === PROBLEM_TYPES["bl-not-found"]
        )
          return null;
        throw error;
      }
      const [only, ...others] = answer.matches;
      if (only === undefined || others.length > 0) throw new SeveralTitlesForBill(answer.matches.length);
      return only.titleId;
    },

    /** Asks the platform to build the Pledge transaction for the node to check and sign. */
    async requestPledgeTransaction(
      titleId: string,
      request: PledgeTransactionRequest,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/titles/${segment(titleId)}/pledge-transactions`,
          body: REQUEST_BODIES.pledgeTransaction.parse(request),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** Adds this node's witness to a pending transaction. */
    async postWitness(
      transactionId: string,
      witness: string,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/transactions/${segment(transactionId)}/witnesses`,
          body: REQUEST_BODIES.witness.parse({ witness }),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** A pending transaction's status, witnesses and hash. */
    async getTransaction(transactionId: string, call_: CallOptions = {}) {
      return PendingTransaction.parse(
        await call({ method: "GET", path: `/v1/transactions/${segment(transactionId)}`, ...call_ }),
      );
    },

    /** Declines a financing request with a reason code only. */
    async declineFinancingRequest(
      requestId: string,
      reasonCode: z.infer<typeof REQUEST_BODIES.decline>["reasonCode"],
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      await call({
        method: "POST",
        path: `/v1/financing-requests/${segment(requestId)}/decline`,
        body: REQUEST_BODIES.decline.parse({ reasonCode }),
        idempotencyKey,
        ...call_,
      });
    },

    /* The endpoints of #43, as DESIGN §8.2 lists them. None takes an amount of a loan, a client or terms. */

    /** GET /v1/listings: open listings and proposals. */
    async getListings(call_: CallOptions = {}) {
      return Listings.parse(await call({ method: "GET", path: "/v1/listings", ...call_ })).listings;
    },

    /** POST /v1/listings/{id}/approve: the lender approves; the platform builds the List transaction. */
    async approveListing(
      listingId: string,
      approval: z.infer<typeof REQUEST_BODIES.listingApproval>,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/listings/${segment(listingId)}/approve`,
          body: REQUEST_BODIES.listingApproval.parse(approval),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** POST /v1/listings/{id}/cancel: build the CancelListing transaction. */
    async cancelListing(listingId: string, idempotencyKey: string, call_: CallOptions = {}) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/listings/${segment(listingId)}/cancel`,
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** POST /v1/titles/{id}/enforce-transactions: build the Enforce transaction. */
    async requestEnforceTransaction(
      titleId: string,
      request: z.infer<typeof REQUEST_BODIES.enforce>,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/titles/${segment(titleId)}/enforce-transactions`,
          body: REQUEST_BODIES.enforce.parse(request),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** POST /v1/listings/{id}/release-transaction: build the Mode A ConfirmRelease transaction. */
    async requestReleaseTransaction(
      listingId: string,
      request: z.infer<typeof REQUEST_BODIES.release>,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/listings/${segment(listingId)}/release-transaction`,
          body: REQUEST_BODIES.release.parse(request),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** GET /v1/listings/{id}/release-transaction: the ConfirmRelease the importer's bank asked for, or null. */
    async getReleaseTransaction(listingId: string, call_: CallOptions = {}) {
      try {
        return PendingTransaction.parse(
          await call({
            method: "GET",
            path: `/v1/listings/${segment(listingId)}/release-transaction`,
            ...call_,
          }),
        );
      } catch (error) {
        if (error instanceof PlatformProblem && error.status === 404) return null;
        throw error;
      }
    },

    /** POST /v1/demo/tusd-mint-transactions: build a mint of test tUSD-D (demo mode only). */
    async requestTusdMintTransaction(
      request: z.infer<typeof REQUEST_BODIES.tusdMint>,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: "/v1/demo/tusd-mint-transactions",
          body: REQUEST_BODIES.tusdMint.parse(request),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /** POST /v1/deposit/burn-transactions: build the in-place burn of a repayment (#40). */
    async requestTusdBurnTransaction(
      request: z.infer<typeof REQUEST_BODIES.tusdBurn>,
      idempotencyKey: string,
      call_: CallOptions = {},
    ) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: "/v1/deposit/burn-transactions",
          body: REQUEST_BODIES.tusdBurn.parse(request),
          idempotencyKey,
          ...call_,
        }),
      );
    },

    /**
     * POST /v1/titles/{id}/release-pledge-transactions: early repayment (#43). No body: the
     * platform builds the ReleasePledge for the pledge this bank's node asked for, and for no other.
     */
    async requestReleasePledgeTransaction(titleId: string, idempotencyKey: string, call_: CallOptions = {}) {
      return PendingTransaction.parse(
        await call({
          method: "POST",
          path: `/v1/titles/${segment(titleId)}/release-pledge-transactions`,
          idempotencyKey,
          ...call_,
        }),
      );
    },
  };
}
