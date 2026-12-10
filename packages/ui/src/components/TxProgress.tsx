"use client";

import { useEffect, useState } from "react";

import { cn } from "../cn.js";
import { txUrl } from "../explorer.js";
import { Notice } from "../primitives.js";
import { Stepper, type Step, type StepStatus } from "../stepper.js";

/*
 * Where one on-chain action has got to: built, signed, submitted, confirmed (DESIGN §11.2).
 *
 * Presentational only: everything comes in as props and nothing here fetches (threat T24). The
 * platform web app and the bank console each feed it from their own polling hook.
 */

export type TxStatus = "built" | "signed" | "submitted" | "confirmed" | "expired" | "failed";
export type TxChain = "cardano" | "midnight";

export interface TxProgressProps {
  /** The action in the user's words: "Issue title", "Pledge", "Buy". */
  label: string;
  chain: TxChain;
  status: TxStatus;
  txHash?: string | undefined;
  /** From the app's configuration, with `{hash}` where the transaction hash goes. */
  txUrlTemplate: string;
  /** Who has to sign, in order: "Holder", "Lender", "Fee sponsor". */
  signatures?: { role: string; done: boolean }[] | undefined;
  confirmations?: { have: number; need: number } | undefined;
  /** ISO time after which the transaction can no longer be sent. Counted down until it is sent. */
  validTo?: string | undefined;
  error?: { message: string; nodeMessage?: string | undefined } | undefined;
  className?: string | undefined;
}

const ORDER = ["built", "signed", "submitted", "confirmed"] as const;
type Moving = (typeof ORDER)[number];

const STEP_LABEL: Record<Moving, string> = {
  built: "Built",
  signed: "Signed",
  submitted: "Submitted",
  confirmed: "Confirmed",
};

const CHAIN_NAME: Record<TxChain, string> = { cardano: "Cardano", midnight: "Midnight" };

const isMoving = (status: TxStatus): status is Moving => (ORDER as readonly string[]).includes(status);

/** The step a stopped transaction did not complete, worked out from what it had collected. */
function stoppedAt(props: TxProgressProps): Moving {
  // Blocks were being counted, so it had been sent and was then dropped.
  if (props.confirmations) return "confirmed";
  const signatures = props.signatures ?? [];
  const allSigned = signatures.length > 0 && signatures.every((signature) => signature.done);
  if (props.status === "expired") return allSigned ? "submitted" : "signed";
  // A node only sees a transaction that is fully signed and sent.
  if (props.error?.nodeMessage || allSigned || signatures.length === 0) return "submitted";
  return "signed";
}

function sentence(props: TxProgressProps): string {
  const { label, confirmations } = props;
  const chain = CHAIN_NAME[props.chain];
  switch (props.status) {
    case "built":
      return `${label}: the transaction is built and is being signed.`;
    case "signed":
      return `${label}: the transaction is signed and is being sent to ${chain}.`;
    case "submitted":
      return confirmations
        ? `${label}: sent to ${chain}. ${confirmations.have} of ${confirmations.need} blocks have confirmed it.`
        : `${label}: sent to ${chain}. Waiting for blocks to confirm it.`;
    case "confirmed":
      return `${label}: confirmed on ${chain}.`;
    case "expired":
      return `${label}: the transaction ran out of time before it was sent. Nothing was recorded on-chain.`;
    case "failed":
      return props.error?.nodeMessage
        ? `${label}: rejected by the ${chain} node. Nothing was recorded on-chain.`
        : `${label}: the transaction failed. Nothing was recorded on-chain.`;
  }
}

/** "9 min 40 s", or "40 s" in the last minute. */
function remaining(milliseconds: number): string {
  const seconds = Math.max(0, Math.ceil(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}

/** The time now, read again every second while `ticking`. Null until the page is in the browser. */
function useNow(ticking: boolean): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return ticking ? now : null;
}

export function TxProgress(props: TxProgressProps) {
  const { label, status, signatures, confirmations, validTo, error, className } = props;
  const chain = CHAIN_NAME[props.chain];
  const stopped = status === "expired" || status === "failed";

  const reachedIndex = isMoving(status) ? ORDER.indexOf(status) : ORDER.indexOf(stoppedAt(props)) - 1;
  const steps: Step[] = ORDER.map((id, index) => {
    let stepStatus: StepStatus;
    if (status === "confirmed" || index <= reachedIndex) stepStatus = "done";
    else if (index === reachedIndex + 1) stepStatus = stopped ? "failed" : "current";
    else stepStatus = "upcoming";

    let detail: Step["detail"];
    // Who has signed matters until the transaction is sent.
    if (id === "signed" && signatures?.length && status !== "submitted" && status !== "confirmed") {
      detail = (
        <ul className="grid gap-0.5">
          {signatures.map((signature) => (
            <li key={signature.role}>
              {signature.role}: {signature.done ? "signed" : "waiting"}
            </li>
          ))}
        </ul>
      );
    }
    if (id === "confirmed" && status === "submitted" && confirmations) {
      detail = `${confirmations.have} of ${confirmations.need} blocks`;
    }
    return { id, label: STEP_LABEL[id], status: stepStatus, ...(detail ? { detail } : {}) };
  });

  // The deadline counts only while the transaction can still miss it.
  const deadline = validTo && (status === "built" || status === "signed") ? Date.parse(validTo) : NaN;
  const now = useNow(!Number.isNaN(deadline));
  const timeLeft = now === null || Number.isNaN(deadline) ? null : deadline - now;

  // A transaction that was never recorded has nothing to look at on an explorer.
  const explorer = props.txHash && !stopped ? txUrl(props.txUrlTemplate, props.txHash) : null;

  return (
    <div className={cn("grid gap-4", className)}>
      <Stepper steps={steps} label={`${label}: progress`} />

      {/* One polite announcement per change of state. The countdown stays out of it. */}
      <p role="status" aria-live="polite" className={stopped ? "font-medium text-danger" : "text-muted"}>
        {sentence(props)}
      </p>

      {timeLeft !== null ? (
        <p className="text-sm text-muted">
          {timeLeft > 0
            ? `It has to be sent within ${remaining(timeLeft)}.`
            : "The time to send this transaction has run out."}
        </p>
      ) : null}

      {error ? (
        <Notice tone="refused" className="grid gap-2">
          {error.nodeMessage ? (
            <>
              <p className="font-semibold">Rejected by the {chain} node</p>
              <p>{error.message}</p>
              {/* The node's own words, unchanged. Focusable so a keyboard user can scroll it. */}
              <pre
                tabIndex={0}
                aria-label={`What the ${chain} node said`}
                className="type-figures max-h-60 overflow-auto rounded-control bg-surface p-3 text-[0.8125rem] whitespace-pre-wrap"
              >
                {error.nodeMessage}
              </pre>
              <p className="text-sm">Nothing was recorded on-chain.</p>
            </>
          ) : (
            <p>{error.message}</p>
          )}
        </Notice>
      ) : null}

      {explorer ? (
        <p>
          <a
            href={explorer}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-sm font-medium text-ink underline underline-offset-4"
          >
            View the transaction on the {chain} explorer
          </a>
        </p>
      ) : null}
    </div>
  );
}
