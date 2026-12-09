import {
  Badge,
  Button,
  Card,
  CardTitle,
  Checkbox,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingState,
  Notice,
  PrivacyLabel,
  type BadgeTone,
} from "@clearshade/ui";
import { useId, useState } from "react";
import { Link } from "react-router";

import { explainError } from "../api/problem";
import {
  PaymentReference,
  useConfirmPayment,
  useModeASales,
  useSignRelease,
  type ModeASale,
  type ModeAState,
  type ModeATerms,
} from "../api/sales";
import { ChainTx } from "../financing/chain-tx";
import { FormDialog } from "../financing/form-dialog";
import { useIdempotencyKey } from "../financing/idempotency";
import { MODE_A_STATE_WORDS } from "../financing/words";
import { useFocusOn } from "../focus";
import { formatAmount, formatDateTime, fromMinorUnits, minorUnits, shortId } from "../format";
import { usePageTitle } from "../page-title";
import { useConfig } from "../providers";

/*
 * Bank-confirmed (Mode A) sales. The importer pays by ordinary bank transfer, so Cardano cannot
 * see the payment: the title moves only when the importer's bank (payment made), the exporter
 * (remainder received) and the lender (loan repaid) have all signed the release.
 *
 * One page, two views. A lender sees the sales of titles pledged to it and signs last. An
 * importer's bank sees the sales its client is buying and confirms the payment.
 */

type Outcome = { text: string };

const STATE_TONE: Record<ModeAState, BadgeTone> = {
  awaiting_payment: "accent",
  awaiting_signatures: "accent",
  releasing: "accent",
  released: "ok",
  cancelled: "neutral",
  expired: "neutral",
};

/** What is left for the exporter once the lender has kept its share. Null if the terms are wrong. */
export function remainderOf(terms: Pick<ModeATerms, "price" | "lenderAmount">): string | null {
  const remainder = minorUnits(terms.price) - minorUnits(terms.lenderAmount);
  return remainder >= BigInt(0) ? fromMinorUnits(remainder) : null;
}

/** Reads the importer's bank's payment reference, or says what is wrong with it. */
export function readPaymentReference(text: string): { paymentReference: string } | { error: string } {
  const read = PaymentReference.safeParse(text);
  if (read.success) return { paymentReference: read.data };
  return { error: text.trim() ? "Use 64 characters or fewer" : "Enter your bank’s payment reference" };
}

