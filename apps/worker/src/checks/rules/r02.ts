import {
  formatMoney,
  formatPercent,
  minorUnits,
  normaliseCurrency,
  parsePercent,
  withinTolerance,
} from "../normalise.js";
import {
  conclude,
  fail,
  field,
  notGrounded,
  pass,
  readAll,
  readRef,
  review,
  unreadable,
  type Part,
} from "./support.js";
import type { Rule, RuleContext } from "./types.js";

const INVOICE_CURRENCY = field("invoice", "currency");
const INVOICE_AMOUNT = field("invoice", "totalAmount");
const LC_CURRENCY = field("lc_terms", "currency");
const LC_AMOUNT = field("lc_terms", "amount");
const TOLERANCE = field("lc_terms", "amountTolerancePercent");
const ABOUT = field("lc_terms", "aboutWording");

function decide(ctx: RuleContext): Part {
  // Currencies first: two grounded currencies that differ fail whatever the amounts are.
  const currencies = readAll(ctx, [INVOICE_CURRENCY, LC_CURRENCY]);
  if (!currencies.ok) return currencies.part;
  const invoiceCurrency = normaliseCurrency(currencies.fields[0].value);
  if (invoiceCurrency === undefined) return unreadable(INVOICE_CURRENCY, "a three-letter currency code");
  const lcCurrency = normaliseCurrency(currencies.fields[1].value);
  if (lcCurrency === undefined) return unreadable(LC_CURRENCY, "a three-letter currency code");
  if (invoiceCurrency !== lcCurrency)
    return fail(`The invoice is in ${invoiceCurrency} and the LC in ${lcCurrency}`);

  const amounts = readAll(ctx, [INVOICE_AMOUNT, LC_AMOUNT]);
  if (!amounts.ok) return amounts.part;
  const invoice = minorUnits(amounts.fields[0].value, invoiceCurrency);
  if (invoice === undefined)
    return unreadable(INVOICE_AMOUNT, `a plain decimal amount in ${invoiceCurrency}`);
  const limit = minorUnits(amounts.fields[1].value, lcCurrency);
  if (limit === undefined) return unreadable(LC_AMOUNT, `a plain decimal amount in ${lcCurrency}`);

  const invoiceText = formatMoney(invoice, invoiceCurrency);
  const limitText = formatMoney(limit, lcCurrency);
  // Within the stated amount: no tolerance is needed, so none is read.
  if (invoice <= limit) return pass(`Invoice ${invoiceText} is within the LC amount ${limitText}`);

  const over = `Invoice ${invoiceText} exceeds the LC amount ${limitText}`;
  const tolerance = readRef(ctx, TOLERANCE);
  if (tolerance.state === "ungrounded") return review(`${over}. ${notGrounded([TOLERANCE]).note}`);
  if (tolerance.state === "grounded") {
    const percent = parsePercent(tolerance.value);
    if (percent === undefined)
      return review(`${over}. ${unreadable(TOLERANCE, "a percentage from 0 to 100").note}`);
    const stated = `the stated tolerance of ${formatPercent(percent)}%`;
    return withinTolerance(invoice, limit, percent)
      ? pass(`Invoice ${invoiceText} is within the LC amount ${limitText} plus ${stated}`)
      : fail(`${over} plus ${stated}`);
  }

  // No percentage is stated. "About" wording leaves the allowance to a person (UCP 600 art. 30(a)).
  const about = readRef(ctx, ABOUT);
  if (about.state === "grounded")
    return review(`${over}, and the LC says "about" or "approximately" without a percentage`);
  if (about.state === "ungrounded") return review(`${over}. ${notGrounded([ABOUT]).note}`);
  return fail(over);
}

/**
 * R02 (UCP 600 art. 18(b), 30): same currency, and the invoice amount is at most the LC amount times
 * (1 + tolerance). The tolerance is the percentage the LC states, and 0 if it states none. Integer minor
 * units throughout.
 */
export const r02: Rule = (ctx) => {
  const part = decide(ctx);
  return conclude("R02", [part], part.note);
};
