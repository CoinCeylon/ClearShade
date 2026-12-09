"use client";

import { Notice, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { readRegistry } from "@/lib/chain/read";
import { carrierLabel, type RegistryDatum } from "@/lib/chain/registry-datum";

import { ChainReadFailed, ChainSourceNote, Hex, RefreshButton, retryChainRead } from "./chain-parts";

/** Who is in the consortium, read from the registry's datum on Cardano. */
export function RegistryPanel() {
  const query = useQuery({
    queryKey: ["chain", "registry"],
    queryFn: ({ signal }) => readRegistry(signal),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
    retry: retryChainRead,
  });

  return (
    <section aria-labelledby="registry-heading" className="panel grid gap-5 p-6 sm:p-8">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 id="registry-heading" className="type-title text-2xl">
          Consortium registry
        </h2>
        <PrivacyLabel kind="public-cardano" />
        {query.data?.source ? (
          <div className="ml-auto">
            <RefreshButton busy={query.isFetching} onRefresh={() => void query.refetch()} />
          </div>
        ) : null}
      </div>
      <p className="max-w-[64ch] text-muted">
        The carriers that may issue titles, the banks that may lend against them, and how many admins must
        agree to change either list. A title is valid only if its carrier is listed here.
      </p>

      {query.isPending ? (
        <div role="status" className="grid gap-4 sm:grid-cols-3">
          <span className="sr-only">Reading the registry from Cardano</span>
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
          <Skeleton className="h-28" />
        </div>
      ) : query.isError ? (
        <ChainReadFailed error={query.error} onRetry={() => void query.refetch()} />
      ) : query.data.registry.state === "ok" ? (
        <>
          <RegistryFacts datum={query.data.registry.datum} />
          {query.data.source ? <ChainSourceNote source={query.data.source} /> : null}
        </>
      ) : query.data.registry.state === "rejected" ? (
        <Notice tone="refused" role="alert">
          The registry found on Cardano is not in the form ClearShade expects, so it is not shown.
        </Notice>
      ) : (
        <Notice>
          {query.data.registry.state === "not-deployed"
            ? "The registry is not live on Preprod yet."
            : "The registry token was not found on Preprod."}
        </Notice>
      )}
    </section>
  );
}

function Figure({ label, value, children }: { label: string; value: ReactNode; children?: ReactNode }) {
  return (
    <div className="grid content-start gap-1 rounded-panel bg-wash p-5">
      <dt className="text-sm font-medium text-muted">{label}</dt>
      <dd className="grid gap-1">
        <span className="type-display text-4xl">{value}</span>
        {children}
      </dd>
    </div>
  );
}

function RegistryFacts({ datum }: { datum: RegistryDatum }) {
  return (
    <div className="grid gap-5">
      <dl className="grid gap-4 sm:grid-cols-3">
        <Figure label="Carriers" value={datum.carriers.length} />
        <Figure label="Banks" value={datum.banks.length}>
          <span className="text-sm text-muted">Listed by key only. No bank is named on-chain.</span>
        </Figure>
        <Figure label="Admin threshold" value={`${datum.threshold} of ${datum.admins.length}`}>
          <span className="text-sm text-muted">admins must sign a change to the registry.</span>
        </Figure>
      </dl>

      <div className="grid gap-2">
        <h3 className="text-sm font-medium text-muted">Carrier codes</h3>
        {datum.carriers.length === 0 ? (
          <p className="text-muted">No carrier is registered yet.</p>
        ) : (
          <ul className="grid gap-2">
            {datum.carriers.map((carrier) => (
              <li
                key={carrier.key}
                className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-control border border-line px-4 py-3"
              >
                <span className="type-figures font-medium text-ink">{carrierLabel(carrier)}</span>
                <span className="text-sm text-muted">key</span>
                <Hex>{carrier.key}</Hex>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
