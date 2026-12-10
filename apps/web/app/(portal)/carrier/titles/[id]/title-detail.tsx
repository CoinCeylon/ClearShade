"use client";

import { buttonClass } from "@clearshade/ui";
import Link from "next/link";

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
import type { TitleDetail as Title } from "@/lib/api/titles";

export const CARRIER_TITLES = "/carrier/titles";
export const NO_SUCH_CARRIER_TITLE =
  "There is no title with this ID among the ones your line has issued. Check the address, or find the title in the list.";

export function TitleDetail({ id }: { id: string }) {
  return (
    <TitleFrame id={id} backHref={CARRIER_TITLES} missing={NO_SUCH_CARRIER_TITLE}>
      {(data) => (
        <>
          <PageMasthead title={`Bill ${data.blNumber}`}>
            <TitleStatusBadges title={data} />
            <p>
              {data.vessel.name}, voyage {data.voyage}. Held by {data.holder.name}.
            </p>
          </PageMasthead>

          {data.pendingTransactionId ? (
            <TitlePanel id="progress-heading" heading="Transaction in progress">
              <TransactionStatus transactionId={data.pendingTransactionId} />
            </TitlePanel>
          ) : null}

          <OnChain title={data} />
          <BillOfLadingPanel title={data} />
          <TimelinePanel title={data} />
        </>
      )}
    </TitleFrame>
  );
}

function OnChain({ title }: { title: Title }) {
  return (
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
        <Fact term="Holder">
          <p>{title.holder.name}</p>
          <Note>Cardano shows the holder as a key, not by name. The name is known to the platform only.</Note>
        </Fact>
        <Fact term="Pledge">
          {title.pledged ? (
            <>
              <p>Pledged</p>
              <Note>
                The title is locked for a lender and cannot be transferred. The lender is a one-time key on
                Cardano and is not named; a carrier is not told who it is.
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
        <Link href={`${CARRIER_TITLES}/${title.id}/print`} className={buttonClass("secondary", "md")}>
          Print QR code
        </Link>
      </div>
      <IndexedNote title={title} />
    </TitlePanel>
  );
}
