/*
 * The bank's own core banking system, as the saga sees it (#31, step 11). The saga tells it to
 * pay a loan out, once, after the claim is registered and, for a pledged loan, the pledge is
 * confirmed. The loan's ID is the idempotency key: asked twice, the system pays once.
 *
 * The default only logs that a disbursement was asked for. #44 adds the stub service.
 * Amounts stay between the bank node and the bank's own system; they are never logged.
 */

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
