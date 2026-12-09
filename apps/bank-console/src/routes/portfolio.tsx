import { Badge, EmptyState, ErrorState, LoadingState, PrivacyLabel, Table, Td, Th } from "@clearshade/ui";
import { Link } from "react-router";

import { usePortfolio, type Loan } from "../api/loans";
import { explainError } from "../api/problem";
import { COLLATERAL_WORDS, LOAN_STATE_WORDS, TITLE_STATE_WORDS } from "../financing/words";
import { formatAmount, formatDate } from "../format";
import { usePageTitle } from "../page-title";
import { useConfig } from "../providers";

export const loanTone = (state: Loan["state"]) =>
  state === "repaid" ? "ok" : state === "enforced" ? "refused" : "accent";

/** Every loan the bank has booked, with or without a pledge. */
export function Portfolio() {
  usePageTitle("Portfolio");
  const { displayName } = useConfig();
  const portfolio = usePortfolio();

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Portfolio</h1>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="private-bank" />
          Clients, amounts and tenors are never sent to the platform.
        </p>
      </div>

      {portfolio.isError && !portfolio.data ? (
        <ErrorState
          title="The portfolio could not be loaded"
          message={explainError(portfolio.error).message}
          requestId={explainError(portfolio.error).requestId}
          onRetry={() => void portfolio.refetch()}
        />
      ) : !portfolio.data ? (
        <LoadingState label="Loading the portfolio" />
      ) : portfolio.data.items.length === 0 ? (
        <EmptyState title="No loans yet">
          <p>
            {displayName} has booked no loans through its node. A loan appears here when an officer approves a
            financing request.
          </p>
        </EmptyState>
      ) : (
        <Table aria-label="Loans">
          <thead>
            <tr>
              <Th>Client</Th>
              <Th>Collateral</Th>
              <Th className="text-right">Amount</Th>
              <Th>Tenor</Th>
              <Th>Enforceable after</Th>
              <Th>Claim expires</Th>
              <Th>Title on Cardano</Th>
              <Th>Loan</Th>
            </tr>
          </thead>
          <tbody>
            {portfolio.data.items.map((loan) => (
              <tr key={loan.id}>
                <Td>
                  <Link
                    to={`/portfolio/${loan.id}`}
                    className="rounded-sm font-medium underline underline-offset-4"
                  >
                    {loan.exporter}
                  </Link>
                  {loan.clientRef ? (
                    <p className="type-figures text-sm text-muted">{loan.clientRef}</p>
                  ) : null}
                </Td>
                <Td>{COLLATERAL_WORDS[loan.collateral]}</Td>
                <Td className="type-figures text-right whitespace-nowrap">
                  {formatAmount(loan.amount, loan.currency)}
                </Td>
                <Td className="whitespace-nowrap">{loan.tenorDays} days</Td>
                <Td className="whitespace-nowrap">
                  {loan.enforceableAfter ? formatDate(loan.enforceableAfter) : "Nothing to enforce"}
                </Td>
                <Td className="whitespace-nowrap">{formatDate(loan.claimExpiresAt)}</Td>
                <Td>{loan.titleState ? TITLE_STATE_WORDS[loan.titleState] : "No title"}</Td>
                <Td>
                  <Badge tone={loanTone(loan.state)}>{LOAN_STATE_WORDS[loan.state]}</Badge>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}