export function Releases() {
  usePageTitle("Mode A releases");
  const { roles } = useConfig();
  const sales = useModeASales();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const outcomeRef = useFocusOn<HTMLDivElement>(outcome);

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Mode A releases</h1>
        <p className="max-w-3xl text-muted">
          In a bank-confirmed sale the importer pays by ordinary bank transfer. The title moves only when the
          importer’s bank, the exporter and the lender have all signed the release.
        </p>
      </div>

      {outcome ? (
        <div ref={outcomeRef} tabIndex={-1} className="rounded-md outline-none">
          <Notice tone="ok" role="status">
            {outcome.text}
          </Notice>
        </div>
      ) : null}

      {sales.isError && !sales.data ? (
        <ErrorState
          title="The sales could not be loaded"
          message={explainError(sales.error).message}
          requestId={explainError(sales.error).requestId}
          onRetry={() => void sales.refetch()}
        />
      ) : !sales.data ? (
        <LoadingState label="Loading the sales" />
      ) : sales.data.items.length === 0 ? (
        <EmptyState title="No bank-confirmed sales">
          <p>
            {roles.includes("lender")
              ? "A sale appears here when your bank approves its terms on the Listings page."
              : "A sale appears here when a lender’s node sends your node the terms of a sale your client is buying."}
          </p>
        </EmptyState>
      ) : (
        <ul aria-label="Mode A sales" className="grid gap-5">
          {sales.data.items.map((sale) => (
            <li key={sale.id}>
              <SaleCard sale={sale} onDone={setOutcome} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function SaleCard({ sale, onDone }: { sale: ModeASale; onDone: (outcome: Outcome) => void }) {
  const id = useId();
  const short = shortId(sale.titleId);
  const lender = sale.role === "lender";
  const open = sale.state === "awaiting_payment" || sale.state === "awaiting_signatures";
  const usable = sale.terms !== null && sale.termsVerified;

  const signers: [string, boolean][] = [
    [lender ? "Importer’s bank" : "Your bank, as the importer’s bank", sale.signatures.importerBank],
    ["Exporter (holder of the title)", sale.signatures.holder],
    ...(sale.signatures.lender === null
      ? []
      : ([[lender ? "Your bank, with a one-time key" : "Lender", sale.signatures.lender]] as [
          string,
          boolean,
        ][])),
  ];

  return (
    <Card aria-labelledby={`${id}-heading`} className="grid gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <CardTitle id={`${id}-heading`}>
            Sale of title <span className="type-figures">{short}</span>
          </CardTitle>
          <p className="text-muted">
            {lender ? (
              <>
                Your bank is the lender.
                {sale.loanId && sale.exporter ? (
                  <>
                    {" "}
                    Loan to{" "}
                    <Link
                      to={`/portfolio/${sale.loanId}`}
                      className="rounded-sm font-medium text-ink underline underline-offset-4"
                    >
                      {sale.exporter}
                    </Link>
                  </>
                ) : null}
              </>
            ) : (
              "Your bank is the importer’s bank: it confirms that the payment is made."
            )}
          </p>
        </div>
        <p>
          <Badge tone={STATE_TONE[sale.state]}>{MODE_A_STATE_WORDS[sale.state]}</Badge>
        </p>
      </div>

      <section aria-labelledby={`${id}-terms`} className="grid gap-2">
        <h3 id={`${id}-terms`} className="font-medium">
          Agreed terms
        </h3>
        {sale.terms === null ? (
          <Notice>
            Your node has not received the terms of this sale from the lender’s node. Until it has, there is
            nothing to pay against.
          </Notice>
        ) : !sale.termsVerified ? (
          <Notice tone="refused">
            The terms your node holds do not give the hash that is on Cardano. Do not pay or sign on them: ask
            the other bank to send the terms again.
          </Notice>
        ) : (
          <>
            <Terms terms={sale.terms} lender={lender} />
            <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <PrivacyLabel kind="private-bank" />
              {lender
                ? "Held by your bank, the exporter and the importer’s bank. Never sent to the platform."
                : "Received from the lender’s bank node, not through the platform. Your node hashed them and found the hash that is on Cardano."}
            </p>
          </>
        )}
        <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-[max-content_1fr]">
          <dt className="text-muted">Terms hash</dt>
          <dd className="grid gap-1">
            <span className="type-figures break-all">{sale.termsHash}</span>
            <span>
              <PrivacyLabel kind="public-cardano" />
            </span>
          </dd>
          <dt className="text-muted">Listing expires</dt>
          <dd>{formatDateTime(sale.expiresAt)}</dd>
        </dl>
      </section>

      <section aria-labelledby={`${id}-signatures`} className="grid gap-2">
        <h3 id={`${id}-signatures`} className="font-medium">
          Signatures on the release
        </h3>
        <ul aria-labelledby={`${id}-signatures`} className="grid gap-1">
          {signers.map(([who, done]) => (
            <li key={who} className="flex flex-wrap items-center gap-2">
              <Badge tone={done ? "ok" : "neutral"}>{done ? "Signed" : "Waiting"}</Badge>
              {who}
            </li>
          ))}
        </ul>
        {sale.signatures.lender === null ? (
          <p className="text-sm text-muted">This title is not pledged, so no lender signs.</p>
        ) : null}
      </section>

      {sale.tx ? <ChainTx label={`Release title ${short}`} tx={sale.tx} /> : null}

      {sale.state === "released" ? (
        <Notice tone="ok">
          The title has moved to the buyer.
          {lender ? " Your node marks the loan repaid and releases its claim on Midnight." : ""}
        </Notice>
      ) : null}
      {sale.state === "cancelled" ? <Notice>The listing was cancelled. Nothing was released.</Notice> : null}
      {sale.state === "expired" ? (
        <Notice>The listing ran out before every signature was there. Nothing was released.</Notice>
      ) : null}

      {open && usable && sale.terms ? (
        lender ? (
          sale.signatures.lender === false ? (
            <SignRelease sale={sale} terms={sale.terms} onDone={onDone} />
          ) : null
        ) : sale.state === "awaiting_payment" ? (
          <ConfirmPayment sale={sale} terms={sale.terms} onDone={onDone} />
        ) : null
      ) : null}
    </Card>
  );
}

function Terms({ terms, lender }: { terms: ModeATerms; lender: boolean }) {
  const remainder = remainderOf(terms);
  return (
    <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-[max-content_1fr]">
      <dt className="text-muted">Price</dt>
      <dd className="type-figures">{formatAmount(terms.price, terms.currency)}</dd>
      <dt className="text-muted">{lender ? "Your bank’s share" : "Lender’s share"}</dt>
      <dd className="type-figures">{formatAmount(terms.lenderAmount, terms.currency)}</dd>
      <dt className="text-muted">Remainder to the exporter</dt>
      <dd className="type-figures">
        {remainder === null ? "Not known" : formatAmount(remainder, terms.currency)}
      </dd>
      <dt className="text-muted">Exporter’s account</dt>
      <dd className="type-figures break-all">{terms.remittanceAccount}</dd>
    </dl>
  );
}

function ConfirmPayment({
  sale,
  terms,
  onDone,
}: {
  sale: ModeASale;
  terms: ModeATerms;
  onDone: (outcome: Outcome) => void;
}) {
  const id = useId();
  const confirm = useConfirmPayment(sale.id);
  const keyFor = useIdempotencyKey();
  const short = shortId(sale.titleId);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string>();

  return (
    <div>
      <FormDialog
        trigger={
          <Button>
            Confirm the payment<span className="sr-only"> for title {short}</span>
          </Button>
        }
        title="Confirm the payment"
        description={`Confirm that your bank has paid ${formatAmount(terms.price, terms.currency)} for title ${short}. Your node then asks the platform for the release transaction, checks it and signs it with your bank’s member key.`}
        submitLabel="Payment made"
        pendingLabel="Confirming"
        pending={confirm.isPending}
        failure={
          confirm.isError ? `The payment was not confirmed. ${explainError(confirm.error).message}` : null
        }
        onClosed={() => confirm.reset()}
        onSubmit={(close) => {
          const read = readPaymentReference(value);
          if ("error" in read) return setError(read.error);
          setError(undefined);
          confirm.mutate(
            { paymentReference: read.paymentReference, idempotencyKey: keyFor(read.paymentReference) },
            {
              onSuccess: (result) => {
                close();
                onDone({
                  text: `Payment for title ${short} confirmed.${result.signatures.importerBank ? " Your node signed the release with your bank’s member key." : ""}`,
                });
              },
            },
          );
        }}
      >
        <Field
          id={`${id}-reference`}
          label="Your bank’s payment reference"
          error={error}
          hint="Kept in your bank node. Only its hash is written to Cardano."
        >
          <Input
            id={`${id}-reference`}
            autoComplete="off"
            value={value}
            aria-invalid={error ? true : undefined}
            aria-describedby={`${id}-reference-${error ? "error" : "hint"}`}
            onChange={(event) => {
              setValue(event.target.value);
              setError(undefined);
            }}
          />
        </Field>
        <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
          <PrivacyLabel kind="private-bank" />
          The reference is never sent to the platform.
        </p>
      </FormDialog>
    </div>
  );
}

function SignRelease({
  sale,
  terms,
  onDone,
}: {
  sale: ModeASale;
  terms: ModeATerms;
  onDone: (outcome: Outcome) => void;
}) {
  const id = useId();
  const sign = useSignRelease(sale.id);
  const keyFor = useIdempotencyKey();
  const short = shortId(sale.titleId);
  const [received, setReceived] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string>();
  // The release transaction exists only once the importer's bank has confirmed the payment.
  const ready = sale.signatures.importerBank && sale.tx !== null;
  const remainder = remainderOf(terms);

  return (
    <div className="grid gap-2">
      <div>
        <FormDialog
          trigger={
            <Button disabled={!ready} aria-describedby={ready ? undefined : `${id}-wait`}>
              Sign the release<span className="sr-only"> of title {short}</span>
            </Button>
          }
          title="Sign the release"
          description={`Your node will sign the release of title ${short} with your bank’s one-time key. With the other signatures, the title moves to the buyer and your bank’s pledge ends. This is final on Cardano.`}
          submitLabel="Sign the release"
          pendingLabel="Signing"
          pending={sign.isPending}
          failure={sign.isError ? `The release was not signed. ${explainError(sign.error).message}` : null}
          onClosed={() => {
            sign.reset();
            setError(undefined);
          }}
          onSubmit={(close) => {
            if (!received || !sent) return setError("Tick both statements before your node signs");
            setError(undefined);
            sign.mutate(
              { idempotencyKey: keyFor(sale.id) },
              {
                onSuccess: (result) => {
                  close();
                  onDone({
                    text: `Your node signed the release of title ${short}.${result.signatures.holder ? "" : " It is sent to Cardano once the exporter has signed too."}`,
                  });
                },
              },
            );
          }}
        >
          <fieldset className="grid gap-3" aria-describedby={error ? `${id}-error` : undefined}>
            <legend className="mb-2 text-sm font-medium text-ink">Your bank states that</legend>
            <label className="flex cursor-pointer items-start gap-3">
              <Checkbox
                className="mt-0.5"
                checked={received}
                onChange={(event) => {
                  setReceived(event.target.checked);
                  setError(undefined);
                }}
              />
              <span>
                The payment of {formatAmount(terms.price, terms.currency)} has arrived from the importer’s
                bank
              </span>
            </label>
            <label className="flex cursor-pointer items-start gap-3">
              <Checkbox
                className="mt-0.5"
                checked={sent}
                onChange={(event) => {
                  setSent(event.target.checked);
                  setError(undefined);
                }}
              />
              <span>
                The remainder
                {remainder === null ? "" : ` of ${formatAmount(remainder, terms.currency)}`} has been sent to
                the exporter at {terms.remittanceAccount}
              </span>
            </label>
            {error ? (
              <p id={`${id}-error`} role="alert" className="text-sm text-danger">
                {error}
              </p>
            ) : null}
          </fieldset>
        </FormDialog>
      </div>
      {ready ? null : (
        <p id={`${id}-wait`} className="text-sm text-muted">
          The importer’s bank has not confirmed the payment yet
        </p>
      )}
    </div>
  );
}
