import type { ListingCreate, Settlement } from "@/lib/api/listings";
import { TUSD_D_DECIMALS } from "@/lib/api/listings";
import { KEY_HASH } from "@/lib/api/titles";

/*
 * The checks the listing form makes before anything is sent. They mirror the title validator's
 * `List` rules and the API's (DESIGN §5.4, issue #43): the buyer is not the holder, the price is
 * above 0, and the offer ends in the future. The API and the validator check again.
 */

/** The buyer picker's choice for "a key that is not on the list". */
export const BY_KEY = "key";

export const MAX_LISTING_DAYS = 30;
/** The least time an offer must run: long enough to be listed and bought. */
export const MIN_LEAD_MS = 30 * 60_000;
/** A pledged title's lender has to approve first, so its offer must leave time for that. */
export const LENDER_LEAD_MS = 2 * 3_600_000;

/** Currencies a Mode A price can be given in. Each has two decimals. */
export const CURRENCIES = ["USD", "EUR", "GBP"] as const;

export type ListingInput = {
  settlement: Settlement | "";
  /** An organisation's ID, `BY_KEY`, or empty. */
  buyer: string;
  buyerKey: string;
  /** Mode B: whole tUSD-D. Mode A, unpledged: an amount with up to two decimals. */
  price: string;
  currency: string;
  remittance: string;
  buyerBank: string;
  /** The value of a `datetime-local` input, in the user's own time zone. */
  expires: string;
};

export const EMPTY_LISTING: ListingInput = {
  settlement: "",
  buyer: "",
  buyerKey: "",
  price: "",
  currency: "USD",
  remittance: "",
  buyerBank: "",
  expires: "",
};

export type ListingContext = {
  pledged: boolean;
  /** The key that holds the title now. */
  holderKeyHash: string | undefined;
  now: number;
};

export type ListingErrors = Partial<Record<keyof ListingInput, string>>;

const digits = (text: string) => text.replace(/[\s,]/g, "");

/** An amount such as "48,500.00" in minor units, or null when it is not an amount above 0. */
export function minorUnits(text: string): number | null {
  const match = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(digits(text));
  if (!match) return null;
  const value = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return value > 0 ? value : null;
}

export function validateListing(
  input: ListingInput,
  context: ListingContext,
): { ok: true; request: ListingCreate } | { ok: false; errors: ListingErrors } {
  const errors: ListingErrors = {};
  if (!input.settlement) errors.settlement = "Choose how the sale settles";

  const buyerKey = input.buyerKey.trim().toLowerCase();
  if (!input.buyer) errors.buyer = "Choose the buyer";
  else if (input.buyer === BY_KEY) {
    if (!KEY_HASH.test(buyerKey))
      errors.buyerKey = "Enter the key hash as 56 hexadecimal characters (0 to 9 and a to f)";
    // The title contract refuses a sale to the key that already holds the title.
    else if (buyerKey === context.holderKeyHash)
      errors.buyerKey = "This key already holds the title. Enter the buyer’s key.";
  }

  const expiresAt = new Date(input.expires).getTime();
  const lead = context.pledged ? LENDER_LEAD_MS : MIN_LEAD_MS;
  if (!input.expires || Number.isNaN(expiresAt)) errors.expires = "Enter when the offer expires";
  else if (expiresAt <= context.now) errors.expires = "The offer must expire in the future";
  else if (expiresAt < context.now + lead)
    errors.expires = context.pledged
      ? "Leave at least 2 hours: your lender has to approve before the title can be listed"
      : "Leave at least 30 minutes for the title to be listed and bought";
  else if (expiresAt > context.now + MAX_LISTING_DAYS * 86_400_000)
    errors.expires = `The offer can run for at most ${MAX_LISTING_DAYS} days`;

  const price = digits(input.price);
  const terms = input.settlement === "bank_confirmed" && !context.pledged;
  let termsPrice: number | null = null;
  if (input.settlement === "atomic_swap") {
    if (!/^[1-9]\d{0,17}$/.test(price)) errors.price = "Enter the price in whole tUSD-D, above 0";
  } else if (input.settlement === "bank_confirmed") {
    if (!input.buyerBank) errors.buyerBank = "Choose the buyer’s bank";
    if (terms) {
      termsPrice = minorUnits(input.price);
      if (termsPrice === null) errors.price = "Enter the price as an amount above 0, such as 48500.00";
      if (!(CURRENCIES as readonly string[]).includes(input.currency))
        errors.currency = "Choose the currency";
      const remittance = input.remittance.trim();
      if (!remittance) errors.remittance = "Enter the remittance reference";
      else if (remittance.length > 64) errors.remittance = "Use at most 64 characters";
    }
  }

  if (Object.keys(errors).length || !input.settlement) return { ok: false, errors };

  const buyer = input.buyer === BY_KEY ? { buyerKeyHash: buyerKey } : { buyerOrganisationId: input.buyer };
  if (input.settlement === "atomic_swap") {
    return {
      ok: true,
      request: {
        ...buyer,
        settlement: "atomic_swap",
        price: `${price}${"0".repeat(TUSD_D_DECIMALS)}`,
        expiresAt,
      },
    };
  }
  return {
    ok: true,
    request: {
      ...buyer,
      settlement: "bank_confirmed",
      buyerBankOrganisationId: input.buyerBank,
      expiresAt,
      // A pledged title's terms are agreed with its lender and never pass through the platform.
      ...(terms && termsPrice !== null
        ? {
            terms: {
              price: termsPrice,
              lender_amount: 0 as const,
              currency: input.currency,
              remittance_account: input.remittance.trim(),
            },
          }
        : {}),
    },
  };
}

/** A date as a `datetime-local` input writes it, in the user's own time zone. */
export function toLocalInput(at: number): string {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}T${two(date.getHours())}:${two(date.getMinutes())}`;
}
