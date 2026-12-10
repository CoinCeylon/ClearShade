import { cn } from "@clearshade/ui";
import type { ReactNode } from "react";

/* Small pieces for a card of facts: used by the verify page and the portals' title pages. */

/** A key hash, title ID or other long hexadecimal value: wraps anywhere, selected whole on click. */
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
