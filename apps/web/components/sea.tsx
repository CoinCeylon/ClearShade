"use client";

import { cn, LoadingState } from "@clearshade/ui";
import type { PhotoFraming, PhotoScene } from "@clearshade/ui/scene";
import dynamic from "next/dynamic";
import { useSyncExternalStore } from "react";

/*
 * The sea behind the pages: a photograph, drawn at once as a plain picture, with a moving layer
 * that fades in over it (depth, a ship that heaves, drifting water, stars, lamps).
 *
 * The moving layer is fetched on its own after the page is usable and is never rendered on the
 * server: there is no WebGL there. Without it (reduced motion, no WebGL 2) the picture is the scene.
 *
 * The photographs in public/scene were generated with Magnific (docs/DESIGN.md §15.1 says how).
 * Positions are fractions of the photograph: x from the left, y from the top.
 */
const LivingPhoto = dynamic(() => import("@clearshade/ui/scene").then((module) => module.LivingPhoto), {
  ssr: false,
});

const LAMP = [0.15, 0.085, 0.03] as const;

/** The ship close by, coming towards the viewer. */
const APPROACH: PhotoScene = {
  photo: "/scene/ship-close.v1.webp",
  size: [1920, 1080],
  horizon: 0.4694,
  ship: {
    mask: "/scene/ship-close-mask.v1.png",
    pivot: [0.8, 0.7],
    // The bow is far nearer than the stern, which runs out of the picture on the right.
    nearness: [0.065, 0.72],
    heave: 0.0016,
    roll: 0.0022,
  },
  flow: [0.22, 0.06],
  lamps: [
    { at: [0.45, 0.572], radius: 0.022, color: LAMP },
    { at: [0.539, 0.557], radius: 0.016, color: LAMP },
    { at: [0.98, 0.642], radius: 0.03, color: LAMP },
    { at: [0.971, 0.461], radius: 0.028, color: [0.11, 0.1, 0.08] },
  ],
};

/** The whole ship, side-on, further off. */
const PASSAGE: PhotoScene = {
  photo: "/scene/ship-whole.v1.webp",
  size: [1920, 1080],
  horizon: 0.5653,
  ship: {
    mask: "/scene/ship-whole-mask.v1.png",
    pivot: [0.64, 0.6],
    nearness: [0.2, 0.2],
    heave: 0.0022,
    roll: 0.0035,
  },
  flow: [0.16, 0.04],
  lamps: [
    { at: [0.735, 0.481], radius: 0.034, color: LAMP },
    { at: [0.46, 0.525], radius: 0.02, color: LAMP },
    { at: [0.766, 0.568], radius: 0.02, color: LAMP },
    // The bridge lights, reflected on the water.
    { at: [0.766, 0.676], radius: 0.03, color: [0.08, 0.05, 0.02] },
  ],
};

/** No ship in sight. */
const OPEN_SEA: PhotoScene = {
  photo: "/scene/open-sea.v1.webp",
  size: [1920, 1080],
  horizon: 0.4347,
  flow: [0.06, 0.05],
  // The halo of the moon.
  lamps: [{ at: [0.667, 0.092], radius: 0.07, color: [0.045, 0.055, 0.075] }],
};

type Shot = { framing: PhotoFraming; frame: string };
type View = {
  scene: PhotoScene;
  /** The crop on screens from 64rem wide (Tailwind `lg`), or on every screen when `narrow` is absent. */
  wide: Shot;
  /** A different crop below 64rem. */
  narrow?: Shot;
};

/*
 * Where each photograph is cropped. `frame` gives the plain picture the same crop as `framing`
 * gives the moving layer, so one fades into the other without a jump: keep the two in step
 * (test/sea.test.ts checks it). The classes are written out in full for Tailwind to find.
 */
export const VIEWS = {
  /** Behind a whole page. Wide: the bow clear of the text on the left. Narrow: the ship up the middle. */
  hero: {
    scene: APPROACH,
    wide: {
      framing: { focus: [0.1, 0.6], zoom: 1.04 },
      frame: "lg:object-[10%_60%] lg:origin-[10%_60%] lg:scale-[1.04]",
    },
    narrow: {
      framing: { focus: [0.72, 0.6], zoom: 1.04 },
      frame: "max-lg:object-[72%_60%] max-lg:origin-[72%_60%] max-lg:scale-[1.04]",
    },
  },
  /** A wide strip behind the top of a portal page. */
  band: {
    scene: PASSAGE,
    wide: {
      framing: { focus: [0.75, 0.8], zoom: 1.04 },
      frame: "object-[75%_80%] origin-[75%_80%] scale-[1.04]",
    },
  },
  /** A round window on the ship, swaying as if seen from another vessel. */
  porthole: {
    scene: PASSAGE,
    wide: {
      framing: { focus: [0.78, 0.83], zoom: 1.12, sway: 1 },
      frame: "object-[78%_83%] origin-[78%_83%] scale-[1.12]",
    },
  },
  /** Behind a whole page, with nothing on the water. */
  "open-sea": {
    scene: OPEN_SEA,
    wide: {
      framing: { focus: [0.62, 0.45], zoom: 1.04 },
      frame: "object-[62%_45%] origin-[62%_45%] scale-[1.04]",
    },
  },
} satisfies Record<string, View>;

export type SeaView = keyof typeof VIEWS;

const WIDE_SCREEN = "(min-width: 64rem)";

function watchWidth(onChange: () => void) {
  const query = window.matchMedia(WIDE_SCREEN);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

/** Whether the screen is at least 64rem wide. Assumed so on the server, where nothing depends on it. */
function useWideScreen() {
  return useSyncExternalStore(
    watchWidth,
    () => window.matchMedia(WIDE_SCREEN).matches,
    () => true,
  );
}

export function Sea({
  view,
  eager = false,
  className,
}: {
  view: SeaView;
  /** True for the picture a page opens on: it is then fetched ahead of everything else. */
  eager?: boolean;
  className?: string;
}) {
  const { scene, wide, narrow }: View = VIEWS[view];
  const wideScreen = useWideScreen();
  const framing = narrow && !wideScreen ? narrow.framing : wide.framing;
  return (
    <div aria-hidden className={cn("sea-still pointer-events-none overflow-hidden", className)}>
      <div className="relative size-full overflow-hidden">
        {/* A plain <img>, not next/image: its crop is set by CSS to match the canvas exactly. */}
        <img
          src={scene.photo}
          alt=""
          decoding="async"
          fetchPriority={eager ? "high" : "auto"}
          className={cn("absolute inset-0 size-full object-cover", wide.frame, narrow?.frame)}
        />
        <LivingPhoto scene={scene} framing={framing} />
      </div>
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
          <Sea view="porthole" className="porthole size-56" />
        </div>
      }
    />
  );
}
