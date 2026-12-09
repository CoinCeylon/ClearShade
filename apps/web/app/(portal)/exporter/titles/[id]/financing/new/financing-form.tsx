"use client";

import { Button, buttonClass, Checkbox, Field, Notice, Select } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { TitlePanel } from "@/components/title-panels";
import { getCheck } from "@/lib/api/checks";
import { listDocuments } from "@/lib/api/documents";
import {
  bankLabel,
  createFinancingRequest,
  listBanks,
  type Bank,
  type FinancingRequestCreate,
  type Instrument,
} from "@/lib/api/financing";
import { explainError } from "@/lib/api/problem";
import type { TitleDetail } from "@/lib/api/titles";
import { formatDateTime, shortId } from "@/lib/format";
import { useSession } from "@/lib/session";

import { CheckBadge, EXPORTER_KEY } from "../../../../exporter-labels";
import { documentsKey } from "../../documents/documents";
import { checkKey } from "../../checks/[checkId]/report-viewer";
import {
  linkClass,
  OffChainNote,
  PanelFailure,
  PanelLoading,
  titleHref,
  TitleScreen,
  useTitleChecks,
} from "../../title-parts";

/*
 * Asks one member bank to finance a shipment (DESIGN §8.2, issue #43).
 *
 * There is no amount, tenor or rate on this form, and none is sent: the loan's terms are agreed
 * with the bank and live only in that bank's node (DESIGN §8.6).
 *
 * The request shares the exporter's data with one bank, so it is sent only after the exporter has
 * ticked a consent that names the bank and lists exactly what that bank receives. Changing the
 * bank or the kind of finance clears the tick: the consent given was for something else.
 */

export function FinancingForm({ id }: { id: string }) {
  return (
    <TitleScreen
      id={id}
      heading="Request financing"
      intro={<OffChainNote>Shared with the bank you choose, and with no other bank.</OffChainNote>}
    >
      {(title) => <Body title={title} />}
    </TitleScreen>
  );
}

const KIND: Record<Instrument, { label: string; hint: string }> = {
  title: {
    label: "Against this title (pledge)",
    hint: "The bank can lock the title on Cardano as its security. It receives the check report and the means to verify the bill on-chain.",
  },
  invoice: {
    label: "Invoice finance",
    hint: "The bank lends against the invoice. It receives the invoice and the bill number, and checks that the shipment is not already financed.",
  },
};

