import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import {
  approveRequest,
  declineRequest,
  fetchDueDiligence,
  fetchInbox,
  fetchSaga,
  isSagaOver,
  type Approval,
  type RequestStatus,
} from "./contract/financing.js";

/*
 * Financing requests, the node's checks on them, loan approval and the saga that follows, as the
 * screens use them. What is sent and what is accepted back is in ./contract/financing.ts.
 */

export * from "./contract/financing.js";

const INBOX_KEY = ["inbox"] as const;

export function useInbox(status: RequestStatus | "all") {
  return useQuery({
    queryKey: [...INBOX_KEY, "list", status],
    queryFn: ({ signal }) => fetchInbox(status, signal),
    // New requests arrive through the node's event feed; the page keeps up without a reload.
    refetchInterval: 10_000,
  });
}

export function useDueDiligence(id: string) {
  return useQuery({
    queryKey: [...INBOX_KEY, "request", id],
    queryFn: ({ signal }) => fetchDueDiligence(id, signal),
  });
}

export function useApprove(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ approval, idempotencyKey }: { approval: Approval; idempotencyKey: string }) =>
      approveRequest(id, approval, idempotencyKey),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INBOX_KEY }),
  });
}

export function useDecline(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ reason, idempotencyKey }: { reason: string; idempotencyKey: string }) =>
      declineRequest(id, reason, idempotencyKey),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: INBOX_KEY }),
  });
}

export function useSaga(id: string) {
  return useQuery({
    queryKey: ["saga", id],
    queryFn: ({ signal }) => fetchSaga(id, signal),
    // Every two seconds while the saga moves, then never again: a finished saga does not change.
    refetchInterval: (query) => (query.state.data && isSagaOver(query.state.data) ? false : 2000),
  });
}
