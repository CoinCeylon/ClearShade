"use client";

import { Badge, ErrorState, PrivacyLabel, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { config } from "@/lib/config";
import { readTitle, type ChainSource, type RegistryRead, type TitleRead } from "@/lib/chain/read";
import { carrierLabel } from "@/lib/chain/registry-datum";
import type { TitleStatus } from "@/lib/chain/title-datum";

import {
  ChainReadFailed,
  ChainSourceNote,
  ExplorerLink,
  Fact,
  Hex,
  Note,
  RawDatumDetails,
  RefreshButton,
  retryChainRead,
  when,
} from "./chain-parts";
import { CheckerKey } from "./checker-key";
import { PdfCheck } from "./pdf-check";
import { TitleHistory, useTitleHistory } from "./title-history";

type OkTitle = Extract<TitleRead, { state: "ok" }>;

/**
 * One title, read from Cardano. Takes no facts from the platform, and has no fallback to it.
 * `docSalt` comes from a bill's QR link and fills in the document check.
 */
export function TitleView({
  titleId,
  docSalt = null,
  docSaltInvalid = false,
}: {
  titleId: string;
  docSalt?: string | null;
  docSaltInvalid?: boolean;
}) {
  const query = useQuery({
    queryKey: ["chain", "title", titleId],
    queryFn: ({ signal }) => readTitle(titleId, signal),
    staleTime: 20_000,
    refetchOnWindowFocus: false,
    retry: retryChainRead,
  });
  const refresh = () => void query.refetch();

  if (query.isPending) return <TitleSkeleton />;
  if (query.isError) return <ChainReadFailed error={query.error} onRetry={refresh} />;

  const { title, registry, source } = query.data;
  switch (title.state) {
    case "not-deployed":
      return (
        <Message title="Titles are not live on Preprod yet">
          The title contract has not been deployed to the Cardano Preprod test network, so there is nothing to
          check this ID against. The <Link href="/verify">consortium registry</Link> is read from the chain as
          soon as it is live.
        </Message>
      );
    case "not-found":
      return <NoLiveTitle titleId={titleId} source={source} busy={query.isFetching} onRefresh={refresh} />;
    case "rejected":
      return (
        <ErrorState
          title="This is not a valid ClearShade title"
          message={
            title.why === "wrong-address"
              ? "A token with this ID exists, but it is not held by the ClearShade title contract. Do not rely on it."
              : title.why === "several-outputs"
                ? "This ID was found in more than one place on-chain, which a real title never is. Do not rely on it."
                : "A token with this ID exists, but what is stored with it is not a ClearShade title. Do not rely on it."
          }
        />
      );
    case "ok": {
      const history = <TitleHistory key="history" titleId={titleId} />;
      const check = (
        <PdfCheck
          key="check"
          docCommitment={title.datum.docCommitment}
          initialSalt={docSalt}
          saltInvalid={docSaltInvalid}
        />
      );
      return (
        <>
          <TitleSummaryCard
            titleId={titleId}
            title={title}
            registry={registry}
            source={source}
            busy={query.isFetching}
            onRefresh={refresh}
          />
          {/* Someone who scanned a bill's QR code came to check the document, so that comes first. */}
          {docSalt ? [check, history] : [history, check]}
        </>
      );
    }
  }
}

/**
 * No unspent output holds the title's token. Its history says which case this is: never issued,
 * or issued and since surrendered to the carrier, which retires it.
 */
function NoLiveTitle({
  titleId,
  source,
  busy,
  onRefresh,
}: {
  titleId: string;
  source: ChainSource | null;
  busy: boolean;
  onRefresh: () => void;
}) {
  const history = useTitleHistory(titleId, true);
  const refresh = () => {
    onRefresh();
    history.refresh();
  };

  if (history.pending) return <TitleSkeleton />;
  if (history.index.isError) return <ChainReadFailed error={history.index.error} onRetry={refresh} />;

  if (history.count === 0 || history.count === undefined)
    return (
      <Message title="No title with this ID" source={source} busy={busy} onRefresh={refresh}>
        No title with this ID has been issued on Cardano Preprod. Check it against the ID on the title&rsquo;s
        page or in the bill&rsquo;s QR code.
      </Message>
    );

  const { latest } = history;
  return (
    <>
      {latest?.kind === "surrendered" ? (
        <section
          aria-labelledby="title-heading"
          className="panel grid grid-cols-[minmax(0,1fr)] gap-5 p-6 sm:p-8"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <h2 id="title-heading" className="type-title text-2xl">
              Title
            </h2>
            <Badge>Retired</Badge>
            <div className="ml-auto">
              <RefreshButton busy={busy} onRefresh={refresh} />
            </div>
          </div>
          <div className="grid justify-items-start gap-2">
            <Hex className="text-[0.9375rem]">{titleId}</Hex>
            <PrivacyLabel kind="public-cardano" />
          </div>
          <p className="max-w-[64ch] text-ink">
            Retired: surrendered to the carrier on {when(latest.time)}. The title&rsquo;s token was burned in
            that transaction, so this title can never be pledged, sold or used again.
          </p>
          <div className="grid gap-2 border-t border-line/70 pt-4">
            {source ? <ChainSourceNote source={source} /> : null}
            <p className="text-sm">
              <ExplorerLink href={config.cardanoTxUrl(latest.txHash)}>
                See the surrender transaction on a block explorer
              </ExplorerLink>
            </p>
          </div>
        </section>
      ) : (
        <Message title="No live title with this ID" source={source} busy={busy} onRefresh={refresh}>
          This ID has a history on Cardano, but no live title holds it now, and its history does not end with
          a surrender to the carrier. Do not rely on it.
        </Message>
      )}
      <TitleHistory titleId={titleId} eager />
    </>
  );
}

function TitleSkeleton() {
  return (
    <div role="status" className="panel grid grid-cols-[minmax(0,1fr)] gap-5 p-6 sm:p-8">
      <span className="sr-only">Reading the title from Cardano</span>
      <Skeleton className="h-8 w-56" />
      <Skeleton className="h-5 w-full max-w-xl" />
      <div className="grid gap-4 pt-2">
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
        <Skeleton className="h-12" />
      </div>
    </div>
  );
}

function Message({
  title,
  children,
  source,
  busy = false,
  onRefresh,
}: {
  title: string;
  children: React.ReactNode;
  source?: ChainSource | null;
  busy?: boolean;
  onRefresh?: () => void;
}) {
  return (
    <section className="panel grid justify-items-start gap-3 p-6 sm:p-8">
      <h2 className="type-title text-2xl">{title}</h2>
      <p className="max-w-[64ch] text-muted [&_a]:text-ink [&_a]:underline [&_a]:underline-offset-4">
        {children}
      </p>
      {source ? <ChainSourceNote source={source} className="mt-2" /> : null}
      {onRefresh ? <RefreshButton busy={busy} onRefresh={onRefresh} /> : null}
    </section>
  );
}

function StatusBadges({ status }: { status: TitleStatus }) {
  if (status.kind === "Active") return <Badge tone="ok">Active</Badge>;
  if (status.kind === "Pledged") return <Badge tone="accent">Pledged</Badge>;
  return (
    <>
      <Badge tone="accent">Listed for sale</Badge>
      {status.pledge ? <Badge tone="accent">Pledged</Badge> : null}
    </>
  );
}

function TitleSummaryCard({
  titleId,
  title,
  registry,
  source,
  busy,
  onRefresh,
}: {
  titleId: string;
  title: OkTitle;
  registry: RegistryRead;
  source: ChainSource | null;
  busy: boolean;
  onRefresh: () => void;
}) {
  const { datum } = title;
  const { status } = datum;
  const pledge = status.kind === "Pledged" ? status.pledge : status.kind === "Listed" ? status.pledge : null;
  const terms = status.kind === "Listed" ? status.terms : null;

  return (
    <section
      aria-labelledby="title-heading"
      className="panel grid grid-cols-[minmax(0,1fr)] gap-5 p-6 sm:p-8"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 id="title-heading" className="type-title text-2xl">
          Title
        </h2>
        <StatusBadges status={status} />
        <div className="ml-auto">
          <RefreshButton busy={busy} onRefresh={onRefresh} />
        </div>
      </div>
      <div className="grid justify-items-start gap-2">
        <Hex className="text-[0.9375rem]">{titleId}</Hex>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <PrivacyLabel kind="public-cardano" />
          <Note>
            Everything on this card is public on Cardano. It shows no company name, bank name or amount lent.
          </Note>
        </div>
      </div>

      <dl>
        <Fact term="Carrier">
          <Carrier keyHash={datum.carrier} title={title} registry={registry} />
        </Fact>
        <Fact term="Holder">
          <Hex>{datum.holder}</Hex>
          <Note>Linked to a company only through the platform.</Note>
        </Fact>
        <Fact term="Pledge">
          {pledge ? (
            <>
              <span className="font-medium text-ink">Pledged</span>
              <Note>Pledged: the lender is a one-time key and is not named.</Note>
              <Note>The lender may enforce the pledge after {when(pledge.enforceableAfter)}.</Note>
            </>
          ) : (
            <>
              <span className="font-medium text-ink">Not pledged</span>
              <Note>
                No pledge is recorded on Cardano. This does not show whether a bank has financed the shipment:
                banks record loans privately on Midnight, and this page cannot see them.
              </Note>
            </>
          )}
        </Fact>
        <Fact term="Listing">
          {terms ? (
            <>
              <span className="font-medium text-ink">Listed for sale to one buyer</span>
              <Note>
                {terms.settlement.kind === "AtomicSwap"
                  ? "Settles on-chain: the title and the payment change hands in one transaction."
                  : "Settles when the buyer's bank confirms payment."}{" "}
                The offer closes on {when(terms.expiresAt)}.
              </Note>
            </>
          ) : (
            <span className="font-medium text-ink">Not listed</span>
          )}
        </Fact>
        <CheckerKey reportHash={pledge?.reportHash ?? null} />
      </dl>

      <RawDatumDetails datum={datum} output={`${title.txHash}#${title.txIndex}`} />

      <div className="grid gap-2 border-t border-line/70 pt-4">
        {source ? <ChainSourceNote source={source} /> : null}
        <p className="text-sm">
          <ExplorerLink href={config.cardanoTxUrl(title.txHash)}>
            See the latest transaction on a block explorer
          </ExplorerLink>
        </p>
      </div>
    </section>
  );
}

function Carrier({ keyHash, title, registry }: { keyHash: string; title: OkTitle; registry: RegistryRead }) {
  return (
    <>
      {title.carrier ? (
        <span className="type-figures font-medium text-ink">{carrierLabel(title.carrier)}</span>
      ) : registry.state === "ok" ? (
        <Badge tone="refused">No longer in the registry</Badge>
      ) : (
        <Note>The registry could not be read, so the carrier&rsquo;s code is not shown.</Note>
      )}
      <Hex>{keyHash}</Hex>
    </>
  );
}
