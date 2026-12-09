"use client";

import {
  buttonClass,
  EmptyState,
  ErrorState,
  LoadingState,
  PrivacyLabel,
  Table,
  Td,
  Th,
} from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { explainError } from "@/lib/api/problem";
import { listRegistryUpdates, type RegistryUpdate } from "@/lib/api/registry-updates";
import { FINAL_TX_STATUSES } from "@/lib/api/transactions";
import { formatDateTime } from "@/lib/format";
import { TX_POLL_MS } from "@/lib/hooks/use-transaction";

import { RegistryUnavailable, StandInNotice, useAdminRegistry } from "../admin-parts";

import { DemoGovernanceNote, REGISTRY_UPDATES_KEY, UpdateStatusBadge } from "./registry-parts";

/*
 * Changes to the consortium registry (DESIGN §5.2, §11.1, issue #57): the registry as it is, and
 * the changes that were prepared, each waiting for its admins or done.
 */

export function RegistryScreen() {
  return (
    <PortalPage>
      <PageMasthead title="Registry">
        <p>
          Who may issue titles, who may settle, and who may change this list. Each change is one Cardano
          transaction, signed by the registry’s admins.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>
      <Current />
      <Updates />
    </PortalPage>
  );
}

function Current() {
  const registry = useAdminRegistry();
  if (registry.isPending) return <LoadingState label="Reading the registry from Cardano" className="panel" />;
  if (registry.isError || registry.data.state !== "ok")
    return (
      <RegistryUnavailable
        read={registry.data && registry.data.state !== "ok" ? registry.data : undefined}
        error={registry.error}
        onRetry={() => void registry.refetch()}
      />
    );
  const { datum, source } = registry.data;
  return (
    <>
      {source === "stand-in" ? <StandInNotice /> : null}
      <section aria-labelledby="registry-now" className="panel grid gap-4 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 id="registry-now" className="type-title text-2xl">
            The registry now
          </h2>
          <PrivacyLabel kind="public-cardano" />
        </div>
        <p className="max-w-[64ch]">
          {datum.carriers.length} {datum.carriers.length === 1 ? "carrier" : "carriers"}, {datum.banks.length}{" "}
          {datum.banks.length === 1 ? "bank" : "banks"} and {datum.admins.length}{" "}
          {datum.admins.length === 1 ? "admin" : "admins"}.{" "}
          <strong className="font-semibold">
            {datum.threshold} of {datum.admins.length}
          </strong>{" "}
          {datum.admins.length === 1 ? "admin" : "admins"} must sign a change.
        </p>
        <DemoGovernanceNote />
        <div className="flex flex-wrap gap-3">
          <Link href="/admin/registry/updates/new" className={buttonClass("primary")}>
            Prepare a change
          </Link>
          <Link href="/admin" className={buttonClass("secondary")}>
            See every member
          </Link>
        </div>
      </section>
    </>
  );
}

const open = (update: RegistryUpdate) => !FINAL_TX_STATUSES.includes(update.status);

function Updates() {
  const updates = useQuery({
    queryKey: REGISTRY_UPDATES_KEY,
    queryFn: ({ signal }) => listRegistryUpdates(signal),
    // While a change is waiting or on its way, the list is asked again.
    refetchInterval: (query) => (query.state.data?.some(open) ? TX_POLL_MS : false),
  });

  if (!updates.data) {
    if (updates.isError) {
      const explained = explainError(updates.error);
      return (
        <ErrorState
          title="The prepared changes could not be loaded"
          message={explained.message}
          requestId={explained.requestId}
          {...(explained.retry === "safe" ? { onRetry: () => void updates.refetch() } : {})}
        />
      );
    }
    return <LoadingState label="Loading the prepared changes" className="panel" />;
  }
  if (updates.data.length === 0)
    return (
      <EmptyState title="No change has been prepared">
        <p>
          A change you prepare appears here with the signatures it has collected. Until one is confirmed on
          Cardano, the registry stays as it is.
        </p>
      </EmptyState>
    );

  return (
    <section aria-labelledby="updates-heading" className="grid gap-3">
      <h2 id="updates-heading" className="type-title text-xl">
        Prepared changes
      </h2>
      <Table aria-label="Prepared registry changes">
        <thead>
          <tr>
            <Th>Prepared</Th>
            <Th>By</Th>
            <Th>State</Th>
            <Th>Signatures</Th>
            <Th>
              <span className="sr-only">Open</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {updates.data.map((update) => (
            <tr key={update.id} className="align-top">
              <Td className="whitespace-nowrap">{formatDateTime(update.createdAt)}</Td>
              <Td>{update.createdBy ?? <span className="text-muted">Not recorded</span>}</Td>
              <Td>
                <UpdateStatusBadge status={update.status} />
              </Td>
              <Td>
                {update.signatures.length} of {update.signers.length}
              </Td>
              <Td>
                <Link
                  href={`/admin/registry/updates/${encodeURIComponent(update.id)}`}
                  className={buttonClass("secondary", "sm")}
                  aria-label={`Open the change prepared ${formatDateTime(update.createdAt)}`}
                >
                  Open
                </Link>
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </section>
  );
}
