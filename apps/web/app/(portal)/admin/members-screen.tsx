"use client";

import {
  Badge,
  buttonClass,
  EmptyState,
  ErrorState,
  LoadingState,
  Notice,
  PrivacyLabel,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";

import { ChainSourceNote } from "@/app/verify/chain-parts";
import { CopyButton } from "@/components/copy-button";
import { ExplorerLink } from "@/components/explorer-link";
import { Hex } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import type { AdminRegistry } from "@/lib/admin/registry";
import { getMidnightMembers, type MemberKind, type MemberName } from "@/lib/api/admin";
import { explainError } from "@/lib/api/problem";
import { carrierLabel } from "@/lib/chain/registry-datum";
import { config } from "@/lib/config";
import { formatDateTime } from "@/lib/format";

import {
  KeyHash,
  nameOf,
  RegistryUnavailable,
  StandInNotice,
  useAdminRegistry,
  useMemberNames,
} from "./admin-parts";

/*
 * Who is in the consortium, on both chains (DESIGN §11.1, issue #57).
 *
 * The Cardano registry is read from Cardano, not from the platform: the keys, the carrier codes and
 * the threshold are what the validators use. Only the organisations' names come from the platform,
 * and they are labelled off-chain. The Midnight members are read-only here: adding or removing one
 * needs the Midnight admin secret, which never reaches this app or the platform.
 */

export function MembersScreen() {
  return (
    <PortalPage>
      <PageMasthead title="Members">
        <p>The carriers, banks and admins of the consortium, as each chain holds them.</p>
        <ul className="flex flex-wrap gap-2">
          <li>
            <PrivacyLabel kind="public-cardano" />
          </li>
          <li>
            <Badge tone="midnight">Public on Midnight</Badge>
          </li>
          <li>
            <PrivacyLabel kind="off-chain" />
          </li>
        </ul>
      </PageMasthead>

      <Tabs defaultValue="cardano" className="grid grid-cols-[minmax(0,1fr)] gap-6">
        <TabsList aria-label="Chain">
          <TabsTrigger value="cardano">Cardano registry</TabsTrigger>
          <TabsTrigger value="midnight">Midnight members</TabsTrigger>
        </TabsList>
        <TabsContent value="cardano" className="grid grid-cols-[minmax(0,1fr)] gap-6">
          <CardanoRegistry />
        </TabsContent>
        <TabsContent value="midnight" className="grid grid-cols-[minmax(0,1fr)] gap-6">
          <MidnightMembers />
        </TabsContent>
      </Tabs>
    </PortalPage>
  );
}

/* Cardano */

function CardanoRegistry() {
  const registry = useAdminRegistry();
  const names = useMemberNames();

  if (registry.isPending) return <LoadingState label="Reading the registry from Cardano" className="panel" />;
  if (registry.isError || registry.data.state !== "ok")
    return (
      <RegistryUnavailable
        read={registry.data && registry.data.state !== "ok" ? registry.data : undefined}
        error={registry.error}
        onRetry={() => void registry.refetch()}
      />
    );

  return (
    <RegistryView
      registry={registry.data}
      names={names.data}
      namesFailed={names.isError && !names.data}
      refreshing={registry.isFetching}
    />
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

/** A name the platform keeps for a key, marked off-chain; or a plain statement that it keeps none. */
function Organisation({ name }: { name: string | null }) {
  return name ? (
    <span className="font-sans text-ink">{name}</span>
  ) : (
    <span className="font-sans text-muted">Not named by the platform</span>
  );
}

function KeyTable({
  label,
  kind,
  keys,
  names,
}: {
  label: string;
  kind: MemberKind;
  keys: string[];
  names: MemberName[] | undefined;
}) {
  return (
    <Table aria-label={label}>
      <thead>
        <tr>
          <Th>Key hash</Th>
          <Th>
            Name <span className="font-normal">(off-chain)</span>
          </Th>
        </tr>
      </thead>
      <tbody>
        {keys.map((key, index) => (
          <tr key={key} className="align-top">
            <Td>
              <KeyHash value={key} what={`the key hash of ${kind} ${index + 1}`} />
            </Td>
            <Td>
              <Organisation name={nameOf(names, kind, key)} />
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

export function RegistryView({
  registry,
  names,
  namesFailed,
  refreshing,
}: {
  registry: AdminRegistry;
  names: MemberName[] | undefined;
  namesFailed: boolean;
  refreshing: boolean;
}) {
  const { datum, utxo, source, chain } = registry;
  const output = `${utxo.txHash}#${utxo.index}`;

  return (
    <>
      {source === "stand-in" ? <StandInNotice /> : null}
      {namesFailed ? (
        <Notice role="status">
          The organisations’ names could not be loaded from the platform. The keys below are from Cardano and
          are complete without them.
        </Notice>
      ) : null}

      <section aria-labelledby="registry-summary" className="panel grid gap-5 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 id="registry-summary" className="type-title text-2xl">
            Registry on Cardano
          </h2>
          <PrivacyLabel kind="public-cardano" />
          <Link href="/admin/registry" className={`${buttonClass("secondary", "sm")} ml-auto`}>
            Change the registry
          </Link>
        </div>
        <dl className="grid gap-4 sm:grid-cols-3">
          <Figure label="Carriers" value={datum.carriers.length} />
          <Figure label="Banks" value={datum.banks.length} />
          <Figure label="Admin threshold" value={`${datum.threshold} of ${datum.admins.length}`}>
            <span className="text-sm text-muted">admins must sign a change to the registry.</span>
          </Figure>
        </dl>
        <div className="grid gap-1.5">
          <h3 className="text-sm font-medium text-muted">Registry output</h3>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Hex>{output}</Hex>
            <CopyButton value={output} label="Copy the registry output" copied="Output copied" />
            {source === "cardano" ? (
              <ExplorerLink href={config.cardanoTxUrl(utxo.txHash)}>
                See its transaction on the explorer
              </ExplorerLink>
            ) : null}
          </p>
          <p className="text-sm text-muted">
            The one output that holds the registry’s token. Each change to the registry spends it and makes a
            new one.
          </p>
        </div>
        {chain ? <ChainSourceNote source={chain} /> : null}
        <p role="status" className="sr-only">
          {refreshing ? "Reading the registry again" : ""}
        </p>
      </section>

      <section aria-labelledby="carriers-heading" className="grid gap-3">
        <h2 id="carriers-heading" className="type-title text-xl">
          Carriers
        </h2>
        <p className="max-w-[64ch] text-muted">
          A title is valid only if its carrier’s key is listed here. The code goes into the shipment key that
          banks register on Midnight.
        </p>
        {datum.carriers.length === 0 ? (
          <Notice>No carrier is in the registry. No title can be issued until one is added.</Notice>
        ) : (
          <Table aria-label="Carriers in the registry">
            <thead>
              <tr>
                <Th>Code</Th>
                <Th>Key hash</Th>
                <Th>
                  Organisation <span className="font-normal">(off-chain)</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {datum.carriers.map((carrier) => (
                <tr key={carrier.key} className="align-top">
                  <Td className="font-medium">{carrierLabel(carrier)}</Td>
                  <Td>
                    <KeyHash value={carrier.key} what={`the key hash of carrier ${carrierLabel(carrier)}`} />
                  </Td>
                  <Td>
                    <Organisation name={nameOf(names, "carrier", carrier.key)} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </section>

      <section aria-labelledby="banks-heading" className="grid gap-3">
        <h2 id="banks-heading" className="type-title text-xl">
          Banks
        </h2>
        <p className="max-w-[64ch] text-muted">
          Banks listed here may mint test deposits and confirm a sale that is settled through the banks.
          Cardano lists them by key only.
        </p>
        {datum.banks.length === 0 ? (
          <Notice>No bank is in the registry.</Notice>
        ) : (
          <KeyTable label="Banks in the registry" kind="bank" keys={datum.banks} names={names} />
        )}
      </section>

      <section aria-labelledby="admins-heading" className="grid gap-3">
        <h2 id="admins-heading" className="type-title text-xl">
          Admins
        </h2>
        <p className="max-w-[64ch] text-muted">
          {datum.threshold} of these {datum.admins.length} keys must sign every change to the registry.
        </p>
        <KeyTable label="Admins of the registry" kind="admin" keys={datum.admins} names={names} />
      </section>
    </>
  );
}

/* Midnight */

export const MIDNIGHT_MEMBERS_KEY = ["admin", "midnight-members"] as const;

function MidnightMembers() {
  const members = useQuery({
    queryKey: MIDNIGHT_MEMBERS_KEY,
    queryFn: ({ signal }) => getMidnightMembers(signal),
    staleTime: 20_000,
  });

  if (!members.data) {
    if (members.isError) {
      const explained = explainError(members.error);
      return (
        <ErrorState
          title="The Midnight members could not be loaded"
          message={explained.message}
          requestId={explained.requestId}
          {...(explained.retry === "safe" ? { onRetry: () => void members.refetch() } : {})}
        />
      );
    }
    return <LoadingState label="Loading the members on Midnight" className="panel" />;
  }

  const { contractAddress, network, leaves, blockHeight, readAt } = members.data;
  const current = leaves.filter((leaf) => !leaf.removed).length;

  return (
    <>
      <section aria-labelledby="midnight-contract" className="panel grid gap-4 p-6 sm:p-8">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <h2 id="midnight-contract" className="type-title text-2xl">
            Financing registry on Midnight
          </h2>
          <Badge tone="midnight">Public on Midnight</Badge>
        </div>
        <div className="grid gap-1.5">
          <h3 className="text-sm font-medium text-muted">Contract address</h3>
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Hex>{contractAddress}</Hex>
            <CopyButton
              value={contractAddress}
              label="Copy the contract address"
              copied="Contract address copied"
            />
          </p>
        </div>
        <p className="text-sm text-muted">
          Read by the platform from the Midnight indexer, network <span className="text-ink">{network}</span>
          {blockHeight !== undefined ? (
            <>
              , block <span className="type-figures">{blockHeight}</span>
            </>
          ) : null}
          {readAt ? <>, at {formatDateTime(readAt)}</> : null}.
        </p>
        <Notice>
          <strong className="font-semibold">Read-only here.</strong> Adding or removing a member needs the
          Midnight admin secret. That secret never reaches this app or the platform: the consortium runs the
          onboarding and removal scripts on its own machine.
        </Notice>
      </section>

      {leaves.length === 0 ? (
        <EmptyState title="No member has been added yet">
          <p>
            A bank becomes a member when the consortium adds its leaf to the contract. Until then no bank can
            register a claim.
          </p>
        </EmptyState>
      ) : (
        <section aria-labelledby="leaves-heading" className="grid gap-3">
          <h2 id="leaves-heading" className="type-title text-xl">
            Member leaves
          </h2>
          <p className="max-w-[64ch] text-muted">
            {current} of {leaves.length} {leaves.length === 1 ? "leaf is a" : "leaves are"} current{" "}
            {current === 1 ? "member" : "members"}. A leaf is a hash and names no bank. A removed member’s
            leaf is overwritten with zeros.
          </p>
          <Table aria-label="Member leaves on Midnight">
            <thead>
              <tr>
                <Th>Index</Th>
                <Th>Leaf</Th>
                <Th>State</Th>
              </tr>
            </thead>
            <tbody>
              {leaves.map((leaf) => (
                <tr key={leaf.index} className="align-top">
                  <Td>{leaf.index}</Td>
                  <Td>
                    <Hex className={leaf.removed ? "text-muted" : undefined}>{leaf.leafHash}</Hex>
                  </Td>
                  <Td>{leaf.removed ? <Badge>Removed</Badge> : <Badge tone="ok">Member</Badge>}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </section>
      )}
    </>
  );
}
