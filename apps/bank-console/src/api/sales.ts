import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { api, post } from "./client";
import { Hash, Id, LOAN_CURRENCIES, Time } from "./financing";
import { isTxMoving, TxStateSchema } from "./tx";

/*
 * Sales of titles pledged to this bank: listings that wait for the lender's approval, and
 * bank-confirmed (Mode A) sales in which the bank confirms a payment or signs the release.
 *
 * The paths are the ones in issue #39. The bodies and answers are proposals (see the pull
 * request). As everywhere in the console, a field that is not in a schema is dropped.
 */

/** A Cardano key hash: 28 bytes. Public on-chain; whose key it is, is not. */
export const KeyHash = z.string().regex(/^[0-9a-f]{56}$/);
/** An amount as a decimal with two places, as text, so it is never rounded by floating point. */
export const Money = z.string().regex(/^\d{1,12}\.\d{2}$/);

export const LISTING_MODES = ["atomic_swap", "bank_confirmed"] as const;
export type ListingMode = (typeof LISTING_MODES)[number];

/**
 * Where a proposed sale stands for the lender: waiting for approval, being listed (the List
 * transaction is on its way), listed, being cancelled, cancelled.
 */
export const LISTING_STATES = ["awaiting_approval", "listing", "listed", "cancelling", "cancelled"] as const;
export type ListingState = (typeof LISTING_STATES)[number];

export const ListingSchema = z.object({
  id: Id,
  loanId: Id,
  /** The client, from the bank's own book. */
  exporter: z.string().min(1).max(120),
  titleId: Hash,
  mode: z.enum(LISTING_MODES),
  state: z.enum(LISTING_STATES),
  /** The buyer's key, as the exporter proposed it. Public on Cardano once listed. */
  buyer: KeyHash,
  expiresAt: Time,
  /** Mode B: the price in tUSD-D that the exporter proposed. Null in Mode A: Cardano never shows it. */
  price: Money.nullable(),
  /** What is still owed on the loan. Private to the bank. */
  outstanding: Money,
  loanCurrency: z.enum(LOAN_CURRENCIES),
  /** Mode A: the importer's bank, by its name in the consortium registry. */
  buyerBank: z.string().min(1).max(120).nullable(),
  /** The bank's share, once approved. Mode B: public on Cardano. Mode A: only inside the terms. */
  lenderAmount: Money.nullable(),
  /** Mode A, once approved: all that the platform and Cardano receive of the terms. */
  termsHash: Hash.nullable(),
  listTx: TxStateSchema.nullable(),
  cancelTx: TxStateSchema.nullable(),
});
export type Listing = z.infer<typeof ListingSchema>;

export const ListingsSchema = z.object({ items: z.array(ListingSchema).max(1000) });

/** A remittance account: 1 to 64 characters (`ModeATerms` in packages/shared). */
export const RemittanceAccount = z.string().min(1).max(64);

/** The terms of a Mode A sale. The node turns them into `ModeATerms` and hashes them. */
export const ModeATermsSchema = z.object({
  price: Money,
  lenderAmount: Money,
  currency: z.string().regex(/^[A-Z]{3}$/),
  remittanceAccount: RemittanceAccount,
});
export type ModeATerms = z.infer<typeof ModeATermsSchema>;

/** What the officer approves: the bank's share of a Mode B sale, or the terms of a Mode A sale. */
export const ListingApprovalSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("atomic_swap"), lenderAmount: Money }),
  z.object({
    mode: z.literal("bank_confirmed"),
    price: Money,
    lenderAmount: Money,
    currency: z.enum(LOAN_CURRENCIES),
    remittanceAccount: RemittanceAccount,
  }),
]);
export type ListingApproval = z.infer<typeof ListingApprovalSchema>;

/**
 * Where a Mode A sale stands: the importer's bank has not confirmed the payment; signatures are
 * being collected; every signature is there and the release is on its way; released; or closed
 * without a release.
 */
export const MODE_A_STATES = [
  "awaiting_payment",
  "awaiting_signatures",
  "releasing",
  "released",
  "cancelled",
  "expired",
] as const;
export type ModeAState = (typeof MODE_A_STATES)[number];

