"use client";

import { Button, cn, ErrorState } from "@clearshade/ui";
import type { ReactNode } from "react";

import { ChainError } from "@/lib/chain/koios";
import type { ChainSource } from "@/lib/chain/read";

/* Small pieces shared by the title view and the registry panel. */

const clock = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});

/** Where the facts on the card came from, and as of when. */
export function ChainSourceNote({ source, className }: { source: ChainSource; className?: string }) {
  return (
    <p className={cn("text-sm text-muted", className)}>
      Read from Cardano Preprod through Koios at{" "}
      <time dateTime={new Date(source.readAt).toISOString()} className="type-figures">
        {clock.format(source.readAt)}
      </time>
      , block <span className="type-figures">{source.blockHeight}</span>. Chain data relayed by
      ClearShade&rsquo;s read-only proxy.
    </p>
  );
}

/** A key hash, policy ID or other long hexadecimal value: wraps anywhere, selected whole on click. */
export function Hex({ children, className }: { children: string; className?: string }) {
  return (
    <code className={cn("type-figures text-[0.875rem] break-all text-ink select-all", className)}>
      {children}
    </code>
  );
}

/** One fact on a card: what it is on the left, the value and any note on the right. */
export function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5 border-t border-line/70 py-4 sm:grid-cols-[11rem_minmax(0,1fr)] sm:gap-6">
      <dt className="text-sm font-medium text-muted">{term}</dt>
      <dd className="grid min-w-0 justify-items-start gap-1.5">{children}</dd>
    </div>
  );
}

export function Note({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted">{children}</p>;
}

/** Everything that was decoded, for anyone who wants to check the summary against the datum. */
export function RawDatumDetails({ datum, output }: { datum: unknown; output: string }) {
  return (
    <details className="group border-t border-line/70 pt-4">
      <summary className="cursor-pointer rounded-sm text-sm font-medium text-ink">Raw datum</summary>
      <p className="mt-3 text-sm text-muted">
        Every field of the inline datum, as stored on Cardano in output <Hex>{output}</Hex>. Amounts are in
        the token&rsquo;s smallest unit and times are in milliseconds since 1970.
      </p>
      <pre
        tabIndex={0}
        className="type-figures mt-3 max-h-96 overflow-auto rounded-control bg-wash p-4 text-[0.8125rem] text-ink"
      >
        {JSON.stringify(datum, null, 2)}
      </pre>
    </details>
  );
}

export function RefreshButton({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  return (
    <Button variant="secondary" size="sm" busy={busy} onClick={onRefresh}>
      Refresh
    </Button>
  );
}

/** Why a chain read failed, in words. */
export function chainFailureMessage(error: unknown): string {
  const reason = error instanceof ChainError ? error.reason : "unreachable";
  return reason === "rate-limited"
    ? "Too many chain requests just now. Wait a minute, then try again."
    : reason === "bad-response"
      ? "Cardano answered, but the answer could not be read. Try again in a moment."
      : "Could not reach Cardano. Try again in a moment.";
}

/** A chain read that failed. Nothing is shown from the platform instead: there is no fallback. */
export function ChainReadFailed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <ErrorState title="The chain could not be read" message={chainFailureMessage(error)} onRetry={onRetry} />
  );
}

/** A date and time as the chain records it, in UTC so every reader sees the same words. */
const dateTime = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
export const when = (milliseconds: number) => `${dateTime.format(milliseconds)} UTC`;

/** A link to one transaction on the block explorer. The explorer is told nothing about this page. */
export function ExplorerLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="rounded-sm font-medium text-ink underline underline-offset-4"
    >
      {children}
    </a>
  );
}

/** Retry once, and only when the chain was unreachable: a limit or a bad answer will not improve. */
export function retryChainRead(failureCount: number, error: unknown): boolean {
  return failureCount < 1 && error instanceof ChainError && error.reason === "unreachable";
}
