"use client";

import { Button, buttonClass, Field, Input, Notice, Select } from "@clearshade/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useEffect, useRef, useState, type FormEvent } from "react";

import { TitlePanel } from "@/components/title-panels";
import { bankLabel, listBanks } from "@/lib/api/financing";
import {
  createListing,
  getListing,
  isLive,
  listOwnListings,
  type Listing,
  type Settlement,
} from "@/lib/api/listings";
import { explainError } from "@/lib/api/problem";
import { listOrganisations, type TitleDetail } from "@/lib/api/titles";
import { useSession } from "@/lib/session";

import { EXPORTER_KEY } from "../../../../exporter-labels";
import { ListingFacts, listingKey, ListingProgress } from "../../../../listing-parts";
import { linkClass, PanelFailure, PanelLoading, titleHref, TitleScreen } from "../../title-parts";
import {
  BY_KEY,
  CURRENCIES,
  EMPTY_LISTING,
  LENDER_LEAD_MS,
  toLocalInput,
  validateListing,
  type ListingErrors,
  type ListingInput,
} from "./listing-rules";

/*
 * Offers a title for sale to one named buyer (DESIGN §5.4, §7.2, issue #43).
 *
 * The two ways to settle differ in what the public can read, so each choice says it before the
 * exporter makes it. For a pledged title sold through the banks the form has no price field at
 * all: those terms are agreed with the lender, and the platform never receives them.
 */

export const titleListingsKey = (titleId: string) => ["exporter", "listings", titleId] as const;

export function ListingForm({ id }: { id: string }) {
  return (
    <TitleScreen
      id={id}
      heading="List for sale"
      intro={
        <p>Offer this title to one buyer. Nobody else can buy it, and you can cancel until it is sold.</p>
      }
    >
      {(title) => <Body title={title} />}
    </TitleScreen>
  );
}

const MODE: Record<Settlement, { label: string; consequence: string }> = {
  atomic_swap: {
    label: "Atomic swap",
    consequence:
      "The buyer pays in tUSD-D on Cardano and receives the title in the same transaction. The price and the lender’s share are public on Cardano.",
  },
  bank_confirmed: {
    label: "Bank-confirmed release",
    consequence:
      "The buyer pays through its bank, and the banks release the title. Only a hash of the terms goes on Cardano; the importer’s bank is public.",
  },
};

/** Why this title cannot be listed from here, or null when it can. The API and the contract check again. */
export function listingBlock(
  title: Pick<TitleDetail, "status" | "listed" | "pendingTransactionId">,
  isHolder: boolean,
): string | null {
  if (!isHolder) return "Only the holder of a title can list it for sale.";
  if (title.status === "issuing") return "The title is still being issued.";
  if (title.status === "retired") return "A retired title cannot be sold.";
  if (title.status === "surrender_requested") return "A surrender has been requested for this title.";
  if (title.listed) return "This title is already listed for sale.";
  if (title.pendingTransactionId) return "Another transaction for this title is in progress.";
  return null;
}

