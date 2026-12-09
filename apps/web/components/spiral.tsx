import { cn, LoadingState } from "@clearshade/ui";

/*
 * The ClearShade form: a spiral of leaves, each turned by the golden angle from the one before.
 * It is modelled and rendered in Blender by scene-src/build_spiral.py; the pictures in public/art
 * are that script's output. The version in each file name changes when the picture does, so the
 * files can be cached for good.
 */
export const SPIRAL_HERO = { src: "/art/spiral-hero.v1.webp", width: 2000, height: 1160 } as const;
export const SPIRAL_TOP = { src: "/art/spiral-top.v1.webp", width: 900, height: 900 } as const;

/** Thin rings round the form, like the paths of things in orbit. Decorative. */
export function OrbitRings({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 1440 560"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
      className={cn("absolute inset-0 size-full", className)}
    >
      <ellipse cx="720" cy="352" rx="330" ry="92" stroke="var(--color-indigo)" strokeOpacity="0.28" />
      <ellipse cx="720" cy="340" rx="520" ry="150" stroke="var(--color-ink)" strokeOpacity="0.5" />
      <ellipse
        cx="720"
        cy="330"
        rx="700"
        ry="214"
        stroke="var(--color-ink)"
        strokeOpacity="0.4"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray="0.1 11"
      />
    </svg>
  );
}

/** The form seen from above, for a tile or a corner of a page. Decorative. */
export function SpiralTop({ className }: { className?: string }) {
  return (
    <img
      alt=""
      src={SPIRAL_TOP.src}
      width={SPIRAL_TOP.width}
      height={SPIRAL_TOP.height}
      decoding="async"
      draggable={false}
      className={cn("pointer-events-none max-w-none select-none", className)}
    />
  );
}

/** A whole-page wait: the form turning slowly, with what is being waited for said in words. */
export function SpiralLoading({ label }: { label: string }) {
  return (
    <LoadingState
      label={label}
      visual={<SpiralTop className="spiral-turn size-36" />}
      className="text-[1.0625rem]"
    />
  );
}
