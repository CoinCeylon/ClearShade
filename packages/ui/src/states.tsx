import type { ReactNode } from "react";

import { cn } from "./cn.js";
import { Button } from "./primitives.js";

/* Every list and page shows one of these while it has nothing else to show. */

/**
 * A loading state. By default it draws a small ship riding a swell in CSS. An app that has the 3D
 * scene loaded can pass it as `visual` (see `@clearshade/ui/scene`).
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
      {visual ?? <ShipOnSwell />}
      <p className="text-mist">{label}</p>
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
      {children ? <div className="max-w-[60ch] text-mist">{children}</div> : null}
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
    <div role="alert" className={cn("panel grid justify-items-start gap-3 border-port/50 p-8", className)}>
      <h2 className="type-title text-2xl text-port">{title}</h2>
      <p className="max-w-[60ch] text-foam">{message}</p>
      {requestId ? (
        <p className="type-figures text-sm text-mist">
          Request ID: <span className="select-all text-foam">{requestId}</span>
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

/** A container ship in profile, rocking on two layers of swell. Decorative. */
export function ShipOnSwell({ className }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 160 96" className={cn("h-24 w-40 overflow-hidden", className)}>
      <g className="ship-rock">
        <g fill="var(--color-swell)">
          <rect x="58" y="34" width="13" height="8" />
          <rect x="72" y="34" width="13" height="8" fill="var(--color-accent)" />
          <rect x="86" y="34" width="13" height="8" />
          <rect x="51" y="43" width="13" height="8" fill="var(--color-cardano)" />
          <rect x="65" y="43" width="13" height="8" />
          <rect x="79" y="43" width="13" height="8" fill="var(--color-midnight)" />
          <rect x="93" y="43" width="13" height="8" />
        </g>
        <path d="M30 40h12v-9h7v21H30Z" fill="var(--color-foam)" />
        <path d="M22 52h112l-12 16H34Z" fill="var(--color-mist)" />
        <circle cx="36" cy="28" r="1.8" fill="var(--color-foam)" />
        <circle cx="130" cy="50" r="1.8" fill="var(--color-starboard)" />
      </g>
      <g fill="none" strokeWidth="2" strokeLinecap="round">
        <path
          className="wave-drift"
          stroke="var(--color-swell)"
          d="M-48 70q12-6 24 0t24 0 24 0 24 0 24 0 24 0 24 0 24 0 24 0 24 0"
        />
        <path
          className="wave-drift [animation-duration:4.2s]"
          stroke="var(--color-mist)"
          opacity="0.5"
          d="M-48 80q12-5 24 0t24 0 24 0 24 0 24 0 24 0 24 0 24 0 24 0 24 0"
        />
      </g>
    </svg>
  );
}