function Body({ title }: { title: TitleDetail }) {
  const session = useSession();
  const queryClient = useQueryClient();
  const [input, setInput] = useState<ListingInput>(EMPTY_LISTING);
  const [errors, setErrors] = useState<ListingErrors>({});
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<{
    message: string;
    detail?: string | undefined;
    safe: boolean;
  } | null>(null);
  const [created, setCreated] = useState<Listing | null>(null);
  // One idempotency key per listing as composed, kept across retries so a retry cannot list twice.
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const createdHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (created) createdHeading.current?.focus();
  }, [created]);

  const me = session.data?.organisation.id;
  const isHolder = me === title.holder.organisationId;
  const open = !created && me !== undefined;

  const buyers = useQuery({
    queryKey: ["organisations", "importer"],
    queryFn: ({ signal }) => listOrganisations("importer", signal),
    staleTime: 5 * 60_000,
    enabled: open,
  });
  const banks = useQuery({
    queryKey: ["banks", "settlement"],
    queryFn: ({ signal }) => listBanks("settlement", signal),
    staleTime: 5 * 60_000,
    enabled: open,
  });
  // A proposal waiting for the lender is not on Cardano, so the title itself does not show it.
  const listings = useQuery({
    queryKey: titleListingsKey(title.id),
    queryFn: ({ signal }) => listOwnListings(title.id, signal),
    enabled: open,
  });

  if (created) {
    return (
      <>
        <section aria-labelledby="listed-heading" className="panel grid gap-5 p-6 sm:p-8">
          <h2
            id="listed-heading"
            ref={createdHeading}
            tabIndex={-1}
            className="type-title rounded-sm text-xl"
          >
            {created.pledged ? "Sale proposed to your lender" : "Listing sent"}
          </h2>
          <ListingProgress listing={created} />
          <div className="flex flex-wrap gap-3">
            <Link href={titleHref(title.id)} className={buttonClass("primary", "md")}>
              Back to the title
            </Link>
          </div>
        </section>
        <TitlePanel id="listing-heading" heading="The listing">
          <ListingFacts listing={created} />
        </TitlePanel>
      </>
    );
  }

  if (!me) return null;
  const live = listings.data?.find(isLive);
  const blocked =
    listingBlock(title, isHolder) ?? (live ? "A sale of this title is already under way." : null);
  if (blocked) {
    return (
      <TitlePanel id="listing-heading" heading="Not available">
        <p className="text-muted">{blocked}</p>
        <p>
          <Link href={titleHref(title.id)} className={linkClass}>
            Back to the title
          </Link>
        </p>
      </TitlePanel>
    );
  }
  if (buyers.data === undefined || banks.data === undefined || listings.data === undefined) {
    const failed = [buyers, banks, listings].find((query) => query.isError);
    return (
      <TitlePanel id="listing-heading" heading="Listing">
        {failed ? (
          <PanelFailure
            what="The listing form"
            error={failed.error}
            retry={() => void Promise.all([buyers.refetch(), banks.refetch(), listings.refetch()])}
          />
        ) : (
          <PanelLoading what="the listing form" />
        )}
      </TitlePanel>
    );
  }

  const set = <K extends keyof ListingInput>(name: K, value: ListingInput[K]) => {
    setInput((current) => ({ ...current, [name]: value }));
    setErrors((current) => ({ ...current, [name]: undefined }));
  };
  // The holder's own organisation is not a buyer.
  const candidates = buyers.data.filter((organisation) => organisation.id !== me);
  const modeA = input.settlement === "bank_confirmed";
  const modeB = input.settlement === "atomic_swap";
  const describe = (id: string, error: string | undefined, hint: boolean) =>
    ({
      "aria-invalid": error ? true : undefined,
      "aria-describedby": error ? `${id}-error` : hint ? `${id}-hint` : undefined,
    }) as const;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending) return;
    const result = validateListing(input, {
      pledged: title.pledged,
      holderKeyHash: title.holder.keyHash,
      now: Date.now(),
    });
    if (!result.ok) {
      setErrors(result.errors);
      const order: (keyof ListingInput)[] = [
        "settlement",
        "buyer",
        "buyerKey",
        "buyerBank",
        "price",
        "currency",
        "remittance",
        "expires",
      ];
      const first = order.find((name) => result.errors[name]);
      const target = first === "settlement" ? "listing-settlement-atomic_swap" : `listing-${first}`;
      document.getElementById(target)?.focus();
      return;
    }
    setFailure(null);

    const fingerprint = JSON.stringify(result.request);
    if (attempt.current?.fingerprint !== fingerprint)
      attempt.current = { fingerprint, key: crypto.randomUUID() };
    setSending(true);
    try {
      const started = await createListing(title.id, result.request, attempt.current.key);
      attempt.current = null;
      const listing = await getListing(started.listingId);
      queryClient.setQueryData(listingKey(listing.id), listing);
      void queryClient.invalidateQueries({ queryKey: EXPORTER_KEY });
      void queryClient.invalidateQueries({ queryKey: ["titles"] });
      setCreated(listing);
    } catch (error) {
      const explained = explainError(error);
      setFailure({ message: explained.message, detail: explained.detail, safe: explained.retry === "safe" });
    } finally {
      setSending(false);
    }
  }

  const now = Date.now();
  return (
    <TitlePanel id="listing-heading" heading="Listing">
      <form onSubmit={(event) => void submit(event)} noValidate className="grid max-w-3xl gap-6">
        {title.pledged ? (
          <Notice>
            <strong className="font-semibold">This title is pledged.</strong> Your lender has to approve the
            sale before the title is listed, and the lender is paid its share when the title is sold. Nothing
            goes on Cardano until the lender approves.
          </Notice>
        ) : null}

        <fieldset
          className="grid gap-3"
          aria-describedby={errors.settlement ? "listing-settlement-error" : undefined}
        >
          <legend className="mb-2 block text-sm font-medium text-ink">How the sale settles</legend>
          {(["atomic_swap", "bank_confirmed"] as const).map((option) => (
            <div key={option} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
              <input
                id={`listing-settlement-${option}`}
                type="radio"
                name="listing-settlement"
                value={option}
                checked={input.settlement === option}
                aria-describedby={`listing-settlement-${option}-hint`}
                onChange={() => {
                  // The price means something else in the other mode, so it does not carry over.
                  setInput((current) => ({ ...current, settlement: option, price: "" }));
                  setErrors({});
                }}
                className="mt-1 size-4 accent-(--color-accent)"
              />
              <label htmlFor={`listing-settlement-${option}`} className="font-medium text-ink">
                {MODE[option].label}
              </label>
              <p id={`listing-settlement-${option}-hint`} className="col-start-2 text-sm text-muted">
                {MODE[option].consequence}
              </p>
            </div>
          ))}
          {errors.settlement ? (
            <p id="listing-settlement-error" role="alert" className="text-sm font-medium text-refused">
              {errors.settlement}
            </p>
          ) : null}
        </fieldset>

        <Field
          id="listing-buyer"
          label="Buyer"
          error={errors.buyer}
          hint="Only this buyer can buy the title. Cardano shows the buyer as a key, not by name."
        >
          <Select
            id="listing-buyer"
            value={input.buyer}
            {...describe("listing-buyer", errors.buyer, true)}
            onChange={(event) => set("buyer", event.target.value)}
          >
            <option value="">Choose…</option>
            {candidates.map((organisation) => (
              <option key={organisation.id} value={organisation.id}>
                {organisation.name}
              </option>
            ))}
            <option value={BY_KEY}>A buyer not on this list (enter a key hash)</option>
          </Select>
        </Field>
        {input.buyer === BY_KEY ? (
          <Field
            id="listing-buyerKey"
            label="Buyer’s key hash"
            error={errors.buyerKey}
            hint="56 hexadecimal characters: the payment key hash the buyer gave you."
          >
            <Input
              id="listing-buyerKey"
              value={input.buyerKey}
              spellCheck={false}
              autoCapitalize="none"
              autoComplete="off"
              className="type-figures"
              {...describe("listing-buyerKey", errors.buyerKey, true)}
              onChange={(event) => set("buyerKey", event.target.value)}
            />
          </Field>
        ) : null}

        {modeA ? (
          <Field
            id="listing-buyerBank"
            label="Importer’s bank"
            error={errors.buyerBank}
            hint="The bank that confirms the buyer’s payment. Its member key is public on Cardano."
          >
            <Select
              id="listing-buyerBank"
              value={input.buyerBank}
              {...describe("listing-buyerBank", errors.buyerBank, true)}
              onChange={(event) => set("buyerBank", event.target.value)}
            >
              <option value="">Choose…</option>
              {banks.data.map((bank) => (
                <option key={bank.id} value={bank.id}>
                  {bankLabel(bank)}
                </option>
              ))}
            </Select>
          </Field>
        ) : null}

        {modeB ? (
          <>
            <Field
              id="listing-price"
              label="Price, in tUSD-D"
              error={errors.price}
              hint="Whole tUSD-D, the test stablecoin of this demonstration. It has no value."
            >
              <Input
                id="listing-price"
                value={input.price}
                inputMode="numeric"
                autoComplete="off"
                className="type-figures max-w-xs"
                {...describe("listing-price", errors.price, true)}
                onChange={(event) => set("price", event.target.value)}
              />
            </Field>
            <Notice>
              <strong className="font-semibold">This price will be public on Cardano.</strong> Anyone can read
              it, for as long as the chain exists.
              {title.pledged
                ? " The lender’s share of it is public too: your lender sets it when it approves."
                : null}
            </Notice>
          </>
        ) : null}

        {modeA && title.pledged ? (
          <Notice>
            <strong className="font-semibold">There is no price to enter here.</strong> Terms are agreed with
            your lender; its node sends only the terms hash. The platform never receives the price.
          </Notice>
        ) : null}

        {modeA && !title.pledged ? (
          <fieldset className="grid gap-5">
            <legend className="mb-3 block text-sm font-medium text-ink">Terms of the sale</legend>
            <Notice>
              <strong className="font-semibold">The platform operator will see these terms.</strong> The
              platform hashes them and puts only the hash on Cardano. Give the same terms to the buyer and its
              bank yourself: they need them to check the hash.
            </Notice>
            <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_10rem]">
              <Field id="listing-price" label="Price" error={errors.price} hint="Such as 48500.00">
                <Input
                  id="listing-price"
                  value={input.price}
                  inputMode="decimal"
                  autoComplete="off"
                  className="type-figures"
                  {...describe("listing-price", errors.price, true)}
                  onChange={(event) => set("price", event.target.value)}
                />
              </Field>
              <Field id="listing-currency" label="Currency" error={errors.currency}>
                <Select
                  id="listing-currency"
                  value={input.currency}
                  {...describe("listing-currency", errors.currency, false)}
                  onChange={(event) => set("currency", event.target.value)}
                >
                  {CURRENCIES.map((currency) => (
                    <option key={currency}>{currency}</option>
                  ))}
                </Select>
              </Field>
            </div>
            <Field
              id="listing-remittance"
              label="Remittance reference"
              error={errors.remittance}
              hint="The reference the buyer’s bank quotes with the payment. Do not enter a real account number in this demonstration."
            >
              <Input
                id="listing-remittance"
                value={input.remittance}
                maxLength={64}
                autoComplete="off"
                {...describe("listing-remittance", errors.remittance, true)}
                onChange={(event) => set("remittance", event.target.value)}
              />
            </Field>
          </fieldset>
        ) : null}

        <Field
          id="listing-expires"
          label="Offer expires"
          error={errors.expires}
          hint={
            title.pledged
              ? "In your own time zone. Leave at least 2 hours for your lender to approve. At most 30 days."
              : "In your own time zone. At most 30 days from now."
          }
        >
          <Input
            id="listing-expires"
            type="datetime-local"
            value={input.expires}
            min={toLocalInput(now + (title.pledged ? LENDER_LEAD_MS : 0))}
            className="max-w-xs"
            {...describe("listing-expires", errors.expires, true)}
            onChange={(event) => set("expires", event.target.value)}
          />
        </Field>

        {failure ? (
          <Notice tone="refused" role="alert" className="grid gap-1">
            <p>
              <strong className="font-semibold">The title was not listed.</strong> {failure.message}
            </p>
            {failure.detail ? <p className="text-sm">{failure.detail}</p> : null}
            {failure.safe ? <p className="text-sm">Sending again will not list the title twice.</p> : null}
          </Notice>
        ) : null}

        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" busy={sending}>
            {failure ? "Try again" : title.pledged ? "Propose the sale to your lender" : "List the title"}
          </Button>
          <Link href={titleHref(title.id)} className={buttonClass("ghost", "md")}>
            Cancel
          </Link>
        </div>
      </form>
    </TitlePanel>
  );
}