export const ModeASaleSchema = z.object({
  id: Id,
  /** What this bank is in the sale. */
  role: z.enum(["lender", "importer_bank"]),
  titleId: Hash,
  state: z.enum(MODE_A_STATES),
  expiresAt: Time,
  /** On Cardano in the listing. */
  termsHash: Hash,
  /** The agreed terms. Null at an importer's bank whose node has not received them. */
  terms: ModeATermsSchema.nullable(),
  /** Whether the node hashed the terms it holds and found the hash that is on Cardano. */
  termsVerified: z.boolean(),
  /** Lender only: the loan and the client, from the bank's own book. */
  loanId: Id.nullable(),
  exporter: z.string().max(120).nullable(),
  /** Who has signed the release. `lender` is null when the title is not pledged. */
  signatures: z.object({
    importerBank: z.boolean(),
    holder: z.boolean(),
    lender: z.boolean().nullable(),
  }),
  /** The ConfirmRelease transaction, once the importer's bank has asked for it. */
  tx: TxStateSchema.nullable(),
});
export type ModeASale = z.infer<typeof ModeASaleSchema>;

export const ModeASalesSchema = z.object({ items: z.array(ModeASaleSchema).max(1000) });

/** The importer's bank's own payment reference. Kept in its node; only a hash goes on Cardano. */
export const PaymentReference = z.string().trim().min(1).max(64);
export const PaymentSchema = z.object({ paymentReference: PaymentReference });

/** What the lender's officer states before the node signs the release. */
export const ReleaseStatementSchema = z.object({
  fundsReceived: z.literal(true),
  remainderSent: z.literal(true),
});

const LISTINGS_KEY = ["listings"] as const;
const MODE_A_KEY = ["mode-a"] as const;
// A sale changes the loan, its claim and the title's state.
const AFFECTED = [LISTINGS_KEY, MODE_A_KEY, ["loans"], ["claims"]] as const;

function useInvalidateSales() {
  const queryClient = useQueryClient();
  return () => Promise.all(AFFECTED.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

export function useListings() {
  return useQuery({
    queryKey: [...LISTINGS_KEY, "pending"],
    queryFn: async ({ signal }) =>
      ListingsSchema.parse(await api<unknown>("/api/listings/pending", { signal })),
    // Every three seconds while a transaction is on its way, otherwise every ten.
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => isTxMoving(item.listTx) || isTxMoving(item.cancelTx))
        ? 3000
        : 10_000,
  });
}

export function useApproveListing(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: async ({ approval, idempotencyKey }: { approval: ListingApproval; idempotencyKey: string }) =>
      ListingSchema.parse(
        await post<unknown>(`/api/listings/${Id.parse(id)}/approve`, ListingApprovalSchema.parse(approval), {
          idempotencyKey,
        }),
      ),
    onSuccess: invalidate,
  });
}

export function useCancelListing(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: async ({ idempotencyKey }: { idempotencyKey: string }) =>
      ListingSchema.parse(
        await post<unknown>(`/api/listings/${Id.parse(id)}/cancel`, undefined, { idempotencyKey }),
      ),
    onSuccess: invalidate,
  });
}

export function useModeASales() {
  return useQuery({
    queryKey: [...MODE_A_KEY, "list"],
    queryFn: async ({ signal }) => ModeASalesSchema.parse(await api<unknown>("/api/mode-a", { signal })),
    // The other parties sign on their own screens, so an open sale is watched closely.
    refetchInterval: (query) =>
      query.state.data?.items.some(
        (item) => item.state === "awaiting_signatures" || item.state === "releasing" || isTxMoving(item.tx),
      )
        ? 3000
        : 10_000,
  });
}

/** The importer's bank says the payment is made. The reference goes to its own node and no further. */
export function useConfirmPayment(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: async ({
      paymentReference,
      idempotencyKey,
    }: {
      paymentReference: string;
      idempotencyKey: string;
    }) =>
      ModeASaleSchema.parse(
        await post<unknown>(
          `/api/mode-a/${Id.parse(id)}/confirm-payment`,
          PaymentSchema.parse({ paymentReference }),
          { idempotencyKey },
        ),
      ),
    onSuccess: invalidate,
  });
}

/** The lender says the funds arrived and the remainder went to the exporter; its node then signs. */
export function useSignRelease(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: async ({ idempotencyKey }: { idempotencyKey: string }) =>
      ModeASaleSchema.parse(
        await post<unknown>(
          `/api/mode-a/${Id.parse(id)}/sign-release`,
          ReleaseStatementSchema.parse({ fundsReceived: true, remainderSent: true }),
          { idempotencyKey },
        ),
      ),
    onSuccess: invalidate,
  });
}
