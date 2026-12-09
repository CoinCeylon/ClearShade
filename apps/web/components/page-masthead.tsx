import type { ReactNode } from "react";

/**
 * The top of a portal page: its title, set over the strip of live sea that the portal shell keeps
 * running behind the top of every page. Start every portal page with one.
 *
 * `children` sits under the title: a sentence about the page, privacy labels, or its main action.
 */
export function PageMasthead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="grid min-h-(--masthead-height) content-end gap-3 px-6 pb-2 sm:px-8">
      <h1 className="type-hull text-[clamp(2.25rem,5vw,3.5rem)]">{title}</h1>
      {children ? (
        <div className="grid max-w-[60ch] justify-items-start gap-3 text-mist">{children}</div>
      ) : null}
    </div>
  );
}
