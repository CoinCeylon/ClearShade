"use client";

import { Button, Dialog, DialogContent, DialogTrigger, Field, Input, Notice, Select } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type FormEvent } from "react";

import { explainError } from "@/lib/api/problem";
import {
  KEY_HASH,
  listOrganisations,
  transferTitle,
  type TitleDetail,
  type TransferRecipient,
} from "@/lib/api/titles";
import { shortId } from "@/lib/format";

/*
 * Endorses a title to a new holder (DESIGN §8.2, `POST /v1/titles/{id}/transfer`).
 *
 * A pledged title cannot be transferred: the title contract refuses it. In demo mode the transfer
 * can be sent anyway, so the Cardano node's refusal can be shown (DESIGN §5.6). The API decides
 * whether demo mode is on; this dialog only reads it from the session.
 */

/** The picker's choice for "a key that is not on the list". */
const BY_KEY = "key";

/**
 * Why this title cannot be transferred from here just now, or null when it can. The API and the
 * title contract check again; this only saves the user a refused request.
 */
export function transferBlock(
  title: Pick<TitleDetail, "status" | "pledged" | "listed">,
  context: {
    isHolder: boolean;
    demoMode: boolean;
    inProgress: boolean;
    /** A sale waiting for the lender: not on Cardano yet, so the title itself does not show it. */
    saleProposed?: boolean;
  },
): string | null {
  if (!context.isHolder) return "Your organisation does not hold this title.";
  if (title.status === "issuing") return "The title is still being issued.";
  if (title.status === "retired") return "A retired title cannot be transferred.";
  if (context.inProgress) return "Another transaction for this title is in progress.";
  if (title.status === "surrender_requested") return "A surrender has been requested for this title.";
  if (title.listed) return "The title is listed for sale. Cancel the listing before transferring it.";
  if (context.saleProposed)
    return "A sale of this title is waiting for your lender. Cancel the sale before transferring the title.";
  if (title.pledged && !context.demoMode)
    return "This title is pledged. The title contract rejects a transfer while a lender holds the pledge.";
  return null;
}

type Errors = { recipient?: string; key?: string };

