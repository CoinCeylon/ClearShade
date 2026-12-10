import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { api, post } from "./client";

/*
 * Financing requests, the node's checks on them, loan approval and the saga that follows.
 *
 * The paths are the ones in issue #39. Every answer is parsed here, and a field that is not in a
 * schema is dropped: the console cannot show what it has not been written to show. That matters
 * most for the Midnight result, which is one word and nothing else (see `RegistryResultSchema`).
 */

/** An ID the console puts into a path. Letters, digits, `_` and `-` only, so it cannot leave `/api/`. */
export const Id = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
export const Time = z.iso.datetime({ offset: true });
export const Hash = z.string().regex(/^[0-9a-f]{64}$/);

export const REQUEST_KINDS = ["pledge", "invoice_finance"] as const;
export type RequestKind = (typeof REQUEST_KINDS)[number];

/**
 * Where a request stands for the officer: waiting for a decision, being financed (the saga is
 * running), financed, declined, or stopped (the saga refused or undid its work).
 */
export const REQUEST_STATUSES = [
  "awaiting_decision",
  "in_progress",
  "financed",
  "declined",
  "stopped",
] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const FinancingRequestSchema = z.object({
  id: Id,
  receivedAt: Time,
  /** The exporter's organisation, as the exporter shared it. */
  exporter: z.string().min(1).max(120),
  /** The title's ID on Cardano. A request can come without a title (DESIGN §7.4). */
  titleId: Hash.nullable(),
  kind: z.enum(REQUEST_KINDS),
  status: z.enum(REQUEST_STATUSES),
  sagaId: Id.nullable(),
});
export type FinancingRequest = z.infer<typeof FinancingRequestSchema>;

export const InboxSchema = z.object({
  items: z.array(FinancingRequestSchema),
  /** Whether the node's last read of the platform's event feed worked. */
  feedReachable: z.boolean(),
});
export type Inbox = z.infer<typeof InboxSchema>;

export const CHECK_IDS = [
  "title_active",
  "carrier_registered",
  "holder_matches",
  "bill_number_matches",
  "title_found_by_lookup",
  "report_signature",
] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export const CHECK_RESULTS = ["pass", "fail", "unknown"] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export const CheckSchema = z.object({
  id: z.enum(CHECK_IDS),
  result: z.enum(CHECK_RESULTS),
  checkedAt: Time,
  /** The Cardano block the title was read at. */
  blockHeight: z.number().int().nonnegative().optional(),
  /** The carrier's code in the consortium registry. */
  carrierCode: z
    .string()
    .regex(/^[A-Z0-9]{2,8}$/)
    .optional(),
  reportHash: Hash.optional(),
  checkerKey: Hash.optional(),
});
export type Check = z.infer<typeof CheckSchema>;

/**
 * What the Midnight registry says about the shipment. The result and when it was read: nothing
 * else is accepted from the node, so nothing else about a claim can reach the screen (no
 * registration time, no expiry, no commitment; each would help guess the lender or the tenor).
 */
export const RegistryResultSchema = z.object({
  result: z.enum(["free", "already_financed", "unknown"]),
  checkedAt: Time,
});
export type RegistryResult = z.infer<typeof RegistryResultSchema>;

export const DueDiligenceSchema = z.object({
  request: FinancingRequestSchema,
  checks: z.array(CheckSchema),
  registry: RegistryResultSchema,
});
export type DueDiligence = z.infer<typeof DueDiligenceSchema>;

/** How the loan is secured (DESIGN §7.4). The choice is stored in the bank node and on no chain. */
export const COLLATERAL_METHODS = ["claim_and_pledge", "claim_only"] as const;
export type CollateralMethod = (typeof COLLATERAL_METHODS)[number];

export const LOAN_CURRENCIES = ["USD", "EUR", "LKR"] as const;

/** The body of an approval: the fields of #39, and the collateral method added by #65. */
export const ApprovalSchema = z.object({
  collateral: z.enum(COLLATERAL_METHODS),
  /** A decimal as text, so no amount is ever rounded by a floating-point number. */
  amount: z.string().regex(/^[1-9]\d{0,11}(\.\d{2})?$/),
  currency: z.enum(LOAN_CURRENCIES),
  tenorDays: z.number().int().min(1).max(365),
  clientRef: z.string().min(1).max(60),
  terms: z.string().max(2000),
});
export type Approval = z.infer<typeof ApprovalSchema>;

