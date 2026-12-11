/*
 * The carrier's system talking to the platform, through its public API and with its own API key:
 * the two calls a real carrier system would make, and nothing else.
 *
 *   POST /v1/titles              multipart: `data` (the bill as JSON) and `document` (the PDF)
 *   GET  /v1/transactions/{id}   the status of the title's transaction
 *
 * The key travels in `Authorization: Bearer cs_test_…`, as the platform's API keys do (#15), and
 * in no other place: not in a URL, not in a message, not in an error. What is sent about a bill is
 * the bill: no amount, no price, no loan and no client of a bank can be sent from here, because
 * the request is `TitleIssueRequest` and nothing is added to it.
 */
import type { TitleIssueRequest } from "@clearshade/shared";
import { z } from "zod";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** `sim-carrier-<blNumber>-v1`: the same for every run of one bill, so a re-run issues nothing new. */
export function idempotencyKeyFor(blNumber: string): string {
  return `sim-carrier-${blNumber.trim().replace(/[^A-Za-z0-9._-]+/g, "-")}-v1`;
}

/** What `POST /v1/titles` answers with 202. */
export const Issued = z.looseObject({
  titleId: z.string().regex(/^[0-9a-f]{64}$/),
  transactionId: z.uuid(),
  txHash: z.string().regex(/^[0-9a-f]{64}$/),
});
export type Issued = z.infer<typeof Issued>;

/** A transaction as `GET /v1/transactions/{id}` shows it. Loose: the platform may add members. */
export const Transaction = z.looseObject({
  id: z.string(),
  status: z.enum(["built", "signed", "submitted", "confirmed", "expired", "failed"]),
  txHash: z.string().optional(),
  requiredSigners: z.array(z.looseObject({ role: z.string(), signed: z.boolean() })).optional(),
  error: z.looseObject({ title: z.string(), detail: z.string().optional() }).optional(),
});
export type Transaction = z.infer<typeof Transaction>;

/** The platform answered with a problem (RFC 9457). Holds its status, title and detail, and no header. */
export class PlatformRefusal extends Error {
  override readonly name = "PlatformRefusal";
  constructor(
    readonly status: number,
    readonly title: string,
    readonly detail: string | undefined,
  ) {
    super(`the platform answered ${status}: ${title}${detail === undefined ? "" : ` (${detail})`}`);
  }
}

/** The platform did not answer, or answered what is not its API. The class of the failure only. */
export class PlatformUnreachable extends Error {
  override readonly name = "PlatformUnreachable";
  constructor(reason: string) {
    super(`the platform did not answer as expected: ${reason}`);
  }
}

export type PlatformOptions = { apiUrl: string; apiKey: string; fetch?: Fetch; timeoutMs?: number };

export type TitleRequest = {
  method: "POST";
  url: string;
  headers: Record<string, string>;
  /** The two parts of the body. */
  data: TitleIssueRequest;
  document: { filename: string; bytes: Uint8Array };
};

/** The request that issues a bill, as it will be sent. Used by `--dry-run` too. */
export function titleRequest(
  options: Pick<PlatformOptions, "apiUrl" | "apiKey">,
  bill: TitleIssueRequest,
  pdf: Uint8Array,
): TitleRequest {
  return {
    method: "POST",
    url: `${options.apiUrl}/v1/titles`,
    headers: {
      accept: "application/json, application/problem+json",
      authorization: `Bearer ${options.apiKey}`,
      "idempotency-key": idempotencyKeyFor(bill.blNumber),
    },
    data: bill,
    document: { filename: `${bill.blNumber.trim().replace(/[^A-Za-z0-9._-]+/g, "-")}.pdf`, bytes: pdf },
  };
}

