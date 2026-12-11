import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  approveListing,
  cancelListing,
  confirmPayment,
  fetchListings,
  fetchModeASales,
  signRelease,
  type ListingApproval,
} from "./contract/sales.js";
import { isTxMoving } from "./tx";

/*
 * Sales of titles pledged to this bank, as the screens use them. What is sent and what is
 * accepted back is in ./contract/sales.ts.
 */

export * from "./contract/sales.js";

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
    queryFn: ({ signal }) => fetchListings(signal),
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
    mutationFn: ({ approval, idempotencyKey }: { approval: ListingApproval; idempotencyKey: string }) =>
      approveListing(id, approval, idempotencyKey),
    onSuccess: invalidate,
  });
}

export function useCancelListing(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: ({ idempotencyKey }: { idempotencyKey: string }) => cancelListing(id, idempotencyKey),
    onSuccess: invalidate,
  });
}

export function useModeASales() {
  return useQuery({
    queryKey: [...MODE_A_KEY, "list"],
    queryFn: ({ signal }) => fetchModeASales(signal),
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
    mutationFn: ({
      paymentReference,
      idempotencyKey,
    }: {
      paymentReference: string;
      idempotencyKey: string;
    }) => confirmPayment(id, paymentReference, idempotencyKey),
    onSuccess: invalidate,
  });
}

/** The lender says the funds arrived and the remainder went to the exporter; its node then signs. */
export function useSignRelease(id: string) {
  const invalidate = useInvalidateSales();
  return useMutation({
    mutationFn: ({ idempotencyKey }: { idempotencyKey: string }) => signRelease(id, idempotencyKey),
    onSuccess: invalidate,
  });
}
