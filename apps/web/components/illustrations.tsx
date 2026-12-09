import { cn } from "@clearshade/ui";
import type { ReactNode } from "react";

/*
 * Small pictures of the product for the public pages: cards that float round the 3D form and sit
 * inside the feature tiles. They are drawings, not live data, so every one is hidden from screen
 * readers, and the footer says the figures are examples.
 */

function Tag({ tone, children }: { tone: "ok" | "danger" | "indigo"; children: ReactNode }) {
  const tones = {
    ok: "bg-ok/10 text-ok",
    danger: "bg-coral/12 text-danger",
    indigo: "bg-indigo/10 text-indigo",
  } as const;
  return (
    <span className={cn("rounded-md px-1.5 py-0.5 text-[0.625rem] font-semibold", tones[tone])}>
      {children}
    </span>
  );
}

function TitleRow({ id, note, tag, tone }: { id: string; note: string; tag: string; tone: "ok" | "danger" }) {
  return (
    <div className="flex items-center justify-between gap-6 px-3.5 py-2.5">
      <div>
        <p className="type-figures text-[0.9375rem] leading-tight font-semibold">{id}</p>
        <p className="text-[0.6875rem] text-muted">{note}</p>
      </div>
      <Tag tone={tone}>{tag}</Tag>
    </div>
  );
}

/** Two titles and what a bank would be told about each. */
export function TitlesCard({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card divide-y divide-line/70", className)}>
      <TitleRow id="BL-2026-0412" note="Bill of lading" tag="Free to pledge" tone="ok" />
      <TitleRow id="BL-2026-0398" note="Bill of lading" tag="Pledged" tone="danger" />
    </div>
  );
}

/** The one number the product exists to keep at one. */
export function PledgeCard({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card w-36 px-3.5 py-3", className)}>
      <p className="text-xs font-medium">Lenders per cargo</p>
      <div className="mt-1.5 h-1 rounded-full bg-line">
        <div className="h-1 w-1/3 rounded-full bg-indigo" />
      </div>
      <p className="mt-1.5 flex items-center gap-2">
        <span className="type-display text-[1.75rem]">1</span>
        <Tag tone="ok">never 2</Tag>
      </p>
    </div>
  );
}

const STAGES = [
  { label: "Issued", height: "h-20", solid: true },
  { label: "Checked", height: "h-14", solid: false },
  { label: "Financed", height: "h-10", solid: false },
  { label: "Settled", height: "h-7", solid: false },
] as const;

/** The life of a title as four bars. */
export function StagesCard({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card px-3 pt-3 pb-2.5", className)}>
      <div className="flex items-end gap-1.5">
        {STAGES.map((stage, index) => (
          <div key={stage.label} className="grid justify-items-center gap-1">
            <div
              className={cn(
                "grid w-11 content-start justify-items-start rounded-md px-1.5 pt-1 text-[0.5625rem] font-semibold",
                stage.height,
                stage.solid ? "bg-indigo text-white" : "bg-indigo/10 text-ink",
              )}
            >
              {index + 1}
            </div>
            <span className="text-[0.5625rem] text-muted">{stage.label}</span>
          </div>
        ))}
      </div>
      <span className="absolute top-3 right-3 rounded-md bg-indigo px-1.5 py-0.5 text-[0.5625rem] font-semibold whitespace-nowrap text-white">
        Life of a title
      </span>
    </div>
  );
}

/** A settled sale. */
export function SettlementCard({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card px-4 py-3", className)}>
      <p className="text-xs font-medium">Paid on delivery</p>
      <p className="type-figures type-display mt-0.5 text-[1.375rem] text-indigo">
        <span className="mr-1 text-[0.8125rem]">tUSD-D</span>24,500
      </p>
      <p className="text-[0.625rem] text-muted">One Cardano transaction</p>
    </div>
  );
}

/** A round-cornered square with a tick: done. */
export function TickTile({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card grid size-14 place-items-center", className)}>
      <span className="grid size-8 place-items-center rounded-lg bg-coral text-white">
        <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.2">
          <path d="m3.5 8.5 3 3 6-7" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </span>
    </div>
  );
}

/** A small rising line. */
export function TrendCard({ className }: { className?: string }) {
  return (
    <div aria-hidden className={cn("float-card px-3 py-2", className)}>
      <svg viewBox="0 0 72 34" className="h-9 w-[4.5rem]" fill="none">
        <path
          d="M2 30c8 0 9-12 17-12s8 8 15 6 8-18 17-18 9 6 19-2"
          stroke="var(--color-brand)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="34" cy="24" r="2.2" fill="var(--color-surface)" stroke="var(--color-brand)" />
      </svg>
    </div>
  );
}

