import type { ComponentProps, ReactNode } from "react";

import { cn } from "./cn.js";

/* Controls that need no browser state. They render on the server and in the bank console alike. */

const buttonVariants = {
  primary: "bg-accent text-accent-ink hover:brightness-110 active:brightness-95 font-semibold",
  secondary: "border border-swell bg-deck/60 text-foam hover:bg-deck hover:border-mist/60",
  ghost: "text-mist hover:text-foam hover:bg-deck/70",
  danger: "border border-port/70 text-port hover:bg-port/10",
} as const;

const buttonSizes = {
  sm: "h-8 px-3 text-sm",
  md: "h-10 px-4 text-[0.9375rem]",
  lg: "h-12 px-6 text-base",
} as const;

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
      className={cn(
        "inline-flex min-w-6 items-center justify-center gap-2 rounded-control whitespace-nowrap",
        "transition-[background-color,border-color,filter,color] duration-150",
        "disabled:cursor-not-allowed disabled:opacity-55",
        buttonVariants[variant],
        buttonSizes[size],
        className,
      )}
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
  "w-full rounded-control border border-swell bg-abyss/70 px-3 text-foam placeholder:text-mist/70 " +
  "transition-colors hover:border-mist/60 aria-invalid:border-port disabled:cursor-not-allowed disabled:opacity-55";

export function Input({ className, ...props }: ComponentProps<"input">) {
  return <input className={cn(fieldBase, "h-10", className)} {...props} />;
}

export function Textarea({ className, ...props }: ComponentProps<"textarea">) {
  return <textarea className={cn(fieldBase, "min-h-24 py-2", className)} {...props} />;
}

/** A native select: it works with the keyboard and screen readers everywhere and needs no inline styles. */
export function Select({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <select className={cn(fieldBase, "h-10 appearance-auto pr-8", className)} {...props}>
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
  return <label className={cn("block text-sm font-medium text-mist", className)} {...props} />;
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
        <p id={`${id}-error`} className="text-sm text-port">
          {error}
        </p>
      ) : hint ? (
        <p id={`${id}-hint`} className="text-sm text-mist">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

const badgeTones = {
  neutral: "border-swell text-mist",
  accent: "border-accent/60 text-accent",
  ok: "border-starboard/60 text-starboard",
  refused: "border-port/60 text-port",
  cardano: "border-cardano/60 text-cardano",
  midnight: "border-midnight/60 text-midnight",
  offchain: "border-offchain/50 text-offchain",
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
        "inline-flex h-6 items-center gap-1.5 rounded-full border bg-abyss/50 px-2.5 text-[0.8125rem] font-medium",
        badgeTones[tone],
        className,
      )}
      {...props}
    />
  );
}

const noticeTones = {
  neutral: "border-swell/70 text-foam",
  ok: "border-starboard/60 text-foam",
  refused: "border-port/60 text-foam",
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
      className={cn(
        "rounded-control border bg-abyss/60 px-3.5 py-2.5 text-[0.9375rem]",
        noticeTones[tone],
        className,
      )}
      {...props}
    />
  );
}

export function Card({ className, ...props }: ComponentProps<"section">) {
  return <section className={cn("panel p-5", className)} {...props} />;
}

export function CardTitle({ className, ...props }: ComponentProps<"h2">) {
  return <h2 className={cn("type-title text-xl text-foam", className)} {...props} />;
}

export function Skeleton({ className, ...props }: ComponentProps<"div">) {
  return <div aria-hidden className={cn("skeleton h-4", className)} {...props} />;
}

export function Table({ className, ...props }: ComponentProps<"table">) {
  return (
    <div className="panel overflow-x-auto">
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
      className={cn("border-b border-swell/60 px-4 py-3 text-sm font-medium text-mist", className)}
      {...props}
    />
  );
}

export function Td({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("border-b border-swell/25 px-4 py-3 text-foam", className)} {...props} />;
}
