import { cn } from "@clearshade/ui";

/**
 * The ClearShade mark is a load line (Plimsoll mark): the ring and bar painted on a ship's side to
 * show how much it may safely carry. One clear limit, visible to everyone.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-ink", className)}>
      <svg aria-hidden viewBox="0 0 28 28" className="size-7 shrink-0" fill="none" strokeWidth="2.6">
        <circle cx="14" cy="14" r="8" stroke="currentColor" />
        <path d="M2.5 14h23" stroke="var(--color-leaf)" strokeLinecap="round" />
      </svg>
      <span className="text-[1.375rem] font-semibold tracking-[-0.03em]">ClearShade</span>
    </span>
  );
}
