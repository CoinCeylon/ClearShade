"use client";

import { ToastProvider, TooltipProvider } from "@clearshade/ui";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { setNonce } from "get-nonce";
import { useState, type ReactNode } from "react";

import { ApiError, NetworkError } from "@/lib/api/problem";

/** Retry a read at most twice, and only when the fault is not the request's own. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
}

export function makeQueryClient(): QueryClient {
  // A 401 on any call means the session has ended: mark it so, and the portal shell goes to sign-in.
  const onError = (error: unknown) => {
    if (error instanceof ApiError && error.status === 401) client.setQueryData(["session"], null);
  };
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({ onError }),
    mutationCache: new MutationCache({ onError }),
    defaultOptions: {
      queries: { retry: shouldRetryQuery, staleTime: 10_000, refetchOnWindowFocus: false },
      // A write is never repeated on its own: a second submit could mean a second transaction.
      mutations: { retry: false },
    },
  });
  return client;
}

export function Providers({ nonce, children }: { nonce: string | undefined; children: ReactNode }) {
  const [client] = useState(makeQueryClient);
  // Dialogs lock page scrolling by adding a <style> tag. The CSP refuses style tags without this
  // request's nonce, so the library that adds the tag is told the nonce here.
  if (nonce && typeof window !== "undefined") setNonce(nonce);

  return (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={200}>
        <ToastProvider>{children}</ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}
