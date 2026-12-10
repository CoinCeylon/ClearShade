"use client";

import { Badge, ErrorState, LoadingState, Notice, PrivacyLabel, type BadgeTone } from "@clearshade/ui";
import { useQuery } from "@tanstack/react-query";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import { ExplorerLink } from "@/components/explorer-link";
import { Hex } from "@/components/facts";
import { PageMasthead, PortalPage } from "@/components/page-masthead";
import { getHealth, type Health, type HealthState } from "@/lib/api/admin";
import { explainError } from "@/lib/api/problem";
import { config } from "@/lib/config";
import { formatAda, formatDateTime } from "@/lib/format";

/*
 * Whether the parts the platform depends on are answering (DESIGN §11.1, issue #57).
 *
 * Everything here is the platform's own report of itself. If the platform is down there is no
 * report, and the page says that instead of showing an old one as if it were current.
 */

export const HEALTH_KEY = ["admin", "health"] as const;
export const HEALTH_REFRESH_MS = 15_000;

const STATE: Record<HealthState, { word: string; tone: BadgeTone }> = {
  ok: { word: "OK", tone: "ok" },
  degraded: { word: "Degraded", tone: "accent" },
  down: { word: "Down", tone: "refused" },
};

export function HealthScreen() {
  const health = useQuery({
    queryKey: HEALTH_KEY,
    queryFn: ({ signal }) => getHealth(signal),
    refetchInterval: HEALTH_REFRESH_MS,
  });

  return (
    <PortalPage>
      <PageMasthead title="Health">
        <p>Whether the database, the chains’ services and the fee sponsor are in working order.</p>
        <PrivacyLabel kind="off-chain" />
      </PageMasthead>

      {health.isError ? (
        // A report that cannot be refreshed is not shown as current.
        <HealthError error={health.error} onRetry={() => void health.refetch()} />
      ) : health.data ? (
        <Report health={health.data} />
      ) : (
        <LoadingState label="Asking the platform for its health" className="panel" />
      )}
    </PortalPage>
  );
}

function HealthError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const explained = explainError(error);
  return (
    <ErrorState
      title="The platform did not report its health"
      message={`${explained.message} If the platform itself is down, nothing on this page can be read.`}
      requestId={explained.requestId}
      {...(explained.retry === "safe" ? { onRetry } : {})}
    />
  );
}

function Card({ title, badge, children }: { title: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <li className="panel grid content-start gap-3 p-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h3 className="type-title text-xl">{title}</h3>
        {badge}
      </div>
      {children}
    </li>
  );
}

/** One sentence for the whole report, so the answer is at the top of the page. */
export function summarise(dependencies: Health["dependencies"]): { ok: boolean; text: string } {
  const troubled = dependencies.filter((dependency) => dependency.state !== "ok");
  if (dependencies.length === 0) return { ok: false, text: "The platform reported on no dependency." };
  if (troubled.length === 0)
    return {
      ok: true,
      text:
        dependencies.length === 1
          ? "The one dependency is answering."
          : `All ${dependencies.length} dependencies are answering.`,
    };
  return {
    ok: false,
    text: `${troubled.length} of ${dependencies.length} need attention: ${troubled
      .map((dependency) => `${dependency.name} is ${STATE[dependency.state].word.toLowerCase()}`)
      .join(", ")}.`,
  };
}

