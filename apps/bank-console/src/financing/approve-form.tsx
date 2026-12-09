import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  Button,
  buttonClass,
  Card,
  CardTitle,
  Field,
  Input,
  Notice,
  PrivacyLabel,
  Select,
  Textarea,
} from "@clearshade/ui";
import { roundUpToWeek } from "@clearshade/shared";
import { useId, useRef, useState, type FormEvent } from "react";

import {
  LOAN_CURRENCIES,
  useApprove,
  type Approval,
  type ApprovalResult,
  type CollateralMethod,
  type FinancingRequest,
} from "../api/financing";
import { explainError } from "../api/problem";
import { formatDate, shortId } from "../format";
import { useIdempotencyKey } from "./idempotency";

const DAY_MS = 86_400_000;
/** A claim can live for one year after it is registered (DESIGN §6.5). */
const CLAIM_LIFE_DAYS = 365;

/**
 * The two dates that follow from the tenor, as the node will compute them: both rounded up to a
 * whole week, so that what goes on-chain shows only a rough tenor. A preview: the node decides.
 */
export function previewDates(
  now: number,
  tenorDays: number,
): { enforceableAfter: number; claimExpiresAt: number } {
  return {
    enforceableAfter: roundUpToWeek(now + tenorDays * DAY_MS),
    claimExpiresAt: roundUpToWeek(now + (tenorDays + 30) * DAY_MS),
  };
}

type Values = {
  collateral: CollateralMethod;
  amount: string;
  currency: string;
  tenorDays: string;
  clientRef: string;
  terms: string;
};
type FieldName = "amount" | "tenorDays" | "clientRef" | "terms";
type Errors = Partial<Record<FieldName, string>>;

/** Checks the form and turns it into the body of an approval, or says what is wrong with each field. */
export function readApproval(values: Values, now: number): { approval: Approval } | { errors: Errors } {
  const errors: Errors = {};

  const amountText = values.amount.replace(/[,\s]/g, "");
  const amountMatch = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(amountText);
  const whole = amountMatch ? (amountMatch[1] ?? "").replace(/^0+(?=\d)/, "") : "";
  if (!amountText) errors.amount = "Enter the loan amount";
  else if (!amountMatch) errors.amount = "Enter an amount in figures, like 35000 or 35000.50";
  else if (/^0*$/.test(whole) && /^0*$/.test(amountMatch[2] ?? ""))
    errors.amount = "The amount must be more than zero";
  else if (whole === "0") errors.amount = "Enter an amount of at least 1";

  const tenorText = values.tenorDays.trim();
  const tenorDays = Number(tenorText);
  if (!tenorText) errors.tenorDays = "Enter the tenor in days";
  else if (!/^\d{1,4}$/.test(tenorText) || tenorDays < 1)
    errors.tenorDays = "Enter a whole number of days, like 60";
  else if (previewDates(now, tenorDays).claimExpiresAt > now + CLAIM_LIFE_DAYS * DAY_MS)
    errors.tenorDays = "Choose a shorter tenor: the claim would outlast the one year a claim can live";

  const clientRef = values.clientRef.trim();
  if (!clientRef) errors.clientRef = "Enter your bank’s reference for this client";
  else if (clientRef.length > 60) errors.clientRef = "Use 60 characters or fewer";

  const terms = values.terms.trim();
  if (terms.length > 2000) errors.terms = "Use 2,000 characters or fewer";

  if (Object.keys(errors).length > 0) return { errors };
  return {
    approval: {
      collateral: values.collateral,
      amount: `${whole}.${(amountMatch?.[2] ?? "").padEnd(2, "0")}`,
      currency: values.currency as Approval["currency"],
      tenorDays,
      clientRef,
      terms,
    },
  };
}

const ORDER: FieldName[] = ["amount", "tenorDays", "clientRef", "terms"];

/**
 * Approves the loan and starts the saga. Shown only when every check passed and the registry says
 * the shipment is free; the node checks again when it receives the approval.
 */
