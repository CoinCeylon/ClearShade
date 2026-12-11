import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  acknowledgeAlert,
  checkShipment,
  enforceLoan,
  fetchAlerts,
  fetchClaims,
  fetchLoan,
  fetchPortfolio,
  releaseClaim,
  renewClaim,
  type ShipmentQuery,
} from "./contract/loans.js";
import { isTxMoving } from "./tx";

/*
 * The bank's loans, its claims in the financing registry, the reconciliation alerts, and the
 * check of one shipment, as the screens use them. What is sent and what is accepted back is in
 * ./contract/loans.ts.
 */

export * from "./contract/loans.js";

const LOANS_KEY = ["loans"] as const;
const CLAIMS_KEY = ["claims"] as const;
const ALERTS_KEY = ["alerts"] as const;

export function usePortfolio() {
  return useQuery({
    queryKey: [...LOANS_KEY, "list"],
    queryFn: ({ signal }) => fetchPortfolio(signal),
    // A loan is repaid by a payment on Cardano that the node sees; the list keeps up by itself.
    refetchInterval: 10_000,
  });
}

export function useLoan(id: string) {
  return useQuery({
    queryKey: [...LOANS_KEY, "one", id],
    queryFn: ({ signal }) => fetchLoan(id, signal),
    refetchInterval: (query) => {
      const enforcement = query.state.data?.enforcement;
      return isTxMoving(enforcement?.cancelTx) || isTxMoving(enforcement?.enforceTx) ? 3000 : 10_000;
    },
  });
}

/** Takes the title of a loan in default. The node refuses before `enforceableAfter`, whatever the screen shows. */
export function useEnforce(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ idempotencyKey }: { idempotencyKey: string }) => enforceLoan(id, idempotencyKey),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: LOANS_KEY }),
        queryClient.invalidateQueries({ queryKey: CLAIMS_KEY }),
        queryClient.invalidateQueries({ queryKey: ["listings"] }),
      ]),
  });
}

/**
 * Asks the bank's own node whether a shipment is financed. A mutation, not a query: the bill
 * number travels in the body, is never part of an address, and is not kept in the query cache.
 */
export function useCheckShipment() {
  return useMutation({
    mutationFn: (query: ShipmentQuery) => checkShipment(query),
    // The answer is shown once and then dropped with the page.
    gcTime: 0,
  });
}

export function useClaims() {
  return useQuery({
    queryKey: [...CLAIMS_KEY, "list"],
    queryFn: ({ signal }) => fetchClaims(signal),
    refetchInterval: 30_000,
  });
}

export function useRenewClaim(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ expiresAt, idempotencyKey }: { expiresAt: string; idempotencyKey: string }) =>
      renewClaim(id, expiresAt, idempotencyKey),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: CLAIMS_KEY }),
        queryClient.invalidateQueries({ queryKey: LOANS_KEY }),
        queryClient.invalidateQueries({ queryKey: ALERTS_KEY }),
      ]),
  });
}

export function useReleaseClaim(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ idempotencyKey }: { idempotencyKey: string }) => releaseClaim(id, idempotencyKey),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: CLAIMS_KEY }),
        queryClient.invalidateQueries({ queryKey: LOANS_KEY }),
        queryClient.invalidateQueries({ queryKey: ALERTS_KEY }),
      ]),
  });
}

export function useAlerts() {
  return useQuery({
    queryKey: [...ALERTS_KEY, "list"],
    queryFn: ({ signal }) => fetchAlerts(signal),
    refetchInterval: 30_000,
  });
}

export function useAcknowledgeAlert() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => acknowledgeAlert(id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ALERTS_KEY }),
  });
}
