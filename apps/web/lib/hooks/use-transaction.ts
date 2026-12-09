"use client";

import type { TxProgressProps } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import { FINAL_TX_STATUSES, getTransaction, type Transaction } from "../api/transactions";
import { config } from "../config";

/** How often a transaction that is still moving is asked about. */
export const TX_POLL_MS = 3000;

/** The action in the user's words, by the purpose the API records for a transaction. */
const PURPOSE_LABEL: Record<string, string> = {
  issue: "Issue title",
  transfer: "Transfer",
  surrender: "Surrender",
  pledge: "Pledge",
  release_pledge: "Release pledge",
  enforce: "Enforce",
  list: "List for sale",
  cancel_listing: "Cancel listing",
  buy: "Buy",
  confirm_release: "Release",
  registry_update: "Registry update",
};

const capitalised = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * What the shared `TxProgress` needs to draw one platform transaction. Every platform transaction
 * is a Cardano one: Midnight transactions are made by bank nodes and shown by the bank console.
 */
export function progressOf(transaction: Transaction, label?: string): TxProgressProps {
  const { error } = transaction;
  return {
    label: label ?? PURPOSE_LABEL[transaction.purpose] ?? "Transaction",
    chain: "cardano",
    status: transaction.status,
    txHash: transaction.txHash,
    txUrlTemplate: config.cardanoTxUrlTemplate,
    signatures: transaction.requiredSigners.map(({ role, signed }) => ({
      role: capitalised(role),
      done: signed,
    })),
    confirmations: transaction.confirmations,
    validTo: transaction.validTo,
    error: error
      ? {
          message: [error.title, error.detail].filter(Boolean).join(" "),
          nodeMessage: error.nodeMessage,
        }
      : undefined,
  };
}

/**
 * Follows one transaction until it is confirmed, expires or fails, then stops asking. At that point
 * everything cached about titles is read again, so lists, timelines and actions catch up.
 *
 * `progress` is the transaction as `TxProgress` props, once the first answer is in.
 */
export function useTransaction(id: string | undefined, label?: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: ["transaction", id],
    queryFn: ({ signal }) => getTransaction(id!, signal),
    enabled: Boolean(id),
    staleTime: 0,
    refetchInterval: (current) =>
      current.state.data && FINAL_TX_STATUSES.includes(current.state.data.status) ? false : TX_POLL_MS,
  });

  // Confirmed changes the title. Expired or failed frees it for the next action. Either way, what is
  // cached about titles is out of date.
  const status = query.data?.status;
  const final = status !== undefined && FINAL_TX_STATUSES.includes(status);
  useEffect(() => {
    if (!final) return;
    void queryClient.invalidateQueries({ queryKey: ["titles"] });
    // The exporter's own records of its titles: listings and activity move with the transaction.
    void queryClient.invalidateQueries({ queryKey: ["exporter"] });
  }, [final, queryClient]);

  return { ...query, progress: query.data ? progressOf(query.data, label) : undefined };
}
