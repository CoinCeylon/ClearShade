import type { ReactNode } from "react";

import { SpiralTop } from "@/components/spiral";

/**
 * The top of a portal page: its title in a light tile, with the ClearShade form at its far edge.
 * Start every portal page with one.
 *
 * `children` sits under the title: a sentence about the page, privacy labels, or its main action.
 */
export function PageMasthead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="tile relative overflow-hidden px-6 py-9 sm:px-9 sm:py-11">
      <SpiralTop className="absolute top-1/2 -right-24 w-[26rem] -translate-y-1/2 max-lg:hidden" />
      <div className="relative grid gap-3 lg:max-w-[calc(100%-17rem)]">
        <h1 className="type-display text-[clamp(2rem,4.2vw,3rem)]">{title}</h1>
        {children ? (
          <div className="grid max-w-[60ch] justify-items-start gap-3 text-muted">{children}</div>
        ) : null}
      </div>
    </div>
  );
}
