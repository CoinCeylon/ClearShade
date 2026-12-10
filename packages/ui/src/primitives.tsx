import type { ComponentProps, ReactNode } from "react";

import { cn } from "./cn.js";

/* Controls that need no browser state. They render on the server and in the bank console alike. */

const buttonVariants = {
  primary: "bg-accent text-accent-ink shadow-card hover:opacity-85 active:opacity-95",
  secondary: "border border-ink/80 bg-surface text-ink hover:bg-wash",
  ghost: "text-muted hover:text-ink hover:bg-wash",
  danger: "border border-danger/70 bg-surface text-danger hover:bg-danger/8",
} as const;

const buttonSizes = {
  sm: "h-8 px-3.5 text-sm",
  md: "h-10 px-5 text-[0.9375rem]",
  lg: "h-12 px-7 text-base",
} as const;

const buttonBase =
  "inline-flex min-w-6 items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap " +
  "transition-[background-color,border-color,opacity,color] duration-150";

/** The look of a button, for a link that should read as one: `<Link className={buttonClass()}>`. */
export function buttonClass(
  variant: keyof typeof buttonVariants = "primary",
  size: keyof typeof buttonSizes = "md",
  className?: string,
): string {
  return cn(buttonBase, buttonVariants[variant], buttonSizes[size], className);
}

export type ButtonProps = ComponentProps<"button"> & {
  variant?: keyof typeof buttonVariants;
  size?: keyof typeof buttonSizes;
  /** Shows a busy state and blocks a second click while a request is in flight. */
  busy?: boolean;
};

export function Button({
  variant = "primary",
  size = "md",
  busy = false,
  className,
  disabled,
  children,
  type = "button",
  ...props
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled ?? busy}
      aria-busy={busy || undefined}
      className={buttonClass(variant, size, cn("disabled:cursor-not-allowed disabled:opacity-55", className))}
      {...props}
    >
      {busy ? <BusyDots /> : null}
      {children}
    </button>
  );
}

function BusyDots() {
  return (
    <span aria-hidden className="inline-flex gap-0.5">
      <span className="size-1 animate-pulse rounded-full bg-current" />
      <span className="size-1 animate-pulse rounded-full bg-current [animation-delay:150ms]" />
      <span className="size-1 animate-pulse rounded-full bg-current [animation-delay:300ms]" />
    </span>
  );
}

const fieldBase =
  "w-full rounded-control border border-line bg-surface px-3.5 text-ink placeholder:text-muted " +
  "transition-colors hover:border-muted/70 aria-invalid:border-danger disabled:cursor-not-allowed disabled:opacity-55";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(fieldBase, "h-11", className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(fieldBase, "min-h-24 py-2", className)} {...props} />;
}

/** A native select: it works with the keyboard and screen readers everywhere and needs no inline styles. */
export function Select({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <select className={cn(fieldBase, "h-11 appearance-auto pr-8", className)} {...props}>
      {children}
    </select>
  );
}

export function Checkbox({ className, ...props }: Omit<ComponentProps<"input">, "type">) {
  return (
    <input
      type="checkbox"
      className={cn("size-5 shrink-0 cursor-pointer rounded-sm accent-(--color-accent)", className)}
      {...props}
    />
  );
}

export function Label({ className, ...props }: ComponentProps<"label">) {
  return <label className={cn("block text-sm font-medium text-ink", className)} {...props} />;
}

/** One labelled field with its help or error text wired up for screen readers. */
export function Field({
  id,
  label,
  error,
  hint,
  children,
}: {
  id: string;
  label: string;
  error?: string | undefined;
  hint?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-sm text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-sm text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const badgeTones = {
  neutral: "border-line bg-wash text-muted",
  accent: "border-accent/25 bg-accent/6 text-accent",
  ok: "border-ok/30 bg-ok/8 text-ok",
  refused: "border-danger/30 bg-danger/8 text-danger",
  cardano: "border-cardano/25 bg-cardano/6 text-cardano",
  midnight: "border-midnight/25 bg-midnight/6 text-midnight",
  offchain: "border-offchain/25 bg-offchain/6 text-offchain",
} as const;

export type BadgeTone = keyof typeof badgeTones;

export function Badge({
  tone = "neutral",
  className,
  ...props
}: ComponentProps<"span"> & { tone?: BadgeTone }) {
  return (
    <span
      className={cn(
        "inline-flex h-6 items-center gap-1.5 rounded-full border px-2.5 text-[0.8125rem] font-medium",
        badgeTones[tone],
        className,
      )}
      {...props}
    />
  );
}

const noticeTones = {
  neutral: "border-line bg-wash text-ink",
  ok: "border-ok/35 bg-ok/8 text-ink",
  refused: "border-danger/35 bg-danger/8 text-ink",
} as const;

/**
 * A short message inside a form or a page section. Give it `role="alert"` when it reports an error
 * the user has just caused, so a screen reader announces it.
 */
export function Notice({
  tone = "neutral",
  className,
  ...props
}: ComponentProps<"div"> & { tone?: keyof typeof noticeTones }) {
  return (
    <div
      className={cn("rounded-control border px-3.5 py-2.5 text-[0.9375rem]", noticeTones[tone], className)}
      {...props}
    />
  );
}

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("panel p-6", className)} {...props} />;
}

export function CardTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={cn("type-title text-xl text-ink", className)} {...props} />;
}

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return <div aria-hidden className={cn("skeleton h-4", className)} {...props} />;
}

export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    // `relative`, so text for screen readers inside a cell stays inside the scrolling area and
    // cannot widen the page.
    <div className="panel relative overflow-x-auto">
      <table
        className={cn("type-figures w-full border-collapse text-left text-[0.9375rem]", className)}
        {...props}
      />
    </div>
  );
}

export function Th({ className, ...props }: ComponentProps<"th">) {
  return (
    <th
      scope="col"
      className={cn("border-b border-line bg-wash/60 px-4 py-3 text-sm font-medium text-muted", className)}
      {...props}
    />
  );
}

export function Td({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("border-b border-line/60 px-4 py-3 text-ink", className)} {...props} />;
}
