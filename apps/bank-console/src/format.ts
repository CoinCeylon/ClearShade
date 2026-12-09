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