export function ApproveForm({
  request,
  onApproved,
  now = Date.now,
}: {
  request: FinancingRequest;
  onApproved: (result: ApprovalResult) => void;
  /** For tests: the clock. */
  now?: () => number;
}) {
  const id = useId();
  const approve = useApprove(request.id);
  const keyFor = useIdempotencyKey();
  const form = useRef<HTMLFormElement>(null);
  const submitButton = useRef<HTMLButtonElement>(null);
  const hasTitle = request.titleId !== null;

  const [values, setValues] = useState<Values>({
    // Invoice finance is lent against the invoice, so the title is left alone unless the officer says otherwise.
    collateral: hasTitle && request.kind === "pledge" ? "claim_and_pledge" : "claim_only",
    amount: "",
    currency: "USD",
    tenorDays: "",
    clientRef: "",
    terms: "",
  });
  const [errors, setErrors] = useState<Errors>({});
  const [pending, setPending] = useState<Approval | null>(null);

  const set = <K extends keyof Values>(name: K, value: Values[K]) => {
    setValues((current) => ({ ...current, [name]: value }));
    if (name in errors) setErrors((current) => ({ ...current, [name]: undefined }));
  };

  const tenor = /^\d{1,4}$/.test(values.tenorDays.trim()) ? Number(values.tenorDays.trim()) : 0;
  const preview = tenor >= 1 ? previewDates(now(), tenor) : null;
  const pledging = values.collateral === "claim_and_pledge";

  function submit(event: FormEvent) {
    event.preventDefault();
    const read = readApproval(values, now());
    if ("errors" in read) {
      setErrors(read.errors);
      const first = ORDER.find((name) => read.errors[name]);
      if (first) form.current?.querySelector<HTMLElement>(`#${CSS.escape(`${id}-${first}`)}`)?.focus();
      return;
    }
    setErrors({});
    setPending(read.approval);
  }

  function send(approval: Approval) {
    approve.mutate(
      { approval, idempotencyKey: keyFor(approval) },
      { onSuccess: (result) => onApproved(result) },
    );
  }

  const failure = approve.isError ? explainError(approve.error) : null;
  const fieldProps = (name: FieldName) => ({
    id: `${id}-${name}`,
    "aria-invalid": errors[name] ? true : undefined,
    "aria-describedby": errors[name] ? `${id}-${name}-error` : `${id}-${name}-hint`,
  });

  return (
    <Card aria-labelledby={`${id}-heading`} className="grid gap-5">
      <div className="grid gap-2">
        <CardTitle id={`${id}-heading`}>Approve the loan</CardTitle>
        <p className="flex flex-wrap items-center gap-2 text-muted">
          <PrivacyLabel kind="private-bank" />
          The amount, tenor, client and notes are never sent to the platform.
        </p>
      </div>

      <form ref={form} noValidate onSubmit={submit} className="grid gap-5">
        <fieldset className="grid gap-2">
          <legend className="mb-1 text-sm font-medium text-ink">Collateral</legend>
          {(
            [
              [
                "claim_and_pledge",
                "Claim and pledge",
                "Register the claim on Midnight and lock the title on Cardano to a one-time key of your bank.",
              ],
              [
                "claim_only",
                "Claim only",
                "Register the claim on Midnight. The title is not locked: the exporter can still sell or transfer it.",
              ],
            ] as const
          ).map(([value, name, meaning]) => (
            <label
              key={value}
              className="flex cursor-pointer gap-3 rounded-control border border-line p-3 has-checked:border-accent has-disabled:cursor-not-allowed has-disabled:opacity-55"
            >
              <input
                type="radio"
                name={`${id}-collateral`}
                value={value}
                checked={values.collateral === value}
                disabled={value === "claim_and_pledge" && !hasTitle}
                onChange={() => set("collateral", value)}
                className="mt-1 size-4 accent-(--color-accent)"
              />
              <span>
                <span className="block font-medium">{name}</span>
                <span className="block text-sm text-muted">{meaning}</span>
              </span>
            </label>
          ))}
          {!hasTitle ? (
            <p className="text-sm text-muted">This request has no title, so there is nothing to pledge.</p>
          ) : null}
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem_10rem]">
          <Field id={`${id}-amount`} label="Amount" error={errors.amount} hint="Figures only, like 35000.00">
            <Input
              {...fieldProps("amount")}
              inputMode="decimal"
              autoComplete="off"
              value={values.amount}
              onChange={(event) => set("amount", event.target.value)}
            />
          </Field>
          <Field id={`${id}-currency`} label="Currency">
            <Select
              id={`${id}-currency`}
              value={values.currency}
              onChange={(event) => set("currency", event.target.value)}
            >
              {LOAN_CURRENCIES.map((currency) => (
                <option key={currency}>{currency}</option>
              ))}
            </Select>
          </Field>
          <Field id={`${id}-tenorDays`} label="Tenor in days" error={errors.tenorDays} hint="Like 60">
            <Input
              {...fieldProps("tenorDays")}
              inputMode="numeric"
              autoComplete="off"
              value={values.tenorDays}
              onChange={(event) => set("tenorDays", event.target.value)}
            />
          </Field>
        </div>

        <Field
          id={`${id}-clientRef`}
          label="Client reference"
          error={errors.clientRef}
          hint="Your bank’s own reference for this client"
        >
          <Input
            {...fieldProps("clientRef")}
            autoComplete="off"
            value={values.clientRef}
            onChange={(event) => set("clientRef", event.target.value)}
          />
        </Field>

        <Field
          id={`${id}-terms`}
          label="Internal notes (optional)"
          error={errors.terms}
          hint="Terms and anything your bank wants on file"
        >
          <Textarea
            {...fieldProps("terms")}
            value={values.terms}
            onChange={(event) => set("terms", event.target.value)}
          />
        </Field>

        <div role="status" className="rounded-control border border-line bg-wash p-4">
          <p className="text-sm font-medium">Preview: your node computes the final values</p>
          {preview ? (
            <dl className="mt-2 grid gap-x-6 gap-y-1 text-[0.9375rem] sm:grid-cols-[max-content_1fr]">
              <dt className="text-muted">Claim expires on Midnight</dt>
              <dd className="type-figures">{formatDate(preview.claimExpiresAt)}</dd>
              <dt className="text-muted">Enforceable on Cardano after</dt>
              <dd className="type-figures">
                {pledging
                  ? formatDate(preview.enforceableAfter)
                  : "No date: a claim-only loan locks nothing on Cardano"}
              </dd>
            </dl>
          ) : (
            <p className="mt-1 text-sm text-muted">
              Enter the tenor to see the claim’s expiry and the enforcement date.
            </p>
          )}
          <p className="mt-2 text-sm text-muted">
            Both dates are rounded up to a whole week, so the chains show only a rough tenor.
          </p>
        </div>

        {failure ? (
          <Notice tone="refused" role="alert">
            <p>The loan was not approved. {failure.message}</p>
            {failure.requestId ? (
              <p className="type-figures mt-1 text-sm text-muted">Request ID: {failure.requestId}</p>
            ) : null}
          </Notice>
        ) : null}

        <div>
          <Button ref={submitButton} type="submit" busy={approve.isPending} disabled={approve.isPending}>
            {approve.isPending ? "Approving" : "Approve the loan"}
          </Button>
        </div>
      </form>

      <AlertDialog open={pending !== null} onOpenChange={(open) => (open ? undefined : setPending(null))}>
        <AlertDialogContent
          title="Approve this loan?"
          // The form opened this question, so there is no trigger for focus to return to by itself.
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            submitButton.current?.focus();
          }}
          description={
            <>
              Your node will register a claim on this shipment on Midnight
              {pending?.collateral === "claim_and_pledge" && request.titleId
                ? `, then have title ${shortId(request.titleId)} pledged on Cardano to a one-time key of your bank`
                : ". The title will not be locked"}
              . {request.exporter} is then financed by your bank: no other member bank can lend on this
              shipment. The amount of {pending?.amount} {pending?.currency} stays in your bank node.
            </>
          }
        >
          <AlertDialogCancel className={buttonClass("secondary")}>Go back</AlertDialogCancel>
          <AlertDialogAction
            className={buttonClass("primary")}
            onClick={() => {
              if (pending) send(pending);
            }}
          >
            Approve and start
          </AlertDialogAction>
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
