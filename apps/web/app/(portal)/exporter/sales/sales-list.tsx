"use client";

import { EmptyState, ErrorState, LoadingState, PrivacyLabel, Table, Td, Th } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";

import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TITLES_REFRESH_MS } from "@/components/title-list";
import { listOwnListings, type Listing } from "@/lib/api/listings";
import { explainError } from "@/lib/api/problem";
import { formatDateTime, shortId } from "@/lib/format";

import { BillLink, linkClass } from "../dashboard";
import { formatTusd, ListingBadge, SETTLEMENT_LABEL } from "../exporter-labels";

/** Whether the seller's confirmation of the buyer's payment is the next step of this sale. */
export const awaitsFunds = (listing: Pick<Listing, "settlement" | "status" | "fundsConfirmedAt">) =>
  listing.settlement === "bank_confirmed" && listing.status === "open" && !listing.fundsConfirmedAt;

/* Every sale the exporter has started, with what Cardano shows of each. */
export function SalesList() {
  const listings = useQuery({
    queryKey: ["exporter", "listings"],
    queryFn: ({ signal }) => listOwnListings(undefined, signal),
    refetchInterval: TITLES_REFRESH_MS,
  });

  return (
    <PortalPage>
      <PageMasthead title="Sales">
        <p>
          The titles you have offered to a buyer. A listing is public on Cardano once it is listed; a sale
          still waiting for your lender is not.
        </p>
        <ul className="flex flex-wrap gap-2">
          <li>
            <PrivacyLabel kind="public-cardano" />
          </li>
          <li>
            <PrivacyLabel kind="off-chain" />
          </li>
        </ul>
      </PageMasthead>

      {listings.data === undefined ? (
        listings.isError ? (
          <Failure error={listings.error} retry={() => void listings.refetch()} />
        ) : (
          <LoadingState label="Loading your sales" className="panel" />
        )
      ) : listings.data.length === 0 ? (
        <EmptyState title="No sales yet">
          Open one of your titles and choose “List for sale” to offer it to a buyer.
        </EmptyState>
      ) : (
        <Table aria-label="Sales">
          <thead>
            <tr>
              <Th>Bill of lading</Th>
              <Th>Status</Th>
              <Th>How it settles</Th>
              <Th>Buyer</Th>
              <Th>Price or terms</Th>
              <Th>Offer expires</Th>
              <Th>
                <span className="sr-only">Next step</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {listings.data.map((listing) => (
              <tr key={listing.id}>
                <Td>
                  <BillLink titleId={listing.titleId} blNumber={listing.blNumber} />
                </Td>
                <Td className="font-sans">
                  <ListingBadge status={listing.status} />
                </Td>
                <Td className="font-sans">{SETTLEMENT_LABEL[listing.settlement]}</Td>
                <Td className="font-sans">{listing.buyer.name ?? shortId(listing.buyer.keyHash)}</Td>
                <Td>
                  {listing.price ? (
                    formatTusd(listing.price)
                  ) : listing.termsHash ? (
                    <span title={listing.termsHash}>Terms hash {shortId(listing.termsHash)}</span>
                  ) : (
                    <span className="font-sans text-muted">Set by your lender</span>
                  )}
                </Td>
                <Td className="whitespace-nowrap">
                  <time dateTime={listing.expiresAt}>{formatDateTime(listing.expiresAt)}</time>
                </Td>
                <Td className="font-sans whitespace-nowrap">
                  {awaitsFunds(listing) ? (
                    <Link href={`/exporter/listings/${listing.id}/confirm`} className={linkClass}>
                      Confirm funds <span className="sr-only">for bill {listing.blNumber}</span>
                    </Link>
                  ) : null}
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </PortalPage>
  );
}

function Failure({ error, retry }: { error: unknown; retry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="Your sales could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry: retry } : {})}
    />
  );
}
