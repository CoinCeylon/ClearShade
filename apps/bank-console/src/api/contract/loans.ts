import { z } from "zod";

import { api, post, withSignal } from "../client.js";
import {
  CarrierCode,
  COLLATERAL_METHODS,
  CurrencyCode,
  Hash,
  Id,
  RegistryResultSchema,
  Time,
} from "./financing.js";
import { TxStateSchema } from "./tx.js";

export { CarrierCode };

/*
 * The bank's loans, its claims in the financing registry, the reconciliation alerts, and the
 * check of one shipment by carrier and bill number: what the console sends and accepts back.
 * No React here (see ./financing.ts for why).
 *
 * `GET /api/portfolio`, `/api/claims` and `/api/alerts` are the paths in issues #39 and #40.
 * `POST /api/loans/{id}/enforce` is the path in #39. `GET /api/loans/{id}` and
 * `POST /api/shipments/check` were proposals of the console that the node took up.
 * As in financing.ts, a field that is not in a schema is dropped.
 */

/** Where a loan stands in the bank's own book. */
export const LOAN_STATES = ["active", "listed", "repaid", "enforced"] as const;
export type LoanState = (typeof LOAN_STATES)[number];

/** What Cardano shows of a title. Public: anyone can read it. */
export const TITLE_STATES = ["active", "pledged", "listed", "surrender_requested", "retired"] as const;
export type TitleState = (typeof TITLE_STATES)[number];

export const CLAIM_STATES = ["live", "released", "expired"] as const;
export type ClaimState = (typeof CLAIM_STATES)[number];

export const LoanSchema = z.object({
  id: Id,
  exporter: z.string().min(1).max(120),
  /** The bank's own reference for the client. */
  clientRef: z.string().max(60),
  collateral: z.enum(COLLATERAL_METHODS),
  /** A claim-only loan can be made on a paper bill, with no title. */
  titleId: Hash.nullable(),
  titleState: z.enum(TITLE_STATES).nullable(),
  amount: z.string().regex(/^\d{1,12}(\.\d{2})?$/),
  currency: CurrencyCode,
  tenorDays: z.number().int().min(1).max(365),
  /** From when the lender may enforce on Cardano. Null for a claim-only loan. */
  enforceableAfter: Time.nullable(),
  claimExpiresAt: Time,
  state: z.enum(LOAN_STATES),
  claimState: z.enum(CLAIM_STATES),
});
export type Loan = z.infer<typeof LoanSchema>;

export const PortfolioSchema = z.object({ items: z.array(LoanSchema).max(1000) });

/** What can happen to a loan, in the order it usually does. */
export const LOAN_EVENTS = [
  "approved",
  "claim_registered",
  "pledged",
  "listed",
  "listing_cancelled",
  "payment_received",
  "deposit_burned",
  "repaid",
  "pledge_released",
  "title_released",
  "claim_renewed",
  "claim_released",
  "enforced",
] as const;
export type LoanEventKind = (typeof LOAN_EVENTS)[number];

const TxRef = z.object({ chain: z.enum(["cardano", "midnight"]), hash: Hash });

export const LoanEventSchema = z.object({
  kind: z.enum(LOAN_EVENTS),
  at: Time,
  /** The transaction behind the event, when it happened on a chain. */
  tx: TxRef.nullable(),
});
export type LoanEvent = z.infer<typeof LoanEventSchema>;

/** Taking the title on default: a CancelListing first when a listing is open, then Enforce. */
export const EnforcementSchema = z.object({
  cancelTx: TxStateSchema.nullable(),
  /** Null while the listing is still being cancelled. */
  enforceTx: TxStateSchema.nullable(),
});
export type Enforcement = z.infer<typeof EnforcementSchema>;

export const LoanDetailSchema = z.object({
  loan: LoanSchema,
  /** The saga that made the loan, when the loan was approved in this console. */
  sagaId: Id.nullable(),
  timeline: z.array(LoanEventSchema).max(200),
  /**
   * The time of the newest Cardano block the node has read. A pledge can be enforced once this
   * time, not the browser's clock, has reached `enforceableAfter`.
   */
  chainTime: Time.nullish(),
  enforcement: EnforcementSchema.nullish(),
});
export type LoanDetail = z.infer<typeof LoanDetailSchema>;

export const ShipmentQuerySchema = z.object({
  carrierCode: CarrierCode,
  /** As the officer typed it. The node normalises it; the console never stores it. */
  blNumber: z.string().min(1).max(40),
});
export type ShipmentQuery = z.infer<typeof ShipmentQuerySchema>;

export const ShipmentCheckSchema = z.object({
  /** False when the carrier code is not in the consortium registry: nothing can be looked up. */
  carrierRegistered: z.boolean(),
  /** One word and the time of the check, as on a financing request. */
  registry: RegistryResultSchema,
  /** The title for this bill on Cardano, when the carrier issued one. */
  title: z
    .object({
      titleId: Hash,
      state: z.enum(TITLE_STATES),
      blockHeight: z.number().int().min(0).optional(),
    })
    .nullable(),
});
export type ShipmentCheck = z.infer<typeof ShipmentCheckSchema>;