export function TransferDialog({
  title,
  demoMode,
  blocked,
  onStarted,
  progressId,
}: {
  title: TitleDetail;
  demoMode: boolean;
  /** Why the transfer is not offered, from `transferBlock`. */
  blocked: string | null;
  /** Called with the transaction to follow once the API has accepted the transfer. */
  onStarted: (transactionId: string) => void;
  /** The element that takes the keyboard focus once a transfer is sent: where its progress is shown. */
  progressId: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [recipient, setRecipient] = useState("");
  const [keyText, setKeyText] = useState("");
  const [errors, setErrors] = useState<Errors>({});
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{ message: string; safe: boolean } | null>(null);
  // One idempotency key per recipient, kept across retries so a retry cannot transfer twice.
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  // Set when the dialog closes because a transfer was sent, not because it was cancelled.
  const sent = useRef(false);

  const organisations = useQuery({
    queryKey: ["organisations", "holders"],
    queryFn: ({ signal }) => listOrganisations(undefined, signal),
    enabled: open,
    staleTime: 5 * 60_000,
  });
  // The current holder cannot be the new holder: the title contract requires a change of key.
  const others = (organisations.data ?? []).filter(
    (organisation) => organisation.id !== title.holder.organisationId,
  );

  function change(next: boolean) {
    if (sending) return;
    setOpen(next);
    if (!next) {
      setRecipient("");
      setKeyText("");
      setErrors({});
      setFailure(null);
    }
  }

  const byKey = recipient === BY_KEY;
  const keyHash = keyText.trim().toLowerCase();
  const chosen = others.find((organisation) => organisation.id === recipient);

  function validate(): TransferRecipient | Errors {
    if (!recipient) return { recipient: "Choose who receives the title" };
    if (byKey) {
      if (!KEY_HASH.test(keyHash))
        return { key: "Enter the key hash as 56 hexadecimal characters (0 to 9 and a to f)" };
      if (keyHash === title.holder.keyHash)
        return { key: "This key already holds the title. Enter the new holder’s key." };
      return { keyHash };
    }
    if (!chosen) return { recipient: "Choose who receives the title" };
    return { organisationId: chosen.id };
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending || blocked) return;
    const result = validate();
    if (!("keyHash" in result) && !("organisationId" in result)) {
      setErrors(result);
      const first = result.recipient ? "transfer-recipient" : "transfer-key";
      document.getElementById(first)?.focus();
      return;
    }
    setErrors({});
    setFailure(null);

    const fingerprint = "keyHash" in result ? `key:${result.keyHash}` : `org:${result.organisationId}`;
    if (attempt.current?.fingerprint !== fingerprint)
      attempt.current = { fingerprint, key: crypto.randomUUID() };

    setSending(true);
    try {
      const started = await transferTitle(title.id, result, attempt.current.key);
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: ["titles"] });
      sent.current = true;
      onStarted(started.transactionId);
      setSending(false);
      setOpen(false);
      setRecipient("");
      setKeyText("");
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, safe: explained.retry === "safe" });
      setSending(false);
    }
  }

  const to = byKey ? (KEY_HASH.test(keyHash) ? shortId(keyHash) : "Not entered yet") : chosen?.name;

  return (
    <Dialog open={open} onOpenChange={change}>
      <div className="grid justify-items-start gap-2">
        {/* As the dialog's trigger, the button gets the focus back when the dialog is cancelled. */}
        <DialogTrigger asChild>
          <Button disabled={blocked !== null} aria-describedby={blocked ? "transfer-blocked" : undefined}>
            Transfer
          </Button>
        </DialogTrigger>
        {blocked ? (
          <p id="transfer-blocked" className="text-sm text-muted">
            {blocked}
          </p>
        ) : null}
      </div>

      <DialogContent
        title="Transfer this title"
        description="The new holder controls the title, and with it the cargo. A transfer cannot be taken back by you."
        onCloseAutoFocus={(event) => {
          if (!sent.current) return;
          // The transfer is on its way and the button is now switched off: go to its progress.
          sent.current = false;
          event.preventDefault();
          document.getElementById(progressId)?.focus();
        }}
      >
        <form onSubmit={(event) => void submit(event)} noValidate className="grid gap-5">
          {title.pledged ? (
            <Notice tone="refused" className="grid gap-1">
              <p>
                <strong className="font-semibold">This title is pledged.</strong> The title contract will
                reject a transfer.
              </p>
              {demoMode ? (
                <p className="text-sm">
                  Demo mode: you can send it anyway to see the Cardano node refuse it. Nothing changes
                  on-chain.
                </p>
              ) : null}
            </Notice>
          ) : null}

          <Field
            id="transfer-recipient"
            label="New holder"
            error={errors.recipient}
            hint={
              organisations.isError
                ? "The list of organisations could not be loaded. You can still enter a key hash."
                : "An organisation on the platform, or a key hash for a holder that is not listed."
            }
          >
            <Select
              id="transfer-recipient"
              value={recipient}
              aria-invalid={errors.recipient ? true : undefined}
              aria-describedby={errors.recipient ? "transfer-recipient-error" : "transfer-recipient-hint"}
              onChange={(event) => {
                setRecipient(event.target.value);
                setErrors({});
              }}
            >
              <option value="">{organisations.isPending ? "Loading organisations…" : "Choose…"}</option>
              {others.map((organisation) => (
                <option key={organisation.id} value={organisation.id}>
                  {organisation.name}
                </option>
              ))}
              <option value={BY_KEY}>A key hash that is not on this list</option>
            </Select>
          </Field>

          {byKey ? (
            <Field
              id="transfer-key"
              label="Key hash of the new holder"
              error={errors.key}
              hint="28 bytes as 56 hexadecimal characters. Check it with the new holder: a title sent to a wrong key cannot be recovered."
            >
              <Input
                id="transfer-key"
                value={keyText}
                maxLength={120}
                autoComplete="off"
                spellCheck={false}
                className="type-figures"
                aria-invalid={errors.key ? true : undefined}
                aria-describedby={errors.key ? "transfer-key-error" : "transfer-key-hint"}
                onChange={(event) => {
                  setKeyText(event.target.value);
                  setErrors({});
                }}
              />
            </Field>
          ) : null}

          <dl className="grid gap-x-6 gap-y-1.5 rounded-control border border-line bg-wash/50 px-4 py-3 text-[0.9375rem] sm:grid-cols-[6rem_minmax(0,1fr)]">
            <dt className="text-muted">Title</dt>
            <dd className="type-figures">{shortId(title.id)}</dd>
            <dt className="text-muted">Bill</dt>
            <dd className="type-figures">{title.blNumber}</dd>
            <dt className="text-muted">From</dt>
            <dd>{title.holder.name}</dd>
            <dt className="text-muted">To</dt>
            <dd className={byKey ? "type-figures" : undefined}>{to ?? "Not chosen yet"}</dd>
          </dl>

          {failure ? (
            <Notice tone="refused" role="alert">
              <strong className="font-semibold">The title was not transferred.</strong> {failure.message}
              {failure.safe ? " Sending again will not transfer it twice." : ""}
            </Notice>
          ) : null}

          <div className="flex flex-wrap justify-end gap-3">
            <Button variant="secondary" onClick={() => change(false)} disabled={sending}>
              Cancel
            </Button>
            <Button type="submit" busy={sending} disabled={blocked !== null}>
              {failure ? "Transfer the title again" : "Transfer the title"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