export function createPlatform(options: PlatformOptions) {
  const fetcher: Fetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.timeoutMs ?? 30_000;

  async function call(url: string, init: RequestInit): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      // Its class only: a network error's message can hold the address, and more.
      throw new PlatformUnreachable(error instanceof Error ? error.name : "network error");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    if (!response.ok) {
      const text = (value: unknown) => (typeof value === "string" ? value.slice(0, 300) : undefined);
      const problem = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      throw new PlatformRefusal(
        response.status,
        text(problem.title) ?? "no reason given",
        text(problem.detail),
      );
    }
    return body;
  }

  return {
    /** Issues the bill. Sent again with the same bill, the platform answers with the first title. */
    async issueTitle(bill: TitleIssueRequest, pdf: Uint8Array): Promise<Issued> {
      const request = titleRequest(options, bill, pdf);
      const form = new FormData();
      // A plain field, as the platform reads it: the bill's details as JSON text.
      form.set("data", JSON.stringify(request.data));
      form.set(
        "document",
        new Blob([Uint8Array.from(request.document.bytes)], { type: "application/pdf" }),
        request.document.filename,
      );
      const answer = Issued.safeParse(
        await call(request.url, { method: "POST", headers: request.headers, body: form }),
      );
      if (!answer.success) throw new PlatformUnreachable("its answer is not a title");
      return answer.data;
    },

    async getTransaction(id: string): Promise<Transaction> {
      const answer = Transaction.safeParse(
        await call(`${options.apiUrl}/v1/transactions/${encodeURIComponent(id)}`, {
          method: "GET",
          headers: {
            accept: "application/json, application/problem+json",
            authorization: `Bearer ${options.apiKey}`,
          },
        }),
      );
      if (!answer.success) throw new PlatformUnreachable("its answer is not a transaction");
      return answer.data;
    },
  };
}
export type Platform = ReturnType<typeof createPlatform>;

export const FINAL_STATUSES = ["confirmed", "failed", "expired"] as const;
export type FinalStatus = (typeof FINAL_STATUSES)[number];
export const POLL_EVERY_MS = 5_000;
export const POLL_TIMEOUT_MS = 5 * 60_000;

export type Followed =
  | { outcome: FinalStatus; transaction: Transaction }
  /** Still on its way when the time was up. Not a failure: the same command watches it again. */
  | { outcome: "timeout"; transaction: Transaction | undefined };

/** What a status means, in words, with who has still to sign. */
export function describe(transaction: Transaction): string {
  const waiting = (transaction.requiredSigners ?? [])
    .filter((signer) => !signer.signed)
    .map((signer) => signer.role);
  switch (transaction.status) {
    case "built":
      return waiting.length > 0
        ? `built, waiting for an approval or a signature: ${waiting.join(", ")}`
        : "built, waiting to be signed";
    case "signed":
      return "signed, waiting for the platform's worker to submit it";
    case "submitted":
      return "submitted, waiting for confirmations";
    case "confirmed":
      return "confirmed";
    case "expired":
      return "expired: its validity window passed before it was confirmed";
    case "failed":
      return `failed${transaction.error ? `: ${transaction.error.title}` : ""}`;
  }
}

/**
 * Asks for the transaction every five seconds until it is confirmed, failed or expired, or five
 * minutes have passed. A status that is not final is told once, plainly, and the wait goes on.
 */
export async function followTransaction(input: {
  get: () => Promise<Transaction>;
  onStatus?: (text: string) => void;
  everyMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<Followed> {
  const everyMs = input.everyMs ?? POLL_EVERY_MS;
  const timeoutMs = input.timeoutMs ?? POLL_TIMEOUT_MS;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = input.now ?? Date.now;
  const started = now();
  let last: Transaction | undefined;
  let told = "";
  for (;;) {
    try {
      last = await input.get();
    } catch (error) {
      // A refusal is the platform's answer. A platform that does not answer is asked again.
      if (!(error instanceof PlatformUnreachable)) throw error;
    }
    if (last !== undefined) {
      const text = describe(last);
      if (text !== told) input.onStatus?.(text);
      told = text;
      if ((FINAL_STATUSES as readonly string[]).includes(last.status))
        return { outcome: last.status as FinalStatus, transaction: last };
    }
    if (now() - started + everyMs > timeoutMs) return { outcome: "timeout", transaction: last };
    await sleep(everyMs);
  }
}
