import type { ReactNode } from "react";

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
