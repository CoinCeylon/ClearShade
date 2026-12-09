/* How the console writes times, amounts and long identifiers. */

const dateTime = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const dateOnly = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

/** A date and time in UTC, so an officer in Colombo and one in Hamburg read the same words. */
export function formatDateTime(iso: string): string {
  return `${dateTime.format(new Date(iso))} UTC`;
}

/** A calendar date in UTC. */
export function formatDate(time: string | number): string {
  return dateOnly.format(new Date(time));
}

/** The start and end of a long hexadecimal ID. */
export function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`;
}

/**
 * A loan amount with its currency: "35,000.00 USD". The amount is a decimal as text and is grouped
 * as text, so it is never rounded by a floating-point number.
 */
export function formatAmount(value: string, currency: string): string {
  const [whole = "0", cents = "00"] = value.split(".");
  return `${whole.replace(/\B(?=(\d{3})+$)/g, ",")}.${cents} ${currency}`;
}

/**
 * Reads an amount as an officer types it ("35,000.5") and returns it the way the node takes it
 * ("35000.50"), or null when it is not an amount in figures.
 */
export function readAmount(text: string): string | null {
  const match = /^(\d{1,12})(?:\.(\d{1,2}))?$/.exec(text.replace(/[,\s]/g, ""));
  if (!match) return null;
  const whole = (match[1] ?? "").replace(/^0+(?=\d)/, "");
  return `${whole}.${(match[2] ?? "").padEnd(2, "0")}`;
}

/** An amount with two decimal places in its smallest unit, to compare and subtract exactly. */
export const minorUnits = (amount: string): bigint => BigInt(amount.replace(".", ""));

/** The reverse of `minorUnits`: 3500050 is "35000.50". */
export function fromMinorUnits(units: bigint): string {
  const text = units.toString().padStart(3, "0");
  return `${text.slice(0, -2)}.${text.slice(-2)}`;
}