function Body({ title }: { title: TitleDetail }) {
  const session = useSession();
  const queryClient = useQueryClient();
  const banks = useQuery({
    queryKey: ["banks", "financing"],
    queryFn: ({ signal }) => listBanks("financing", signal),
    staleTime: 5 * 60_000,
  });
  const checks = useTitleChecks(title.id);
  const documents = useQuery({
    queryKey: documentsKey(title.id),
    queryFn: ({ signal }) => listDocuments(title.id, signal),
  });
  // The latest check that is done: the one the bank would receive.
  const latest = checks.data?.find((check) => check.status === "completed");
  const report = useQuery({
    queryKey: checkKey(latest?.id ?? ""),
    queryFn: ({ signal }) => getCheck(latest!.id, signal),
    enabled: latest !== undefined,
  });
  const invoice = documents.data?.find((document) => document.type === "invoice");

  const [bankId, setBankId] = useState("");
  const [instrument, setInstrument] = useState<Instrument | "">("");
  const [consent, setConsent] = useState(false);
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{
    message: string;
    detail?: string | undefined;
    safe: boolean;
  } | null>(null);
  const [sent, setSent] = useState<{ bank: Bank; instrument: Instrument } | null>(null);
  // One idempotency key per request as composed, kept across retries so a retry cannot ask twice.
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const sentHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sent) sentHeading.current?.focus();
  }, [sent]);

  const me = session.data?.organisation.id;
  if (me && me !== title.holder.organisationId) {
    return (
      <TitlePanel id="request-heading" heading="Not available">
        <p className="text-muted">Only the holder of a title can ask a bank to finance it.</p>
      </TitlePanel>
    );
  }
  if (sent) {
    return (
      <section aria-labelledby="sent-heading" className="panel grid gap-4 p-6 sm:p-8">
        <h2 id="sent-heading" ref={sentHeading} tabIndex={-1} className="type-title rounded-sm text-xl">
          Request sent to {bankLabel(sent.bank)}
        </h2>
        <p className="max-w-[70ch]">
          {bankLabel(sent.bank)} now has your request for {KIND[sent.instrument].label.toLowerCase()}. The
          bank answers from its own system: the request shows as sent until the bank pledges the title or
          declines. The amount and terms are between you and the bank.
        </p>
        <div className="flex flex-wrap gap-3">
          <Link href={titleHref(title.id)} className={buttonClass("primary", "md")}>
            Back to the title
          </Link>
          <Button
            variant="secondary"
            onClick={() => {
              setSent(null);
              setBankId("");
              setInstrument("");
              setConsent(false);
            }}
          >
            Ask another bank
          </Button>
        </div>
      </section>
    );
  }

  if (banks.data === undefined || checks.data === undefined || documents.data === undefined) {
    const failed = [banks, checks, documents].find((query) => query.isError);
    return (
      <TitlePanel id="request-heading" heading="Request" privacy="off-chain">
        {failed ? (
          <PanelFailure
            what="The request form"
            error={failed.error}
            retry={() => void Promise.all([banks.refetch(), checks.refetch(), documents.refetch()])}
          />
        ) : (
          <PanelLoading what="the request form" />
        )}
      </TitlePanel>
    );
  }

  /** Why a kind of finance cannot be asked for just now, or null when it can. */
  const blocked: Record<Instrument, ReactNode> = {
    title:
      title.status !== "active"
        ? title.pledged
          ? "This title is already pledged to a lender, so it cannot be offered as security again."
          : "Only an active title that is not listed can be offered as security."
        : !latest
          ? "The bank receives the report of a completed document check, and this title has none yet."
          : null,
    invoice: !invoice ? "The bank receives the commercial invoice, and none is uploaded yet." : null,
  };
  const bank = banks.data.find((candidate) => candidate.id === bankId);
  const kind = instrument === "" || blocked[instrument] ? undefined : instrument;
  const reportHash = report.data?.reportHash;
  // The consent names the report by its hash, so it waits for the hash.
  const ready = bank !== undefined && kind !== undefined && (kind === "invoice" || reportHash !== undefined);

  function compose(): FinancingRequestCreate | undefined {
    if (!bank || !kind) return undefined;
    if (kind === "title")
      return latest
        ? {
            instrument: "title",
            titleId: title.id,
            bankOrganisationId: bank.id,
            checkId: latest.id,
            consent: true,
          }
        : undefined;
    return invoice
      ? {
          instrument: "invoice",
          bankOrganisationId: bank.id,
          invoiceDocumentId: invoice.id,
          carrierCode: title.carrierCode,
          blNumber: title.blNumber,
          consent: true,
        }
      : undefined;
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (sending) return;
    const request = compose();
    // Nothing leaves without the tick: the button is off without it, and so is this.
    if (!bank || !request || !consent || !kind) return;
    setFailure(null);

    const fingerprint = JSON.stringify(request);
    if (attempt.current?.fingerprint !== fingerprint)
      attempt.current = { fingerprint, key: crypto.randomUUID() };
    setSending(true);
    try {
      await createFinancingRequest(request, attempt.current.key);
      attempt.current = null;
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
      setSent({ bank, instrument: kind });
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, detail: explained.detail, safe: explained.retry === "safe" });
    } finally {
      setSending(false);
    }
  }

  return (
    <TitlePanel id="request-heading" heading="Request" privacy="off-chain">
      <form onSubmit={(event) => void submit(event)} noValidate className="grid max-w-3xl gap-6">
        <Field
          id="financing-bank"
          label="Bank"
          hint="Member banks of the financing registry. Ask one at a time."
        >
          <Select
            id="financing-bank"
            value={bankId}
            aria-describedby="financing-bank-hint"
            onChange={(event) => {
              setBankId(event.target.value);
              setConsent(false);
            }}
          >
            <option value="">Choose…</option>
            {banks.data.map((candidate) => (
              <option key={candidate.id} value={candidate.id}>
                {bankLabel(candidate)}
              </option>
            ))}
          </Select>
        </Field>

        <fieldset className="grid gap-3">
          <legend className="mb-2 block text-sm font-medium text-ink">Kind of finance</legend>
          {(["title", "invoice"] as const).map((option) => {
            const reason = blocked[option];
            return (
              <div key={option} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <input
                  id={`financing-kind-${option}`}
                  type="radio"
                  name="financing-kind"
                  value={option}
                  checked={instrument === option}
                  disabled={reason !== null}
                  aria-describedby={`financing-kind-${option}-hint`}
                  onChange={() => {
                    setInstrument(option);
                    setConsent(false);
                  }}
                  className="mt-1 size-4 accent-(--color-accent)"
                />
                <label htmlFor={`financing-kind-${option}`} className="font-medium text-ink">
                  {KIND[option].label}
                </label>
                <p id={`financing-kind-${option}-hint`} className="col-start-2 text-sm text-muted">
                  {reason ?? KIND[option].hint}
                  {option === "title" && reason && title.status === "active" ? (
                    <>
                      {" "}
                      <Link href={`${titleHref(title.id)}/documents`} className={linkClass}>
                        Upload documents and run a check
                      </Link>
                    </>
                  ) : null}
                  {option === "invoice" && reason ? (
                    <>
                      {" "}
                      <Link href={`${titleHref(title.id)}/documents`} className={linkClass}>
                        Upload the invoice
                      </Link>
                    </>
                  ) : null}
                </p>
              </div>
            );
          })}
        </fieldset>

        {kind === "title" && latest ? (
          <div className="grid gap-1.5">
            <p className="text-sm font-medium text-ink">Check to share</p>
            <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <CheckBadge check={latest} />
              <time dateTime={latest.createdAt}>{formatDateTime(latest.createdAt)}</time>
              <Link href={`${titleHref(title.id)}/checks/${latest.id}`} className={linkClass}>
                Open the report
              </Link>
            </p>
            {latest.outcome !== "pass" ? (
              <p className="text-sm text-muted">
                This check did not pass. The bank will see that in the report.
              </p>
            ) : null}
            <p className="text-sm text-muted">The latest completed check of this title is the one shared.</p>
          </div>
        ) : null}

        {bank && kind ? (
          <div className="grid gap-3 rounded-control border border-line bg-wash/50 p-4">
            <p className="text-sm font-medium text-ink">What you are sharing, and with whom</p>
            {kind === "title" ? (
              reportHash ? (
                <p id="financing-consent-text">
                  You are sharing with <strong className="font-semibold">{bankLabel(bank)}</strong> only: the
                  AI check report (hash{" "}
                  <code className="type-figures text-[0.875rem]">{shortId(reportHash)}</code>
                  ), the bill of lading number and its salt for title{" "}
                  <code className="type-figures text-[0.875rem]">{shortId(title.id)}</code>. The bank uses
                  them to check this shipment on Cardano and in the private financing registry. ClearShade,
                  the platform operator, will know you asked this bank. Other banks and the public will not.
                  The loan amount and terms are agreed with the bank directly and are never stored by
                  ClearShade.
                </p>
              ) : report.isError ? (
                <PanelFailure
                  what="The report’s hash"
                  error={report.error}
                  retry={() => void report.refetch()}
                />
              ) : (
                <p role="status" className="text-muted">
                  Reading the report’s hash…
                </p>
              )
            ) : (
              <p id="financing-consent-text">
                You are sharing with <strong className="font-semibold">{bankLabel(bank)}</strong> only: the
                commercial invoice (SHA-256{" "}
                <code className="type-figures text-[0.875rem]">{invoice ? shortId(invoice.sha256) : ""}</code>
                ), the carrier code and the bill of lading number of this shipment. The bank uses them to
                check in the private financing registry that the shipment is not already financed. ClearShade,
                the platform operator, will know you asked this bank. Other banks and the public will not. The
                loan amount and terms are agreed with the bank directly and are never stored by ClearShade.
              </p>
            )}
            {ready ? (
              <label htmlFor="financing-consent" className="flex items-start gap-3 font-medium text-ink">
                <Checkbox
                  id="financing-consent"
                  checked={consent}
                  aria-describedby="financing-consent-text"
                  onChange={(event) => setConsent(event.target.checked)}
                  className="mt-1"
                />
                <span>I agree to share this with {bankLabel(bank)}.</span>
              </label>
            ) : null}
          </div>
        ) : null}

        {failure ? (
          <Notice tone="refused" role="alert" className="grid gap-1">
            <p>
              <strong className="font-semibold">The request was not sent.</strong> {failure.message}
            </p>
            {failure.detail ? <p className="text-sm">{failure.detail}</p> : null}
            {failure.safe ? <p className="text-sm">Sending again will not ask the bank twice.</p> : null}
          </Notice>
        ) : null}

        <div className="grid justify-items-start gap-2">
          <Button
            type="submit"
            busy={sending}
            disabled={!ready || !consent}
            aria-describedby={!ready || !consent ? "financing-send-blocked" : undefined}
          >
            {failure ? "Send the request again" : "Send the request"}
          </Button>
          {!ready || !consent ? (
            <p id="financing-send-blocked" className="text-sm text-muted">
              {!bank || !kind
                ? "Choose a bank and a kind of finance."
                : !ready
                  ? "Waiting for the report’s hash."
                  : "Tick the box above to send the request."}
            </p>
          ) : null}
        </div>
      </form>
    </TitlePanel>
  );
}
