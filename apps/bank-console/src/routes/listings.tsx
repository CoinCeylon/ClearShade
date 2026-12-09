import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogTrigger,
  Badge,
  Button,
  buttonClass,
  Card,
  CardTitle,
  EmptyState,
  ErrorState,
  Field,
  Input,
  LoadingState,
  Notice,
  PrivacyLabel,
  Select,
  type BadgeTone,
} from "@clearshade/ui";
import { useId, useState } from "react";
import { Link } from "react-router";

import { LOAN_CURRENCIES } from "../api/financing";
import { explainError } from "../api/problem";
import {
  useApproveListing,
  useCancelListing,
  useListings,
  type Listing,
  type ListingApproval,
  type ListingState,
} from "../api/sales";
import { ChainTx } from "../financing/chain-tx";
import { ExplorerLink } from "../financing/explorer-link";
import { FormDialog } from "../financing/form-dialog";
import { useIdempotencyKey } from "../financing/idempotency";
import { LISTING_MODE_WORDS, LISTING_STATE_WORDS } from "../financing/words";
import { useFocusOn } from "../focus";
import { formatAmount, formatDateTime, fromMinorUnits, minorUnits, readAmount, shortId } from "../format";
import { usePageTitle } from "../page-title";
import { useConfig } from "../providers";

/*
 * Sales of titles that are pledged to this bank. A pledged title cannot be listed without the
 * lender, so each proposal waits here for an officer.
 *
 * Mode B (atomic swap): the officer sets the bank's share; the price and the share are public on
 * Cardano. Mode A (bank-confirmed): the officer enters the agreed terms; the node hashes them,
 * sends the terms to the importer's bank node directly, and gives the platform only the hash.
 */

/** The token that stands for a bank deposit in a Mode B sale. */
const SWAP_CURRENCY = "tUSD-D";

/** Reads the bank's share of a Mode B sale: any amount from zero up to the price. */
export function readShare(text: string, price: string): { lenderAmount: string } | { error: string } {
  if (!text.trim()) return { error: "Enter your bank’s share" };
  const amount = readAmount(text);
  if (amount === null) return { error: "Enter an amount in figures, like 35000.00" };
  if (minorUnits(amount) > minorUnits(price))
    return { error: `The share cannot be more than the price, ${formatAmount(price, SWAP_CURRENCY)}` };
  return { lenderAmount: amount };
}

type TermsValues = { price: string; lenderAmount: string; currency: string; remittanceAccount: string };
type TermsField = "price" | "lenderAmount" | "remittanceAccount";
type TermsErrors = Partial<Record<TermsField, string>>;
type Terms = Extract<ListingApproval, { mode: "bank_confirmed" }>;

/** Reads the terms of a Mode A sale, or says what is wrong with each field. */
export function readTerms(values: TermsValues): { terms: Terms } | { errors: TermsErrors } {
  const errors: TermsErrors = {};

  const price = readAmount(values.price);
  if (!values.price.trim()) errors.price = "Enter the price";
  else if (price === null) errors.price = "Enter an amount in figures, like 48500.00";
  else if (minorUnits(price) === BigInt(0)) errors.price = "The price must be more than zero";

  const share = readAmount(values.lenderAmount);
  if (!values.lenderAmount.trim()) errors.lenderAmount = "Enter your bank’s share";
  else if (share === null) errors.lenderAmount = "Enter an amount in figures, like 35000.00";
  else if (price !== null && minorUnits(share) > minorUnits(price))
    errors.lenderAmount = "The share cannot be more than the price";

  const remittanceAccount = values.remittanceAccount.trim();
  if (!remittanceAccount) errors.remittanceAccount = "Enter the exporter’s account for the remainder";
  else if (remittanceAccount.length > 64) errors.remittanceAccount = "Use 64 characters or fewer";

  if (Object.keys(errors).length > 0 || price === null || share === null) return { errors };
  return {
    terms: {
      mode: "bank_confirmed",
      price,
      lenderAmount: share,
      currency: values.currency as Terms["currency"],
      remittanceAccount,
    },
  };
}

type Outcome = { text: string; cardanoTx?: string | undefined };

const STATE_TONE: Record<ListingState, BadgeTone> = {
  awaiting_approval: "accent",
  listing: "accent",
  listed: "ok",
  cancelling: "neutral",
  cancelled: "neutral",
};

