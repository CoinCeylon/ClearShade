import { ToastProvider, TooltipProvider } from "@clearshade/ui";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, type ReactNode } from "react";

import { ApiError, NetworkError } from "./api/problem";
import { SESSION_KEY } from "./api/session";
import type { ConsoleConfig } from "./config";

/** Retry a read at most twice, and only when the fault is not the request's own. */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  return error instanceof NetworkError || (error instanceof ApiError && error.status >= 500);
}

export function makeQueryClient(): QueryClient {
  // A 401 on any call means the session has ended: mark it so, and the shell goes to sign-in.
  const onError = (error: unknown) => {
    if (error instanceof ApiError && error.status === 401) client.setQueryData(SESSION_KEY, null);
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

export function Providers({ client, children }: { client: QueryClient; children: ReactNode }) {
  return (
    <QueryClientProvider client={client}>
      <TooltipProvider delayDuration={200}>
        <ToastProvider>{children}</ToastProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

const ConfigContext = createContext<ConsoleConfig | null>(null);

export function ConfigProvider({ config, children }: { config: ConsoleConfig; children: ReactNode }) {
  return <ConfigContext value={config}>{children}</ConfigContext>;
}

/** The bank this console belongs to. Pages are drawn only after the node has said who it is. */
export function useConfig(): ConsoleConfig {
  const config = useContext(ConfigContext);
  if (!config) throw new Error("useConfig needs a ConfigProvider above it");
  return config;
}
