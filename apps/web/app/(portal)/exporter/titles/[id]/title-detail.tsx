"use client";

import { Button, buttonClass, Notice, Skeleton } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Fact, Hex, Note } from "@/components/facts";
import { PageMasthead } from "@/components/page-masthead";
import {
  BillOfLadingPanel,
  IndexedNote,
  TimelinePanel,
  TitleFrame,
  TitlePanel,
} from "@/components/title-panels";
import { TitleStatusBadges } from "@/components/title-status";
import { TransactionStatus } from "@/components/transaction-status";
import { listFinancingRequests } from "@/lib/api/exporter";
import { explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { formatDateTime } from "@/lib/format";
import { useSession } from "@/lib/session";

import { FinancingBadge } from "../../exporter-labels";
import { TransferDialog, transferBlock } from "./transfer-dialog";

export const FINANCING_REQUESTS_KEY = ["exporter", "financing-requests"] as const;

export function ExporterTitle({ id }: { id: string }) {
  return (
    <TitleFrame
      id={id}
      backHref="/exporter/titles"
      missing="There is no title with this ID among the ones your organisation holds or has held. Check the address, or find the title in the list."
    >
      {(title) => <Body title={title} />}
    </TitleFrame>
  );
}

function Body({ title }: { title: TitleDetail }) {
  const session = useSession();
  // The transfer started from this page. It stays on show after it ends, so a refusal can be read.
  const [started, setStarted] = useState<string>();
  const transactionId = started ?? title.pendingTransactionId;

  // The portal has the session before any page is drawn; until then nothing is said about who holds what.
  const me = session.data?.organisation.id;
  const isHolder = me === title.holder.organisationId;
  const demoMode = session.data?.demoMode === true;
  const blocked = transferBlock(title, {
    isHolder,
    demoMode,
    inProgress: title.pendingTransactionId !== undefined,
  });

  return (
    <>
      <PageMasthead title={`Bill ${title.blNumber}`}>
        <TitleStatusBadges title={title} />
        <p>
          {title.vessel.name}, voyage {title.voyage}. Carrier code {title.carrierCode}.
        </p>
      </PageMasthead>

      {transactionId ? (
        <TitlePanel id="progress-heading" heading="Transaction progress">
          <TransactionStatus key={transactionId} transactionId={transactionId} />
        </TitlePanel>
      ) : null}

      <TitlePanel id="on-chain-heading" heading="On Cardano" privacy="public-cardano">
        <dl>
          <Fact term="Title ID">
            <Hex>{title.id}</Hex>
            <CopyButton value={title.id} label="Copy the title ID" copied="Title ID copied" />
          </Fact>
          <Fact term="Status">
            <TitleStatusBadges title={title} />
            {title.status === "issuing" ? <Note>The issue transaction is not confirmed yet.</Note> : null}
          </Fact>
          <Fact term="Carrier code">
            <p className="type-figures">{title.carrierCode}</p>
          </Fact>
          <Fact term="Holder">
            {isHolder ? (
              <>
                <p>Your organisation</p>
                <Note>Cardano shows the holder as a key, not by name.</Note>
              </>
            ) : (
              <>
                <p>{title.holder.name}</p>
                {me ? <Note>Your organisation no longer holds this title.</Note> : null}
              </>
            )}
            {title.holder.keyHash ? <Hex>{title.holder.keyHash}</Hex> : null}
          </Fact>
          <Fact term="Pledge">
            {title.pledged ? (
              <>
                <p>Pledged</p>
                <Note>
                  The title is locked for a lender: it cannot be transferred, sold or surrendered without the
                  lender. Cardano shows the lender as a one-time key and never names it.
                </Note>
              </>
            ) : (
              <p>Not pledged</p>
            )}
          </Fact>
          <Fact term="Listing">
            <p>{title.listed ? "Listed for sale" : "Not listed"}</p>
          </Fact>
        </dl>

        <div className="flex flex-wrap items-center gap-3 border-t border-line/70 pt-5">
          <Link href={`/verify/${title.id}`} className={buttonClass("secondary", "md")}>
            Check on Cardano
          </Link>
        </div>
        <IndexedNote title={title} />
      </TitlePanel>

      {me ? (
        <TitlePanel id="actions-heading" heading="Actions">
          <TransferDialog
            title={title}
            demoMode={demoMode}
            blocked={blocked}
            onStarted={setStarted}
            progressId="progress-heading"
          />
        </TitlePanel>
      ) : null}

      <Financing titleId={title.id} />
      <BillOfLadingPanel title={title} />
      <TimelinePanel title={title} />
    </>
  );
}

/**
 * Which banks the exporter asked to finance this title. The exporter knows this; the chain does
 * not. It is kept under an "Off-chain" label, apart from the pledge shown under "On Cardano".
 */
function Financing({ titleId }: { titleId: string }) {
  const requests = useQuery({
    queryKey: FINANCING_REQUESTS_KEY,
    queryFn: ({ signal }) => listFinancingRequests(signal),
  });
  const mine = requests.data?.filter((request) => request.titleId === titleId);

  return (
    <TitlePanel id="financing-heading" heading="Financing requests" privacy="off-chain">
      {mine === undefined ? (
        requests.isError ? (
          <Notice tone="refused" className="grid justify-items-start gap-2">
            <p>
              <strong className="font-semibold">The financing requests could not be loaded.</strong>{" "}
              {explainError(requests.error).message}
            </p>
            <Button variant="secondary" size="sm" onClick={() => void requests.refetch()}>
              Try again
            </Button>
          </Notice>
        ) : (
          <div role="status" className="grid gap-3">
            <span className="sr-only">Loading the financing requests</span>
            <Skeleton className="h-5 w-3/4" />
            <Skeleton className="h-5 w-1/2" />
          </div>
        )
      ) : mine.length === 0 ? (
        <p className="text-muted">You have not asked a bank to finance this title.</p>
      ) : (
        <ul className="grid">
          {mine.map((request) => (
            <li
              key={request.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-line/70 py-3.5"
            >
              <p className="font-medium text-ink">You asked {request.bank.name} for financing</p>
              <FinancingBadge status={request.status} />
              <p className="text-sm text-muted">
                <time dateTime={request.createdAt}>{formatDateTime(request.createdAt)}</time>
              </p>
            </li>
          ))}
        </ul>
      )}
      <Note>
        Which bank you asked is known to you, that bank and the platform. Cardano does not record it: a pledge
        there never names the lender. No loan amount is kept on the platform.
      </Note>
    </TitlePanel>
  );
}