function Report({ health }: { health: Health }) {
  const { dependencies, indexer, jobs, feeSponsor, lastConfirmedTransaction: last } = health;
  const summary = summarise(dependencies);
  const lag = indexer ? Math.max(0, indexer.tip - indexer.lastIndexedBlock) : undefined;
  const low = feeSponsor ? BigInt(feeSponsor.lovelace) < BigInt(feeSponsor.lowBelowLovelace) : false;

  return (
    <>
      <Notice tone={summary.ok ? "ok" : "refused"} role="status">
        <strong className="font-semibold">{summary.text}</strong> Checked at{" "}
        {formatDateTime(health.checkedAt)}.
      </Notice>

      <section aria-labelledby="dependencies-heading" className="grid gap-3">
        <h2 id="dependencies-heading" className="type-title text-2xl">
          Dependencies
        </h2>
        <ul className="grid gap-4 sm:grid-cols-2">
          {dependencies.map((dependency) => (
            <Card
              key={dependency.name}
              title={dependency.name}
              badge={<Badge tone={STATE[dependency.state].tone}>{STATE[dependency.state].word}</Badge>}
            >
              <p className="text-muted">{dependency.detail ?? "The platform gave no detail."}</p>
            </Card>
          ))}
        </ul>
      </section>

      <section aria-labelledby="work-heading" className="grid gap-3">
        <h2 id="work-heading" className="type-title text-2xl">
          Work and funds
        </h2>
        <ul className="grid gap-4 sm:grid-cols-2">
          <Card title="Indexer lag">
            {indexer && lag !== undefined ? (
              <>
                <p className="type-display text-4xl">
                  {lag} <span className="text-base text-muted">{lag === 1 ? "block" : "blocks"} behind</span>
                </p>
                <p className="text-sm text-muted">
                  Last indexed block <span className="type-figures text-ink">{indexer.lastIndexedBlock}</span>
                  , tip <span className="type-figures text-ink">{indexer.tip}</span>.
                </p>
              </>
            ) : (
              <p className="text-muted">Not reported.</p>
            )}
          </Card>

          <Card
            title="Open jobs"
            badge={jobs && jobs.failed > 0 ? <Badge tone="refused">{jobs.failed} failed</Badge> : undefined}
          >
            {jobs ? (
              <>
                <p className="type-display text-4xl">{jobs.open}</p>
                <p className="text-sm text-muted">
                  Transactions and checks the worker has yet to finish.
                  {jobs.failed === 0 ? " None has failed." : ""}
                </p>
              </>
            ) : (
              <p className="text-muted">Not reported.</p>
            )}
          </Card>

          <Card
            title="Fee sponsor"
            badge={
              feeSponsor ? (
                low ? (
                  <Badge tone="refused">Low balance</Badge>
                ) : (
                  <Badge tone="ok">Funded</Badge>
                )
              ) : undefined
            }
          >
            {feeSponsor ? (
              <>
                <p className="type-display text-4xl">{formatAda(feeSponsor.lovelace)}</p>
                {low ? (
                  <Notice tone="refused" role="alert">
                    Below the alert level of {formatAda(feeSponsor.lowBelowLovelace)}. The sponsor pays the
                    fee of every transaction but a purchase: fund it from the Preprod faucet before it runs
                    out.
                  </Notice>
                ) : (
                  <p className="text-sm text-muted">
                    Above the alert level of {formatAda(feeSponsor.lowBelowLovelace)}.
                  </p>
                )}
                <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <Hex>{feeSponsor.address}</Hex>
                  <CopyButton
                    value={feeSponsor.address}
                    label="Copy the fee sponsor’s address"
                    copied="Address copied"
                  />
                </p>
              </>
            ) : (
              <p className="text-muted">Not reported.</p>
            )}
          </Card>

          <Card title="Last confirmed transaction">
            {last ? (
              <>
                <p className="text-ink">
                  <span className="font-medium">{last.purpose.replaceAll("_", " ")}</span>, confirmed{" "}
                  {formatDateTime(last.confirmedAt)}
                </p>
                {last.txHash ? (
                  <p>
                    <ExplorerLink href={config.cardanoTxUrl(last.txHash)}>
                      See it on the explorer
                    </ExplorerLink>
                  </p>
                ) : null}
              </>
            ) : (
              <p className="text-muted">No transaction has been confirmed yet.</p>
            )}
          </Card>
        </ul>
      </section>
    </>
  );
}