export const ClaimSchema = z.object({
  id: Id,
  loanId: Id.nullable(),
  exporter: z.string().max(120).nullable(),
  titleId: Hash.nullable(),
  state: z.enum(CLAIM_STATES),
  registeredAt: Time,
  expiresAt: Time,
  /** Registration plus one year. No renewal can pass it (DESIGN §6.5). */
  lifetimeCapAt: Time,
  /** Whether the bank's one-time key still holds a pledge of the title on Cardano. */
  pledgeHeld: z.boolean(),
  lastRenewedAt: Time.nullable(),
});
export type Claim = z.infer<typeof ClaimSchema>;

export const ClaimsSchema = z.object({ items: z.array(ClaimSchema).max(1000) });

export const RenewalSchema = z.object({ expiresAt: Time });
export const RenewalResultSchema = z.object({ txHash: Hash, expiresAt: Time });
export type RenewalResult = z.infer<typeof RenewalResultSchema>;
export const ReleaseResultSchema = z.object({ txHash: Hash });
export type ReleaseResult = z.infer<typeof ReleaseResultSchema>;

/** The differences the node's reconciliation looks for every ten minutes (DESIGN §7.3). */
export const ALERT_KINDS = [
  "loan_without_claim",
  "pledge_missing",
  "pledge_without_claim",
  "claim_without_loan",
  "claim_near_cap",
  /** A renewal that fell due did not go through: the claim runs out under a loan that needs it. */
  "renewal_failed",
  /** A loan has passed the date agreed for its pledge and is not repaid. */
  "enforce_available",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export const AlertSchema = z.object({
  id: Id,
  kind: z.enum(ALERT_KINDS),
  raisedAt: Time,
  loanId: Id.nullable(),
  claimId: Id.nullable(),
  acknowledgedAt: Time.nullable(),
});
export type Alert = z.infer<typeof AlertSchema>;

export const AlertsSchema = z.object({
  items: z.array(AlertSchema).max(1000),
  /** When the node last compared its loans, claims and pledges. Null before the first run. */
  lastRunAt: Time.nullable(),
});

/** `GET /api/portfolio`. */
export const fetchPortfolio = async (signal?: AbortSignal) =>
  PortfolioSchema.parse(await api<unknown>("/api/portfolio", withSignal(signal)));

/** `GET /api/loans/{id}`. */
export const fetchLoan = async (id: string, signal?: AbortSignal): Promise<LoanDetail> =>
  LoanDetailSchema.parse(await api<unknown>(`/api/loans/${Id.parse(id)}`, withSignal(signal)));

/** `POST /api/loans/{id}/enforce`. The node refuses before `enforceableAfter`, whatever the screen shows. */
export const enforceLoan = async (id: string, idempotencyKey: string): Promise<Enforcement> =>
  EnforcementSchema.parse(
    await post<unknown>(`/api/loans/${Id.parse(id)}/enforce`, undefined, { idempotencyKey }),
  );

/**
 * `POST /api/shipments/check`. The bill number travels in the body and is never part of an
 * address.
 */
export const checkShipment = async (query: ShipmentQuery): Promise<ShipmentCheck> =>
  ShipmentCheckSchema.parse(await post<unknown>("/api/shipments/check", ShipmentQuerySchema.parse(query)));

/** `GET /api/claims`. */
export const fetchClaims = async (signal?: AbortSignal) =>
  ClaimsSchema.parse(await api<unknown>("/api/claims", withSignal(signal)));

/** `POST /api/claims/{id}/renew`. */
export const renewClaim = async (
  id: string,
  expiresAt: string,
  idempotencyKey: string,
): Promise<RenewalResult> =>
  RenewalResultSchema.parse(
    await post<unknown>(`/api/claims/${Id.parse(id)}/renew`, RenewalSchema.parse({ expiresAt }), {
      idempotencyKey,
    }),
  );

/** `POST /api/claims/{id}/release`. */
export const releaseClaim = async (id: string, idempotencyKey: string): Promise<ReleaseResult> =>
  ReleaseResultSchema.parse(
    await post<unknown>(`/api/claims/${Id.parse(id)}/release`, undefined, { idempotencyKey }),
  );

/** `GET /api/alerts`. */
export const fetchAlerts = async (signal?: AbortSignal) =>
  AlertsSchema.parse(await api<unknown>("/api/alerts", withSignal(signal)));

/** `POST /api/alerts/{id}/ack`. The node answers 204. */
export const acknowledgeAlert = (id: string): Promise<void> => post<void>(`/api/alerts/${Id.parse(id)}/ack`);
