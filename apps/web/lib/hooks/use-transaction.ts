"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { FINAL_TX_STATUSES, getTransaction } from "../api/transactions";

/** How often a transaction that is still moving is asked about. */
export const TX_POLL_MS = 3000;

/**
 * Follows one transaction until it is confirmed, expires or fails, then stops asking. When it is
 * confirmed, everything cached about titles is read again, so lists and timelines catch up.
 */
export function useTransaction(id: string | undefined) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["transaction", id],
    queryFn: ({ signal }) => getTransaction(id!, signal),
    enabled: Boolean(id),
    staleTime: 0,
    refetchInterval: (current) =>
      current.state.data && FINAL_TX_STATUSES.includes(current.state.data.status) ? false : TX_POLL_MS,
  });

  const confirmed = query.data?.status === "confirmed";
  useEffect(() => {
    if (confirmed) void queryClient.invalidateQueries({ queryKey: ["titles"] });
  }, [confirmed, queryClient]);

  return query;
}
