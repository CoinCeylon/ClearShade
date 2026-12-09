import { TUSD_D_DECIMALS } from "./api/listings";

/* How the portals write times, amounts and long identifiers. */

const dateTime = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});
const dateOnly = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

/** A date and time in UTC, so every party to a trade reads the same words. */
export function formatDateTime(iso: string): string {
  return `${dateTime.format(new Date(iso))} UTC`;
}

/** A calendar date, such as the day the goods were shipped on board. */
export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateOnly.format(date);
}

/** The start and end of a long hexadecimal ID. Use it only beside a way to copy the whole value. */
export function shortId(id: string): string {
  return id.length <= 16 ? id : `${id.slice(0, 8)}…${id.slice(-6)}`;
}

/** A file's size as people read it: "812 bytes", "48.2 KB", "3.4 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const grouped = (digits: string) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** An amount of tUSD-D base units as people read it: "48,500 tUSD-D". */
export function formatTusd(baseUnits: string): string {
  const padded = baseUnits.padStart(TUSD_D_DECIMALS + 1, "0");
  const whole = grouped(padded.slice(0, padded.length - TUSD_D_DECIMALS));
  const fraction = TUSD_D_DECIMALS ? `.${padded.slice(-TUSD_D_DECIMALS)}` : "";
  return `${whole}${fraction} tUSD-D`;
}

/** Lovelace as ADA, to the last lovelace that is not zero and never fewer than two decimals: "1,204.50 ADA". */
export function formatAda(lovelace: string): string {
  const padded = lovelace.padStart(7, "0");
  const fraction = padded.slice(-6).replace(/0{1,4}$/, "");
  return `${grouped(padded.slice(0, -6))}.${fraction} ADA`;
}

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

/**
 * How long is left, in its two largest units: "4 days 3 hours", "12 minutes 5 seconds". Null once
 * nothing is left.
 */
export function timeLeft(milliseconds: number): string | null {
  if (!(milliseconds > 0)) return null;
  const seconds = Math.floor(milliseconds / 1000);
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return hours > 0 ? `${plural(days, "day")} ${plural(hours, "hour")}` : plural(days, "day");
  if (hours > 0)
    return minutes > 0 ? `${plural(hours, "hour")} ${plural(minutes, "minute")}` : plural(hours, "hour");
  if (minutes > 0) return `${plural(minutes, "minute")} ${plural(seconds % 60, "second")}`;
  return seconds > 0 ? plural(seconds, "second") : "less than a second";
}
