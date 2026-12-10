import type { ReactNode } from "react";

import { CargoArt } from "@/components/cargo";

/**
 * The top of a portal page: its title in a light tile, with a stack of containers at its far edge.
 * Start every portal page with one.
 *
 * `children` sits under the title: a sentence about the page, privacy labels, or its main action.
 */
export function PageMasthead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="tile relative overflow-hidden px-6 py-9 sm:px-9 sm:py-11">
      <CargoArt
        kind="stack"
        className="absolute top-1/2 right-4 w-[15rem] -translate-y-[46%] max-lg:hidden"
      />
      <div className="relative grid gap-3 lg:max-w-[calc(100%-17rem)]">
        <h1 className="type-display text-[clamp(2rem,4.2vw,3rem)]">{title}</h1>
        {children ? (
          <div className="grid max-w-[60ch] justify-items-start gap-3 text-muted">{children}</div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The column a portal page lays its sections in. The single column may shrink below its content's
 * natural width, so a wide table scrolls inside its own panel and never widens the page.
 */
export function PortalPage({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-6">{children}</div>;
}
