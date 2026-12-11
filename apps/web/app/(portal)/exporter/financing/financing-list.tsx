"use client";

import { EmptyState, ErrorState, LoadingState, PrivacyLabel, Table, Td, Th } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";

import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { TITLES_REFRESH_MS } from "@/components/title-list";
import { bankLabel, listFinancingRequests } from "@/lib/api/financing";
import { explainError } from "@/lib/api/problem";
import { formatDateTime } from "@/lib/format";

import { BillLink } from "../dashboard";
import { declineReason, FINANCING_REQUESTS_KEY, FinancingBadge, INSTRUMENT_LABEL } from "../exporter-labels";

/*
 * Every financing request the exporter has sent. There is no amount column, and there is no
 * amount to show: a loan's terms are agreed with the bank and never reach the platform.
 */
export function FinancingList() {
  const requests = useQuery({
    queryKey: FINANCING_REQUESTS_KEY,
    queryFn: ({ signal }) => listFinancingRequests(signal),
    refetchInterval: TITLES_REFRESH_MS,
  });

  return (
    <PortalPage>
      <PageMasthead title="Financing">
        <p>
          The banks you have asked to finance a shipment. Only you, the bank you asked and the platform know
          which bank it was. Amounts and terms stay with the bank.
        </p>
        <PrivacyLabel kind="off-chain" />
      </PageMasthead>

      {requests.data === undefined ? (
        requests.isError ? (
          <Failure error={requests.error} retry={() => void requests.refetch()} />
        ) : (
          <LoadingState label="Loading your financing requests" className="panel" />
        )
      ) : requests.data.length === 0 ? (
        <EmptyState title="No financing requests yet">
          Open one of your titles and choose “Request financing” to ask a member bank.
        </EmptyState>
      ) : (
        <Table aria-label="Financing requests">
          <thead>
            <tr>
              <Th>Bill of lading</Th>
              <Th>Bank</Th>
              <Th>Kind</Th>
              <Th>Status</Th>
              <Th>Sent</Th>
            </tr>
          </thead>
          <tbody>
            {requests.data.map((request) => (
              <tr key={request.id}>
                <Td>
                  {request.titleId ? (
                    <BillLink titleId={request.titleId} blNumber={request.blNumber} />
                  ) : (
                    <span className="type-figures">{request.blNumber}</span>
                  )}
                </Td>
                <Td className="font-sans">{bankLabel(request.bank)}</Td>
                <Td className="font-sans">{INSTRUMENT_LABEL[request.instrument]}</Td>
                <Td className="font-sans">
                  <FinancingBadge status={request.status} />
                  {declineReason(request) ? (
                    <p className="mt-1.5 text-sm text-muted">{declineReason(request)}</p>
                  ) : null}
                </Td>
                <Td className="whitespace-nowrap">
                  <time dateTime={request.createdAt}>{formatDateTime(request.createdAt)}</time>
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
      title="Your financing requests could not be loaded"
      message={explained.message}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry: retry } : {})}
    />
  );
}
