/*
 * The bank's own core banking system, as the saga sees it (#31, step 11). The saga tells it to
 * pay a loan out, once, after the claim is registered and, for a pledged loan, the pledge is
 * confirmed. The loan's ID is the idempotency key: asked twice, the system pays once.
 *
 * Without a core system configured (`CORE_BANKING_URL`), the node only logs that a disbursement
 * was asked for. With one, `httpCoreBanking` sends the notice of `packages/shared/src/core-banking.ts`,
 * which the demo's stub (`simulators/bank-core`, #44) reads with the same schema.
 * Amounts stay between the bank node and the bank's own system; they are never logged.
 */
import { amountToMinor, CoreBooking, CoreDisbursementRequest } from "@clearshade/shared";

export type Disbursement = {
  loanId: string;
  /** The same for every attempt on one loan. */
  idempotencyKey: string;
  /** As the bank's database holds it: a decimal string with two places. */
  amount: string;
  currency: string;
  clientRef: string;
};

export interface CoreBankingClient {
  /** Pays the loan out. Called again with the same key, it must not pay again. */
  disburse(disbursement: Disbursement): Promise<{ reference: string }>;
}

/** Logs the loan's ID and does nothing else. */
export function logOnlyCoreBanking(log: {
  info(fields: Record<string, unknown>, message: string): void;
}): CoreBankingClient {
  return {
    disburse({ loanId }) {
      log.info({ loanId }, "disbursement requested (no core banking system is connected)");
      return Promise.resolve({ reference: `log-only:${loanId}` });
    },
  };
}

export type CoreBankingFetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * The core system did not book the notice. Holds the HTTP status, or the class of a network
 * failure, and nothing of the request: not the amount, the client or the token.
 */
export class CoreBankingError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`the core banking system did not book the notice: ${reason}`);
    this.name = "CoreBankingError";
    this.reason = reason;
  }
}

export type HttpCoreBankingOptions = {
  /** The bank's own core system: `http://127.0.0.1:4201` for the demo's stub. */
  baseUrl: string;
  /** Sent as `Authorization: Bearer …` and nowhere else. */
  token: string;
  fetch?: CoreBankingFetch;
  /** POSIX milliseconds: the value date of a disbursement is today's. */
  clock?: () => number;
  timeoutMs?: number;
};

/**
 * Tells the bank's core system over HTTP: `POST /core/disbursements`. The loan's ID makes the
 * call safe to repeat: the core system books a loan once and answers a repeat with the first
 * booking. Anything but a booking throws, so the saga tries the step again and never marks a loan
 * paid out that was not.
 */
export function httpCoreBanking(options: HttpCoreBankingOptions): CoreBankingClient {
  const fetcher: CoreBankingFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const clock = options.clock ?? Date.now;
  const base = options.baseUrl.replace(/\/+$/, "");
  return {
    async disburse(disbursement) {
      // Checked against the shared schema before it leaves: what the core system parses.
      const notice = CoreDisbursementRequest.parse({
        loanId: disbursement.loanId,
        amountMinor: amountToMinor(disbursement.amount),
        currency: disbursement.currency,
        clientRef: disbursement.clientRef,
        valueDate: new Date(clock()).toISOString().slice(0, 10),
      });
      let response: Response;
      try {
        response = await fetcher(`${base}/core/disbursements`, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            authorization: `Bearer ${options.token}`,
          },
          body: JSON.stringify(notice),
          redirect: "error",
          signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        });
      } catch (error) {
        // Its class only: a network error's message can hold the address.
        throw new CoreBankingError(error instanceof Error ? error.name : "network error");
      }
      if (!response.ok) throw new CoreBankingError(`HTTP ${response.status}`);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        body = undefined;
      }
      const booking = CoreBooking.safeParse(body);
      if (!booking.success) throw new CoreBankingError("its answer is not a booking");
      return { reference: booking.data.coreRef };
    },
  };
}
