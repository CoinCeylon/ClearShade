import type { ReactNode } from "react";

import { cn } from "./cn.js";
import { Button } from "./primitives.js";

/* Every list and page shows one of these while it has nothing else to show. */

/**
 * A loading state. By default it draws a turning ring. An app with its own loading mark can pass
 * it as `visual`.
 */
export function LoadingState({
  label,
  visual,
  className,
}: {
  /** What is loading, in the user's words: "Loading your titles". */
  label: string;
  visual?: ReactNode;
  className?: string;
}) {
  return (
    <div role="status" className={cn("grid place-items-center gap-4 py-12 text-center", className)}>
      {visual ?? <span aria-hidden className="spinner" />}
      <p className="text-muted">{label}</p>
    </div>
  );
}

export function EmptyState({
  title,
  children,
  action,
  className,
}: {
  title: string;
  /** One or two sentences that say what will appear here and how to make it appear. */
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("panel grid justify-items-start gap-3 p-8", className)}>
      <h2 className="type-title text-2xl">{title}</h2>
      {children ? <div className="max-w-[60ch] text-muted">{children}</div> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function ErrorState({
  title,
  message,
  requestId,
  onRetry,
  className,
}: {
  title: string;
  /** What went wrong and what to do next. Never a stack trace. */
  message: string;
  /** Shown so the user can quote it to support. */
  requestId?: string | undefined;
  /** Pass only when repeating the action is safe. */
  onRetry?: (() => void) | undefined;
  className?: string;
}) {
  return (
    <div role="alert" className={cn("panel grid justify-items-start gap-3 border-danger/40 p-8", className)}>
      <h2 className="type-title text-2xl text-danger">{title}</h2>
      <p className="max-w-[60ch] text-ink">{message}</p>
      {requestId ? (
        <p className="type-figures text-sm text-muted">
          Request ID: <span className="select-all text-ink">{requestId}</span>
        </p>
      ) : null}
      {onRetry ? (
        <Button variant="secondary" onClick={onRetry} className="mt-2">
          Try again
        </Button>
      ) : null}
    </div>
  );
}