/** One small labelled dot, as in a chart legend. */
export function LegendChip({
  tone,
  children,
  className,
}: {
  tone: "ok" | "coral" | "indigo";
  children: ReactNode;
  className?: string;
}) {
  const dots = { ok: "bg-leaf", coral: "bg-coral", indigo: "bg-indigo" } as const;
  return (
    <div
      aria-hidden
      className={cn("float-card flex items-center gap-2 px-3 py-1.5 text-[0.8125rem] font-medium", className)}
    >
      <span className={cn("size-2.5 rounded-full", dots[tone])} />
      {children}
    </div>
  );
}

/* The three pictures inside the feature tiles. */

export function TitleArt() {
  return (
    <div aria-hidden className="relative h-full">
      <div className="panel absolute top-[30%] left-[10%] h-32 w-[88%] -rotate-12 rounded-2xl opacity-70" />
      <div className="panel absolute top-[14%] left-[20%] w-[95%] -rotate-12 rounded-2xl px-5 py-4 shadow-float">
        <div className="flex items-baseline justify-between gap-4">
          <p className="font-medium">Title</p>
          <p className="type-figures text-[0.9375rem] font-semibold">
            BL-2026-0412 <span className="font-normal text-muted">/ 1 of 1</span>
          </p>
        </div>
        <div className="mt-3 h-9 rounded-lg bg-linear-to-r from-lime to-brand">
          <span className="ml-auto grid h-full w-16 place-items-center rounded-lg bg-brand text-xs font-semibold text-white">
            Held
          </span>
        </div>
        <div className="type-figures mt-2 flex justify-between text-xs text-muted">
          <span>Carrier</span>
          <span>Exporter</span>
          <span>Bank</span>
          <span>Importer</span>
        </div>
      </div>
    </div>
  );
}

export function RegistryArt() {
  return (
    <div aria-hidden className="grid h-full place-items-center">
      <div className="panel w-[72%] overflow-hidden rounded-2xl shadow-float">
        <div className="grid gap-1 bg-linear-to-br from-midnight to-indigo px-5 py-4 text-white">
          <p className="text-xs font-medium opacity-85">Midnight registry</p>
          <p className="text-[0.9375rem] font-medium">Is this cargo already financed?</p>
        </div>
        <div className="flex items-end justify-between px-5 py-4">
          <div>
            <p className="type-display text-[2rem]">No</p>
            <p className="text-xs text-muted">Lender and amount stay hidden</p>
          </div>
          <svg
            viewBox="0 0 16 16"
            className="size-6 text-midnight"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
          >
            <rect x="3" y="7" width="10" height="7" rx="1.5" />
            <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" strokeLinecap="round" />
          </svg>
        </div>
      </div>
    </div>
  );
}

function Leg({
  label,
  when,
  amount,
  tone,
}: {
  label: string;
  when: string;
  amount: string;
  tone: "ok" | "indigo";
}) {
  return (
    <div className="flex items-center justify-between gap-4 py-2.5">
      <div className="flex items-center gap-2.5">
        <span className={cn("size-7 rounded-full", tone === "ok" ? "bg-leaf/25" : "bg-indigo/15")} />
        <div>
          <p className="text-[0.8125rem] font-semibold">{label}</p>
          <p className="text-[0.625rem] text-muted">{when}</p>
        </div>
      </div>
      <p className="type-figures text-[0.8125rem] font-semibold">{amount}</p>
      <Tag tone="ok">Settled</Tag>
    </div>
  );
}

export function SettlementArt() {
  return (
    <div aria-hidden className="relative h-full overflow-hidden">
      <div className="panel absolute top-[14%] left-[18%] h-full w-full rounded-2xl opacity-70" />
      <div className="panel absolute top-[22%] left-[11%] w-[105%] rounded-2xl px-5 py-4 shadow-float">
        <p className="font-medium">One transaction</p>
        <p className="mt-2 rounded-md bg-wash px-2.5 py-1 text-[0.625rem] text-muted">
          Both happen, or neither
        </p>
        <div className="divide-y divide-line/70">
          <Leg label="Title to importer" when="Same block" amount="BL-2026-0412" tone="indigo" />
          <Leg label="Payment to exporter" when="Same block" amount="24,500" tone="ok" />
        </div>
      </div>
    </div>
  );
}
