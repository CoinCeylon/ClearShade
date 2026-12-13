import { cn, LoadingState } from "@clearshade/ui";

/*
 * ClearShade's pictures: a container ship, and the one container whose story the product tells.
 * They are modelled and rendered in Blender by scene-src/build_cargo.py; the files in public/art
 * are that script's output. The version in each file name changes when the picture does, so the
 * files can be cached for good.
 */
export const SHIP_HERO = { src: "/art/ship-hero.v1.webp", width: 2000, height: 1160 } as const;

const CARGO = {
  /** Three containers on a quay. */
  stack: { src: "/art/cargo-stack.v1.webp", width: 900, height: 900 },
  /** A container with its bill of lading: a title is issued. */
  issue: { src: "/art/cargo-issue.v1.webp", width: 900, height: 900 },
  /** The container under a padlock: the title is pledged. */
  lock: { src: "/art/cargo-lock.v1.webp", width: 900, height: 900 },
  /** The container leaving the quay on a crane: the cargo is delivered. */
  lift: { src: "/art/cargo-lift.v1.webp", width: 900, height: 900 },
  /** The hanging container alone, its cables running straight up out of the picture. */
  hook: { src: "/art/cargo-hook.v1.webp", width: 720, height: 900 },
} as const;

export type CargoKind = keyof typeof CARGO;

/** One of the cargo pictures. Decorative: what it shows is always said in words beside it. */
export function CargoArt({ kind, className }: { kind: CargoKind; className?: string }) {
  const picture = CARGO[kind];
  return (
    <img
      alt=""
      src={picture.src}
      width={picture.width}
      height={picture.height}
      decoding="async"
      loading="lazy"
      draggable={false}
      className={cn("pointer-events-none max-w-none select-none", className)}
    />
  );
}

/**
 * Sea lanes round the ship: thin rings that share a centre with the disc of water it floats on.
 * Decorative.
 */
export function SeaLanes({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden
      viewBox="0 0 1440 560"
      preserveAspectRatio="xMidYMid slice"
      fill="none"
      className={cn("absolute inset-0 size-full", className)}
    >
      <ellipse cx="712" cy="318" rx="545" ry="236" stroke="var(--color-ink)" strokeOpacity="0.45" />
      <ellipse
        cx="712"
        cy="318"
        rx="716"
        ry="310"
        stroke="var(--color-ink)"
        strokeOpacity="0.4"
        strokeWidth="2"
        strokeLinecap="round"
        strokeDasharray="0.1 11"
      />
    </svg>
  );
}

/**
 * The issued, pledged and delivered container, turning together. The pictures are the Blender
 * renders. Decorative: the words beside the ship say what they are.
 */
export function CargoOrbit({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("cargo-orbit max-md:hidden", className)}>
      <div className="cargo-orbit-spin">
        {(["issue", "lock", "lift"] as const).map((kind) => (
          <div key={kind} className="cargo-orbit-face">
            <CargoArt kind={kind} className="h-auto w-full" />
          </div>
        ))}
      </div>
    </div>
  );
}

/** A whole-page wait: a container swinging gently on its cables, with what is being waited for said in words. */
export function CargoLoading({ label }: { label: string }) {
  return (
    <LoadingState
      label={label}
      visual={<CargoArt kind="hook" className="cargo-sway -mt-10 h-44 w-auto mask-t-from-55%" />}
      className="text-[1.0625rem]"
    />
  );
}
