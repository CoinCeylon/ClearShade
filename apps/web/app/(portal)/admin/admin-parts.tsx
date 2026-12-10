"use client";

import { ErrorState, Notice } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";

import { ChainReadFailed, retryChainRead } from "@/app/verify/chain-parts";
import { CopyButton } from "@/components/copy-button";
import { Hex } from "@/components/facts";
import { ADMIN_REGISTRY_KEY, readAdminRegistry, type AdminRegistryRead } from "@/lib/admin/registry";
import { listMemberNames, type MemberKind, type MemberName } from "@/lib/api/admin";

/* Pieces the consortium admin's screens share (issue #57). */

/** The registry, read from Cardano and not from the platform. */
export function useAdminRegistry() {
  return useQuery({
    queryKey: ADMIN_REGISTRY_KEY,
    queryFn: ({ signal }) => readAdminRegistry(signal),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
    retry: retryChainRead,
  });
}

export const MEMBER_NAMES_KEY = ["admin", "member-names"] as const;

/** The names the platform keeps for the registry's keys. Cardano holds only the keys. */
export function useMemberNames() {
  return useQuery({
    queryKey: MEMBER_NAMES_KEY,
    queryFn: ({ signal }) => listMemberNames(signal),
    staleTime: 60_000,
  });
}

/** The platform's name for a key in one of the registry's lists, if it has one. */
export function nameOf(names: MemberName[] | undefined, kind: MemberKind, keyHash: string): string | null {
  return names?.find((entry) => entry.kind === kind && entry.keyHash === keyHash)?.name ?? null;
}

/** A key hash in full, with a way to copy it. `what` names it for a screen reader: "the key of carrier SOLU". */
export function KeyHash({ value, what }: { value: string; what: string }) {
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <Hex>{value}</Hex>
      <CopyButton value={value} label={`Copy ${what}`} copied="Key hash copied" />
    </span>
  );
}

/** Said wherever the stand-in answered for Cardano, so nobody takes it for a chain read. */
export function StandInNotice() {
  return (
    <Notice>
      <strong className="font-semibold">Practice mode.</strong> No platform API is connected, so this registry
      is the stand-in’s. Nothing here was read from Cardano, and its keys are made up.
    </Notice>
  );
}

/**
 * A registry read that did not give a registry. A missing registry is an error for the admin, not
 * an empty list: without it no carrier can issue and no bank can settle.
 */
export function RegistryUnavailable({
  read,
  error,
  onRetry,
}: {
  /** What was read, when something was. */
  read: Exclude<AdminRegistryRead, { state: "ok" }> | undefined;
  error: unknown;
  onRetry: () => void;
}) {
  if (!read) return <ChainReadFailed error={error} onRetry={onRetry} />;
  if (read.state === "rejected")
    return (
      <ErrorState
        title="The registry on Cardano cannot be trusted"
        message="An output holds the registry token, but not in the form ClearShade expects, so its contents are not shown. Check the deployment before changing anything."
        onRetry={onRetry}
      />
    );
  return (
    <ErrorState
      title="Registry not found: check deployments"
      message={
        read.state === "not-deployed"
          ? "No registry is recorded for this deployment. Deploy the contracts, then record the registry’s policy and address in deployments/preprod.json."
          : "No output on Cardano Preprod holds the registry token recorded in deployments/preprod.json."
      }
      onRetry={onRetry}
    />
  );
}
