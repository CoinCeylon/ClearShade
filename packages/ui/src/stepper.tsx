import type { ReactNode } from "react";

import { cn } from "./cn.js";

export type StepStatus = "done" | "current" | "upcoming" | "failed";

export type Step = {
  id: string;
  label: string;
  status: StepStatus;
  /** Extra detail under the label, such as an explorer link once a hash exists. */
  detail?: ReactNode;
};

const marker: Record<StepStatus, string> = {
  done: "border-ok bg-ok text-canvas",
  current: "border-accent bg-accent text-accent-ink",
  upcoming: "border-line bg-wash text-muted",
  failed: "border-danger bg-danger text-canvas",
};

const statusWord: Record<StepStatus, string> = {
  done: "Done",
  current: "In progress",
  upcoming: "Not started",
  failed: "Failed",
};

/**
 * A sequence of steps in order. Used for transaction progress (built, signed, submitted, confirmed)
 * and for the bank's financing steps. The numbers are real: the steps happen in this order.
 */
export function Stepper({ steps, label, className }: { steps: Step[]; label: string; className?: string }) {
  return (
    <ol aria-label={label} className={cn("grid gap-0", className)}>
      {steps.map((step, index) => (
        <li
          key={step.id}
          aria-current={step.status === "current" ? "step" : undefined}
          className="relative grid grid-cols-[2rem_1fr] gap-x-3 pb-5 last:pb-0"
        >
          {index < steps.length - 1 ? (
            <span
              aria-hidden
              className={cn(
                "absolute top-8 bottom-0 left-[calc(1rem-0.5px)] w-px",
                step.status === "done" ? "bg-ok/60" : "bg-line",
              )}
            />
          ) : null}
          <span
            aria-hidden
            className={cn(
              "type-figures grid size-8 place-items-center rounded-full border text-sm font-semibold",
              marker[step.status],
              step.status === "current" && "animate-pulse",
            )}
          >
            {step.status === "done" ? "✓" : step.status === "failed" ? "!" : index + 1}
          </span>
          <div className="pt-1">
            <p className={cn("font-medium", step.status === "upcoming" ? "text-muted" : "text-ink")}>
              {step.label}
              <span className="sr-only">: {statusWord[step.status]}</span>
            </p>
            {step.detail ? <div className="mt-0.5 text-sm text-muted">{step.detail}</div> : null}
          </div>
        </li>
      ))}
    </ol>
  );
}
