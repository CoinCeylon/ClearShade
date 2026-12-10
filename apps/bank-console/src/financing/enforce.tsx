import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Button,
  buttonClass,
  Card,
  CardTitle,
  Checkbox,
  Notice,
} from "@clearshade/ui";
import { useId, useState } from "react";

import { useEnforce, type Enforcement, type Loan, type LoanDetail } from "../api/loans";
import { explainError } from "../api/problem";
import { useFocusOn } from "../focus";
import { formatDateTime, shortId } from "../format";
import { ChainTx } from "./chain-tx";
import { useIdempotencyKey } from "./idempotency";

/*
 * Taking the title when a loan is in default. Each pledge records `enforceable_after`; from then
 * on the lender alone can move the title to a key it controls (DESIGN §7.2).
 *
 * The button is off until Cardano's own time has passed that moment, and the node and the
 * validator refuse earlier whatever this screen shows. There is no way round it for a demo.
 */

export type EnforceGate =
  /** Nothing to enforce: no pledge, or the loan is over. */
  { offered: false } | { offered: true; allowed: true } | { offered: true; allowed: false; reason: string };

/** Whether the pledge of a loan can be enforced now, judged by the time on Cardano. */
export function enforceGate(loan: Loan, chainTime: string | null | undefined): EnforceGate {
  if (loan.collateral !== "claim_and_pledge" || loan.enforceableAfter === null) return { offered: false };
  if (loan.state !== "active" && loan.state !== "listed") return { offered: false };
  if (loan.titleState !== "pledged" && loan.titleState !== "listed") return { offered: false };
  if (!chainTime)
    return { offered: true, allowed: false, reason: "Your node has not read the time on Cardano yet" };
  // The validator wants a validity range that starts at or after `enforceable_after`.
  if (Date.parse(chainTime) < Date.parse(loan.enforceableAfter))
    return {
      offered: true,
      allowed: false,
      reason: `Cardano does not allow it before ${formatDateTime(loan.enforceableAfter)}`,
    };
  return { offered: true, allowed: true };
}

export function Enforce({ detail }: { detail: LoanDetail }) {
  const id = useId();
  const { loan } = detail;
  const enforce = useEnforce(loan.id);
  const keyFor = useIdempotencyKey();
  const [agreed, setAgreed] = useState(false);
  // What the node answered just now, until the loan itself is read again.
  const enforcement: Enforcement | null = detail.enforcement ?? enforce.data ?? null;
  const gate = enforceGate(loan, detail.chainTime);
  const title = loan.titleId ? shortId(loan.titleId) : "";
  const failure = enforce.isError ? explainError(enforce.error) : null;
  // The button goes once the node has started, so focus moves to what replaced it.
  const progress = useFocusOn<HTMLDivElement>(enforcement !== null);

  if (!gate.offered && !enforcement) return null;

  return (
    <Card aria-labelledby={`${id}-heading`} className="grid gap-4">
      <CardTitle id={`${id}-heading`}>If the loan is not repaid</CardTitle>

      {enforcement ? (
        <div ref={progress} tabIndex={-1} className="grid gap-4 rounded-md outline-none">
          {enforcement.cancelTx ? (
            <section aria-labelledby={`${id}-cancel`} className="grid gap-3">
              <h3 id={`${id}-cancel`} className="font-medium">
                First, the open listing is cancelled
              </h3>
              <ChainTx label={`Cancel the listing of title ${title}`} tx={enforcement.cancelTx} />
            </section>
          ) : null}
          <section aria-labelledby={`${id}-enforce`} className="grid gap-3">
            <h3 id={`${id}-enforce`} className="font-medium">
              The title moves to a key your bank controls
            </h3>
            {enforcement.enforceTx ? (
              <ChainTx label={`Enforce the pledge of title ${title}`} tx={enforcement.enforceTx} />
            ) : (
              <p className="text-muted">Waiting for the listing to be cancelled.</p>
            )}
          </section>
          {loan.state === "enforced" ? (
            <Notice>
              Your bank holds the title. The claim on Midnight stays live until an officer releases it on the
              Claims page, once the goods are realised.
            </Notice>
          ) : null}
        </div>
      ) : gate.offered ? (
        <>
          <p className="max-w-3xl text-muted">
            From {loan.enforceableAfter ? formatDateTime(loan.enforceableAfter) : "the agreed date"}, your
            bank alone can take the title: enforcing moves it to a key your bank controls. The date is on
            Cardano with the pledge.
          </p>
          <div>
            <AlertDialog onOpenChange={(open) => (open ? setAgreed(false) : undefined)}>
              <AlertDialogTrigger asChild>
                <Button
                  variant="danger"
                  disabled={!gate.allowed || enforce.isPending}
                  busy={enforce.isPending}
                  aria-describedby={gate.allowed ? undefined : `${id}-reason`}
                >
                  {enforce.isPending ? "Enforcing" : "Enforce the pledge"}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent
                title="Enforce this pledge?"
                description={`Enforcing moves title ${title} to a key your bank controls. Any open listing is cancelled first. This is final on Cardano.`}
              >
                <label className="flex basis-full cursor-pointer items-start gap-3 text-left">
                  <Checkbox
                    className="mt-0.5"
                    checked={agreed}
                    onChange={(event) => setAgreed(event.target.checked)}
                  />
                  <span>
                    The loan to {loan.exporter} is in default, and my bank has decided to take the title
                  </span>
                </label>
                <AlertDialogCancel className={buttonClass("secondary")}>Go back</AlertDialogCancel>
                <AlertDialogAction
                  className={buttonClass("danger", "md", "disabled:cursor-not-allowed disabled:opacity-55")}
                  disabled={!agreed}
                  onClick={() => enforce.mutate({ idempotencyKey: keyFor(loan.id) })}
                >
                  Enforce the pledge
                </AlertDialogAction>
              </AlertDialogContent>
            </AlertDialog>
          </div>
          {gate.allowed ? null : (
            <p id={`${id}-reason`} className="text-sm text-muted">
              {gate.reason}
            </p>
          )}
          {failure ? (
            <Notice tone="refused" role="alert">
              The pledge was not enforced. {failure.message}
            </Notice>
          ) : null}
        </>
      ) : null}
    </Card>
  );
}