export function Listings() {
  usePageTitle("Listings");
  const { displayName } = useConfig();
  const listings = useListings();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const outcomeRef = useFocusOn<HTMLDivElement>(outcome);

  return (
    <>
      <div className="grid gap-2">
        <h1 className="type-title text-3xl">Listings</h1>
        <p className="max-w-3xl text-muted">
          A title pledged to your bank cannot be put up for sale without your bank. Each proposed sale waits
          here for an officer, and your bank can cancel a listing at any time.
        </p>
      </div>

      {outcome ? (
        <div ref={outcomeRef} tabIndex={-1} className="rounded-md outline-none">
          <Notice tone="ok" role="status" className="grid gap-1">
            <p>{outcome.text}</p>
            {outcome.cardanoTx ? (
              <p className="text-sm">
                <ExplorerLink chain="cardano" hash={outcome.cardanoTx} />
              </p>
            ) : null}
          </Notice>
        </div>
      ) : null}

      {listings.isError && !listings.data ? (
        <ErrorState
          title="The listings could not be loaded"
          message={explainError(listings.error).message}
          requestId={explainError(listings.error).requestId}
          onRetry={() => void listings.refetch()}
        />
      ) : !listings.data ? (
        <LoadingState label="Loading the listings" />
      ) : listings.data.items.length === 0 ? (
        <EmptyState title="No sales to approve">
          <p>
            No exporter has proposed a sale of a title pledged to {displayName}. A proposal appears here when
            your node reads it from the platform’s event feed.
          </p>
        </EmptyState>
      ) : (
        <ul aria-label="Listings" className="grid gap-5">
          {listings.data.items.map((listing) => (
            <li key={listing.id}>
              <ListingCard listing={listing} onDone={setOutcome} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function ListingCard({ listing, onDone }: { listing: Listing; onDone: (outcome: Outcome) => void }) {
  const id = useId();
  const short = shortId(listing.titleId);
  const swap = listing.mode === "atomic_swap";
  const proposed = listing.state === "awaiting_approval";

  return (
    <Card aria-labelledby={`${id}-heading`} className="grid gap-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <CardTitle id={`${id}-heading`}>
            Sale of title <span className="type-figures">{short}</span>
          </CardTitle>
          <p className="text-muted">
            Pledged for the loan to{" "}
            <Link
              to={`/portfolio/${listing.loanId}`}
              className="rounded-sm font-medium text-ink underline underline-offset-4"
            >
              {listing.exporter}
            </Link>
          </p>
        </div>
        <p className="flex flex-wrap gap-2">
          <Badge>{LISTING_MODE_WORDS[listing.mode]}</Badge>
          <Badge tone={STATE_TONE[listing.state]}>{LISTING_STATE_WORDS[listing.state]}</Badge>
        </p>
      </div>

      <dl className="grid gap-x-8 gap-y-1 sm:grid-cols-[max-content_1fr]">
        <dt className="text-muted">Buyer’s key</dt>
        <dd className="type-figures">{shortId(listing.buyer)}</dd>
        {swap && listing.price ? (
          <>
            <dt className="text-muted">Price</dt>
            <dd className="type-figures">{formatAmount(listing.price, SWAP_CURRENCY)}</dd>
          </>
        ) : null}
        {swap && listing.lenderAmount ? (
          <>
            <dt className="text-muted">Your bank’s share</dt>
            <dd className="type-figures">{formatAmount(listing.lenderAmount, SWAP_CURRENCY)}</dd>
          </>
        ) : null}
        {listing.buyerBank ? (
          <>
            <dt className="text-muted">Importer’s bank</dt>
            <dd>{listing.buyerBank}</dd>
          </>
        ) : null}
        {listing.termsHash ? (
          <>
            <dt className="text-muted">Terms hash</dt>
            <dd className="type-figures break-all">{listing.termsHash}</dd>
          </>
        ) : null}
        <dt className="text-muted">Listing expires</dt>
        <dd>{formatDateTime(listing.expiresAt)}</dd>
      </dl>
      <p className="flex flex-wrap items-center gap-2 text-sm text-muted">
        <PrivacyLabel kind={proposed ? "off-chain" : "public-cardano"} />
        {proposed
          ? "The exporter’s proposal, as the platform passed it to your node. Nothing is on Cardano yet."
          : swap
            ? "On Cardano with the listing, linked to a one-time key and not to your bank."
            : "On Cardano with the listing. Cardano shows the hash of the terms and no amounts."}
      </p>

      <p className="flex flex-wrap items-center gap-2">
        <span className="text-muted">Outstanding on the loan</span>
        <span className="type-figures">{formatAmount(listing.outstanding, listing.loanCurrency)}</span>
        <PrivacyLabel kind="private-bank" />
      </p>

      {proposed ? (
        <div>
          {swap ? (
            <ApproveSwap listing={listing} onDone={onDone} />
          ) : (
            <ApproveTerms listing={listing} onDone={onDone} />
          )}
        </div>
      ) : null}

      {listing.state === "listing" && listing.listTx ? (
        <ChainTx label={`List title ${short}`} tx={listing.listTx} />
      ) : null}

      {listing.state === "listed" ? (
        <div className="grid gap-3">
          {listing.listTx?.txHash ? (
            <p>
              <ExplorerLink chain="cardano" hash={listing.listTx.txHash} />
            </p>
          ) : null}
          {swap ? null : (
            <p>
              <Link to="/releases" className="rounded-sm font-medium underline underline-offset-4">
                Follow this sale on the Mode A releases page
              </Link>
            </p>
          )}
          <Cancel listing={listing} onDone={onDone} />
        </div>
      ) : null}

      {listing.state === "cancelling" && listing.cancelTx ? (
        <ChainTx label={`Cancel the listing of title ${short}`} tx={listing.cancelTx} />
      ) : null}

      {listing.state === "cancelled" ? (
        <Notice className="grid gap-1">
          <p>The listing is cancelled. The title is pledged to your bank’s one-time key as before.</p>
          {listing.cancelTx?.txHash ? (
            <p className="text-sm">
              <ExplorerLink chain="cardano" hash={listing.cancelTx.txHash} />
            </p>
          ) : null}
        </Notice>
      ) : null}
    </Card>
  );
}

function ApproveSwap({ listing, onDone }: { listing: Listing; onDone: (outcome: Outcome) => void }) {
  const id = useId();
  const approve = useApproveListing(listing.id);
  const keyFor = useIdempotencyKey();
  const short = shortId(listing.titleId);
  const price = listing.price ?? "0.00";
  // The outstanding loan, when it is in the currency the deposit token stands for.
  const [value, setValue] = useState(listing.loanCurrency === "USD" ? listing.outstanding : "");
  const [error, setError] = useState<string>();
  const shortOfLoan = listing.loanCurrency === "USD" && minorUnits(price) < minorUnits(listing.outstanding);

  return (
    <FormDialog
      trigger={
        <Button>
          Approve<span className="sr-only"> the sale of title {short}</span>
        </Button>
      }
      title="Approve this listing"
      description={`${listing.exporter} proposes to sell title ${short} for ${formatAmount(price, SWAP_CURRENCY)}. The buyer’s payment and the title change hands in one transaction, and your bank’s share is paid first.`}
      pendingLabel="Approving"
      pending={approve.isPending}
      failure={
        approve.isError ? `The listing was not approved. ${explainError(approve.error).message}` : null
      }
      submitLabel="Approve the listing"
      onClosed={() => approve.reset()}
      onSubmit={(close) => {
        const read = readShare(value, price);
        if ("error" in read) return setError(read.error);
        setError(undefined);
        const approval: ListingApproval = { mode: "atomic_swap", lenderAmount: read.lenderAmount };
        approve.mutate(
          { approval, idempotencyKey: keyFor(approval) },
          {
            onSuccess: () => {
              close();
              onDone({
                text: `Listing of title ${short} approved with a share of ${formatAmount(read.lenderAmount, SWAP_CURRENCY)} for your bank. The exporter signs the listing next.`,
              });
            },
          },
        );
      }}
    >
      <Field
        id={`${id}-share`}
        label={`Your bank’s share in ${SWAP_CURRENCY}`}
        error={error}
        hint={`The outstanding loan is ${formatAmount(listing.outstanding, listing.loanCurrency)}. The share cannot be more than the price.`}
      >
        <Input
          id={`${id}-share`}
          inputMode="decimal"
          autoComplete="off"
          value={value}
          aria-invalid={error ? true : undefined}
          aria-describedby={`${id}-share-${error ? "error" : "hint"}`}
          onChange={(event) => {
            setValue(event.target.value);
            setError(undefined);
          }}
        />
      </Field>
      {shortOfLoan ? (
        <Notice>
          The price is less than the outstanding loan, so this sale cannot repay the loan in full.
        </Notice>
      ) : null}
      <Notice className="flex flex-wrap items-center gap-2">
        <PrivacyLabel kind="public-cardano" />
        Approving publishes the price and your share on Cardano, linked to a one-time key, not to your bank.
      </Notice>
    </FormDialog>
  );
}

function ApproveTerms({ listing, onDone }: { listing: Listing; onDone: (outcome: Outcome) => void }) {
  const id = useId();
  const approve = useApproveListing(listing.id);
  const keyFor = useIdempotencyKey();
  const short = shortId(listing.titleId);
  const bank = listing.buyerBank ?? "the importer’s bank";
  const [values, setValues] = useState<TermsValues>({
    price: "",
    lenderAmount: listing.outstanding,
    currency: listing.loanCurrency,
    remittanceAccount: "",
  });
  const [errors, setErrors] = useState<TermsErrors>({});
  const set = (name: keyof TermsValues, value: string) => {
    setValues((current) => ({ ...current, [name]: value }));
    setErrors((current) => ({ ...current, [name]: undefined }));
  };

  const price = readAmount(values.price);
  const share = readAmount(values.lenderAmount);
  const remainder =
    price !== null && share !== null && minorUnits(share) <= minorUnits(price)
      ? fromMinorUnits(minorUnits(price) - minorUnits(share))
      : null;
  const fieldProps = (name: TermsField) => ({
    id: `${id}-${name}`,
    autoComplete: "off",
    value: values[name],
    "aria-invalid": errors[name] ? (true as const) : undefined,
    "aria-describedby": `${id}-${name}-${errors[name] ? "error" : "hint"}`,
    onChange: (event: { target: { value: string } }) => set(name, event.target.value),
  });

  return (
    <FormDialog
      trigger={
        <Button>
          Enter the terms<span className="sr-only"> of the sale of title {short}</span>
        </Button>
      }
      title="Agree the terms of this sale"
      description={`Enter the terms your bank agreed with ${listing.exporter} for title ${short}. The importer pays through ${bank}, by ordinary bank transfer.`}
      pendingLabel="Approving"
      pending={approve.isPending}
      failure={
        approve.isError ? `The listing was not approved. ${explainError(approve.error).message}` : null
      }
      submitLabel="Approve and send the terms"
      onClosed={() => approve.reset()}
      onSubmit={(close) => {
        const read = readTerms(values);
        if ("errors" in read) {
          setErrors(read.errors);
          const first = (["price", "lenderAmount", "remittanceAccount"] as const).find(
            (name) => read.errors[name],
          );
          if (first) document.getElementById(`${id}-${first}`)?.focus();
          return;
        }
        setErrors({});
        approve.mutate(
          { approval: read.terms, idempotencyKey: keyFor(read.terms) },
          {
            onSuccess: (result) => {
              close();
              onDone({
                text: `Terms for title ${short} agreed.${result.termsHash ? ` Their hash is ${shortId(result.termsHash)}.` : ""} The exporter signs the listing next.`,
              });
            },
          },
        );
      }}
    >
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <Field id={`${id}-price`} label="Price" error={errors.price} hint="Figures only, like 48500.00">
          <Input {...fieldProps("price")} inputMode="decimal" />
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
      </div>
      <Field
        id={`${id}-lenderAmount`}
        label="Your bank’s share"
        error={errors.lenderAmount}
        hint={`The outstanding loan is ${formatAmount(listing.outstanding, listing.loanCurrency)}`}
      >
        <Input {...fieldProps("lenderAmount")} inputMode="decimal" />
      </Field>
      <Field
        id={`${id}-remittanceAccount`}
        label="Exporter’s account for the remainder"
        error={errors.remittanceAccount}
        hint="As agreed with the exporter. 64 characters at most."
      >
        <Input {...fieldProps("remittanceAccount")} />
      </Field>
      <p role="status" className="text-sm text-muted">
        {remainder !== null
          ? `Remainder to the exporter: ${formatAmount(remainder, values.currency)}`
          : "Enter the price and your bank’s share to see the remainder for the exporter."}
      </p>
      <Notice>
        Your node hashes these terms and sends them to the importer’s bank node directly. The platform and
        Cardano receive only the hash.
      </Notice>
    </FormDialog>
  );
}

function Cancel({ listing, onDone }: { listing: Listing; onDone: (outcome: Outcome) => void }) {
  const cancel = useCancelListing(listing.id);
  const keyFor = useIdempotencyKey();
  const short = shortId(listing.titleId);
  const failure = cancel.isError ? explainError(cancel.error) : null;

  return (
    <div className="grid gap-3">
      <div>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="secondary" busy={cancel.isPending} disabled={cancel.isPending}>
              {cancel.isPending ? "Cancelling" : "Cancel the listing"}
              <span className="sr-only"> of title {short}</span>
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent
            title="Cancel this listing?"
            description={`Your node will cancel the listing of title ${short} on Cardano. The title goes back to Pledged, with the same pledge, and ${listing.exporter} can propose a new sale.`}
          >
            <AlertDialogCancel className={buttonClass("secondary")}>Go back</AlertDialogCancel>
            <AlertDialogAction
              className={buttonClass("primary")}
              onClick={() =>
                cancel.mutate(
                  { idempotencyKey: keyFor(listing.id) },
                  {
                    onSuccess: () =>
                      onDone({
                        text: `Your node is cancelling the listing of title ${short}. The title stays pledged to your bank.`,
                      }),
                  },
                )
              }
            >
              Cancel the listing
            </AlertDialogAction>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {failure ? (
        <Notice tone="refused" role="alert">
          The listing was not cancelled. {failure.message}
        </Notice>
      ) : null}
    </div>
  );
}
