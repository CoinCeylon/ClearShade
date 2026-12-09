import { cn } from "@clearshade/ui";

/**
 * The ClearShade mark is a load line (Plimsoll mark): the ring and bar painted on a hull to show
 * how much the ship may safely carry. One clear limit, visible to everyone.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2.5 text-foam", className)}>
      <svg aria-hidden viewBox="0 0 28 28" className="size-7 shrink-0" fill="none" strokeWidth="2">
        <circle cx="14" cy="14" r="8" stroke="currentColor" />
        <path d="M2 14h24" stroke="var(--color-accent)" strokeLinecap="round" />
      </svg>
      <span className="type-hull text-[1.625rem] tracking-[0.01em]">ClearShade</span>
    </span>
  );
}
