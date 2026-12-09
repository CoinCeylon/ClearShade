import type { ReactNode } from "react";

import { Sea } from "./sea";

/**
 * A full page set on the sea: sign-in, verify and not-found.
 *
 * On a wide screen the sea fills the window and the content runs down the left, clear of the ship.
 * On a narrow one the sea is a band across the top and the content starts under the ship.
 */
export function SeaPage({
  ship = true,
  header,
  footer,
  children,
}: {
  /** False for the not-found page: the same sea with no ship in sight. */
  ship?: boolean;
  header: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="relative isolate min-h-dvh">
      <Sea mode={ship ? "passage" : "open-sea"} focusX={0.24} className="sea-hero" />
      <div aria-hidden className="scrim-left fixed inset-0 -z-10 max-lg:hidden" />

      <div className="mx-auto flex min-h-dvh w-full max-w-[90rem] flex-col px-5 py-6 sm:px-10 sm:py-8">
        <header className="flex items-center justify-between gap-4">{header}</header>
        <main className="grid flex-1 content-center gap-6 py-6 max-lg:content-start max-lg:pt-44 lg:max-w-[31rem]">
          {children}
        </main>
        {footer ? <footer className="grid gap-3 text-sm text-mist">{footer}</footer> : null}
      </div>
    </div>
  );
}

/** The link in the top corner of a sea page. */
export const cornerLink =
  "inline-flex min-h-9 items-center rounded-control px-2 text-foam underline decoration-mist/60 underline-offset-4 hover:decoration-foam";
