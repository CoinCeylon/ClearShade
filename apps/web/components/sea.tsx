"use client";

import { cn, LoadingState } from "@clearshade/ui";
import dynamic from "next/dynamic";

/*
 * The 3D sea, loaded on its own after the page is usable. three.js is large, so it is fetched only
 * by pages that draw the sea and never delays the form or the menu. It is never rendered on the
 * server: there is no WebGL there.
 */
const SeaScene = dynamic(() => import("@clearshade/ui/scene").then((module) => module.SeaScene), {
  ssr: false,
  loading: () => <div aria-hidden className="sea-still size-full" />,
});

export function Sea({
  mode,
  focusX,
  className,
}: {
  mode: "passage" | "porthole" | "open-sea";
  focusX?: number;
  className?: string;
}) {
  return (
    <div aria-hidden className={cn("pointer-events-none overflow-hidden", className)}>
      <SeaScene mode={mode} {...(focusX === undefined ? {} : { focusX })} className="size-full" />
    </div>
  );
}

/** The loading state for whole pages: the ship seen through a porthole. */
export function PortholeLoading({ label, className }: { label: string; className?: string }) {
  return (
    <LoadingState
      label={label}
      className={className}
      visual={
        <div className="porthole-frame">
          <Sea mode="porthole" className="porthole size-56" />
        </div>
      }
    />
  );
}
