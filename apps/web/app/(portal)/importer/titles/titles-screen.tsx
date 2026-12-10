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

import { CopyButton } from "@/components/copy-button";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TitleStatusBadges } from "@/components/title-status";
import { explainError } from "@/lib/api/problem";
import { listHeldTitles, type HeldTitle } from "@/lib/api/surrender";
import { formatDateTime, shortId } from "@/lib/format";
import { useWallet } from "@/lib/wallet/provider";

import { ConnectFirst, linkClass } from "../offer-parts";

/*
 * The titles the connected wallet's key holds (DESIGN §11.1, issue #47).
 *
 * On Cardano a title names the key that holds it, so the list is asked for by key and changes with
 * the wallet. From here a free title can be surrendered to the carrier to collect the cargo.
 */

/**
 * Starts with "titles", so that a transaction reaching its end makes the list stale along with
 * everything else cached about titles (lib/hooks/use-transaction.ts).
 */
export const heldTitlesKey = (keyHash: string) => ["titles", "held", keyHash] as const;

/** How often the list is read again: a carrier may approve, or a sale may complete, meanwhile. */
export const HELD_REFRESH_MS = 10_000;

export function useHeldTitles(keyHash: string | undefined) {
  return useQuery({
    queryKey: heldTitlesKey(keyHash ?? ""),
    queryFn: ({ signal }) => listHeldTitles(keyHash!, signal),
    refetchInterval: HELD_REFRESH_MS,
    enabled: keyHash !== undefined,
  });
}

export const surrenderHref = (titleId: string) => `/importer/titles/${titleId}/surrender`;

export function TitlesScreen() {
  const { connection } = useWallet();

  return (
    <PortalPage>
      <PageMasthead title="My titles">
        <p>
          The titles your wallet’s key holds. Surrender one to the carrier to collect the cargo. A title on
          Cardano names a key, so this list belongs to the wallet that is connected.
        </p>
        <PrivacyLabel kind="public-cardano" />
      </PageMasthead>

      {connection ? (
        <HeldTitles keyHash={connection.keyHash} />
      ) : (
        <ConnectFirst>
          Titles are held by a wallet’s key. Connect Lace or Eternl to see the ones yours holds.
        </ConnectFirst>
      )}
    </PortalPage>
  );
}

function HeldTitles({ keyHash }: { keyHash: string }) {
  const titles = useHeldTitles(keyHash);

  if (!titles.data) {
    if (titles.isError) {
      const explained = explainError(titles.error);
      return (
        <ErrorState
          title="Your titles could not be loaded"
          message={explained.message}
          requestId={explained.requestId}
          {...(explained.retry === "safe" ? { onRetry: () => void titles.refetch() } : {})}
        />
      );
    }
    return <LoadingState label="Loading the titles this wallet holds" className="panel" />;
  }

  if (titles.data.length === 0)
    return (
      <EmptyState
        title="This wallet holds no titles"
        action={
          <Link href="/importer/offers" className={buttonClass("secondary", "md")}>
            See your offers
          </Link>
        }
      >
        <p>A title shows here once a sale to this wallet’s key is confirmed on Cardano.</p>
      </EmptyState>
    );

  return (
    <>
      <Table aria-label="Titles held by this wallet">
        <thead>
          <tr>
            <Th>Title ID</Th>
            <Th>Bill number</Th>
            <Th>Vessel and voyage</Th>
            <Th>Status</Th>
            <Th>Held since</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {titles.data.map((title) => (
            <Row key={title.id} title={title} />
          ))}
        </tbody>
      </Table>
      {titles.isError ? (
        <p role="status" className="text-sm text-muted">
          The list could not be refreshed just now.
        </p>
      ) : null}
    </>
  );
}

/** What the link to a title's surrender page says, by how far the surrender has come. */
export function surrenderWord(title: Pick<HeldTitle, "status" | "surrenderRequest">): string {
  if (title.status === "retired") return "View surrender";
  if (title.status !== "surrender_requested") return "Surrender";
  return title.surrenderRequest?.approvedAt ? "Sign surrender" : "Surrender requested";
}

function Row({ title }: { title: HeldTitle }) {
  const word = surrenderWord(title);
  return (
    <tr className="align-top">
      <Td>
        <span className="flex items-center gap-2 whitespace-nowrap">
          {shortId(title.id)}
          <CopyButton
            value={title.id}
            label={`Copy the title ID of bill ${title.blNumber}`}
            copied="Title ID copied"
          />
        </span>
      </Td>
      <Td className="whitespace-nowrap">{title.blNumber}</Td>
      <Td>
        {title.vessel.name}
        <span className="block text-sm text-muted">Voyage {title.voyage}</span>
      </Td>
      <Td>
        <TitleStatusBadges title={title} />
      </Td>
      <Td className="whitespace-nowrap">{formatDateTime(title.acquiredAt ?? title.issuedAt)}</Td>
      <Td>
        <span className="flex flex-wrap gap-x-5 gap-y-1 whitespace-nowrap">
          <Link href={surrenderHref(title.id)} className={linkClass}>
            {word}
            <span className="sr-only">: bill {title.blNumber}</span>
          </Link>
          <Link href={`/verify/${title.id}`} className={linkClass}>
            Verify<span className="sr-only">: bill {title.blNumber} on Cardano</span>
          </Link>
        </span>
      </Td>
    </tr>
  );
}