export const ApprovalResultSchema = z.object({
  sagaId: Id,
  /** When the lender may enforce a pledge. None for a claim-only loan. */
  enforceableAfter: Time.nullable(),
  claimExpiresAt: Time,
});
export type ApprovalResult = z.infer<typeof ApprovalResultSchema>;

export const SAGA_STATES = ["running", "completed", "refused", "compensated", "needs_attention"] as const;
export type SagaState = (typeof SAGA_STATES)[number];

export const TX_STATUSES = ["built", "signed", "submitted", "confirmed", "expired", "failed"] as const;

export const SagaSchema = z.object({
  id: Id,
  requestId: Id,
  loanId: Id.nullable(),
  collateral: z.enum(COLLATERAL_METHODS),
  state: z.enum(SAGA_STATES),
  /** The step of DESIGN §7.1 the saga is at, or stopped at. */
  step: z.number().int().min(1).max(11),
  /** True when the node restarted during this saga and rebuilt its state from both chains. */
  recovered: z.boolean(),
  /** The `registerClaim` transaction on Midnight. */
  claimTxHash: Hash.nullable(),
  /** The Pledge transaction on Cardano. None for a claim-only loan, or before step 7. */
  pledge: z
    .object({
      status: z.enum(TX_STATUSES),
      txHash: Hash.nullable(),
      confirmations: z.object({ have: z.number().int().min(0), need: z.number().int().min(1) }).optional(),
      validTo: Time.optional(),
      /** What the Cardano node said when it refused the transaction. Shown as plain text. */
      nodeMessage: z.string().max(600).optional(),
    })
    .nullable(),
  /** The `releaseClaim` transaction on Midnight, when the saga undid its claim (step 10). */
  releaseTxHash: Hash.nullable(),
  updatedAt: Time,
});
export type Saga = z.infer<typeof SagaSchema>;

export const isSagaOver = (saga: Saga): boolean => saga.state !== "running";

const INBOX_KEY = ["inbox"] as const;

export function useInbox(status: RequestStatus | "all") {
  return useQuery({
    queryKey: [...INBOX_KEY, "list", status],
    queryFn: async ({ signal }) =>
      InboxSchema.parse(
        await api<unknown>(status === "all" ? "/api/inbox" : `/api/inbox?status=${status}`, { signal }),
      ),
    // New requests arrive through the node's event feed; the page keeps up without a reload.
    refetchInterval: 10_000,
  });
}

export function useDueDiligence(id: string) {
  return useQuery({
    queryKey: [...INBOX_KEY, "request", id],
    queryFn: async ({ signal }) =>
      DueDiligenceSchema.parse(await api<unknown>(`/api/inbox/${Id.parse(id)}/due-diligence`, { signal })),
  });
}

export function useApprove(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ approval, idempotencyKey }: { approval: Approval; idempotencyKey: string }) =>
      ApprovalResultSchema.parse(
        await post<unknown>(`/api/inbox/${Id.parse(id)}/approve`, ApprovalSchema.parse(approval), {
          idempotencyKey,
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INBOX_KEY }),
  });
}

export const DeclineSchema = z.object({ reason: z.string().trim().min(1).max(500) });

export function useDecline(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ reason, idempotencyKey }: { reason: string; idempotencyKey: string }) =>
      post<void>(`/api/inbox/${Id.parse(id)}/decline`, DeclineSchema.parse({ reason }), { idempotencyKey }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INBOX_KEY }),
  });
}

export function useSaga(id: string) {
  return useQuery({
    queryKey: ["saga", id],
    queryFn: async ({ signal }) =>
      SagaSchema.parse(await api<unknown>(`/api/sagas/${Id.parse(id)}`, { signal })),
    // Every two seconds while the saga moves, then never again: a finished saga does not change.
    refetchInterval: (query) => (query.state.data && isSagaOver(query.state.data) ? false : 2000),
  });
}
