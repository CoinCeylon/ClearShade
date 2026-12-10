/**
 * Loading the sanctions snapshot (issue #59). The snapshot is a file on this machine, named by
 * configuration and pinned by the hash in its manifest. Nothing is downloaded, and no name leaves the
 * machine: screening reads only the list this file gives.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

import { hex, SanctionsManifest, SanctionsSnapshot, sha256 } from "@clearshade/shared";

import { buildSanctionsList, DEFAULT_MATCH_THRESHOLD, type SanctionsList } from "./match.js";

/** The setting that names the manifest file. Unset means no list: R12 then says "not screened". */
export const SANCTIONS_MANIFEST_ENV = "SANCTIONS_MANIFEST_FILE";
export const SANCTIONS_THRESHOLD_ENV = "SANCTIONS_MATCH_THRESHOLD";

const MAX_MANIFEST_BYTES = 1_000_000;
const MAX_SNAPSHOT_FILE_BYTES = 64_000_000;
const MAX_SNAPSHOT_BYTES = 256_000_000;
const STALE_AFTER_DAYS = 30;
const DAY_MS = 86_400_000;

export class SanctionsSnapshotError extends Error {
  override readonly name = "SanctionsSnapshotError";
}

/**
 * Builds the list from the text of a manifest and the bytes of the snapshot file it names. Refuses a
 * snapshot whose SHA-256 is not the manifest's, or whose version, entry count or "fictional" mark
 * differs from the manifest's: a list is used whole and as described, or not at all.
 */
export function parseSanctionsList(
  manifestText: string,
  snapshotFile: Uint8Array,
  options: { threshold?: number } = {},
): SanctionsList {
  let manifestValue: unknown;
  try {
    manifestValue = JSON.parse(manifestText);
  } catch {
    throw new SanctionsSnapshotError("the sanctions manifest is not JSON");
  }
  const manifest = SanctionsManifest.safeParse(manifestValue);
  if (!manifest.success)
    throw new SanctionsSnapshotError("the sanctions manifest is not in the expected form");

  if (hex(sha256(snapshotFile)) !== manifest.data.snapshot.sha256)
    throw new SanctionsSnapshotError(
      "the sanctions snapshot is not the file its manifest describes (SHA-256)",
    );

  let text: string;
  try {
    const bytes = manifest.data.snapshot.file.endsWith(".gz")
      ? gunzipSync(snapshotFile, { maxOutputLength: MAX_SNAPSHOT_BYTES })
      : snapshotFile;
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SanctionsSnapshotError("the sanctions snapshot cannot be read as (gzipped) UTF-8 text");
  }
  let snapshotValue: unknown;
  try {
    snapshotValue = JSON.parse(text);
  } catch {
    throw new SanctionsSnapshotError("the sanctions snapshot is not JSON");
  }
  const snapshot = SanctionsSnapshot.safeParse(snapshotValue);
  if (!snapshot.success)
    throw new SanctionsSnapshotError("the sanctions snapshot is not in the expected form");

  if (
    snapshot.data.listsVersion !== manifest.data.listsVersion ||
    snapshot.data.fictional !== manifest.data.fictional ||
    snapshot.data.entries.length !== manifest.data.snapshot.entries
  )
    throw new SanctionsSnapshotError("the sanctions snapshot and its manifest disagree");
  if (snapshot.data.entries.length === 0) throw new SanctionsSnapshotError("the sanctions snapshot is empty");

  return buildSanctionsList(snapshot.data, options);
}

/** Reads the manifest and the snapshot file beside it. */
export function loadSanctionsList(manifestFile: string, options: { threshold?: number } = {}): SanctionsList {
  if (statSync(manifestFile).size > MAX_MANIFEST_BYTES)
    throw new SanctionsSnapshotError("the sanctions manifest is too large");
  const manifestText = readFileSync(manifestFile, "utf8");
  let name: unknown;
  try {
    name = (JSON.parse(manifestText) as { snapshot?: { file?: unknown } }).snapshot?.file;
  } catch {
    throw new SanctionsSnapshotError("the sanctions manifest is not JSON");
  }
  // The same pattern as the manifest schema: a plain file name, so nothing outside the folder is read.
  if (typeof name !== "string" || !/^snapshot-\d{4}-\d{2}-\d{2}\.json(\.gz)?$/.test(name))
    throw new SanctionsSnapshotError("the sanctions manifest is not in the expected form");
  const snapshotFile = join(dirname(manifestFile), name);
  if (statSync(snapshotFile).size > MAX_SNAPSHOT_FILE_BYTES)
    throw new SanctionsSnapshotError("the sanctions snapshot is too large");
  return parseSanctionsList(manifestText, readFileSync(snapshotFile), options);
}

/** The match threshold from configuration: a number from 0.5 to 1, default 0.92. */
export function parseMatchThreshold(value: string | undefined): number {
  if (value === undefined || value === "") return DEFAULT_MATCH_THRESHOLD;
  if (!/^(0\.\d{1,6}|1(\.0{1,6})?)$/.test(value))
    throw new SanctionsSnapshotError(
      `${SANCTIONS_THRESHOLD_ENV} must be a number from 0.5 to 1, such as 0.92`,
    );
  const threshold = Number(value);
  if (threshold < 0.5)
    throw new SanctionsSnapshotError(
      `${SANCTIONS_THRESHOLD_ENV} must be a number from 0.5 to 1, such as 0.92`,
    );
  return threshold;
}

/**
 * The list named by configuration, or null when none is configured. A configured list that cannot be
 * loaded is an error, not "no list": the worker must not start screening against nothing by mistake.
 */
export function sanctionsListFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): SanctionsList | null {
  const threshold = parseMatchThreshold(env[SANCTIONS_THRESHOLD_ENV]);
  const manifestFile = env[SANCTIONS_MANIFEST_ENV];
  if (manifestFile === undefined || manifestFile === "") return null;
  return loadSanctionsList(manifestFile, { threshold });
}

export type SnapshotStaleAlert = {
  level: "warn";
  alert: "sanctions-snapshot-stale";
  listsVersion: string;
  ageDays: number;
};

/** The alert to log when the snapshot is more than 30 days old on the UTC date of `now`; otherwise null. */
export function snapshotStaleAlert(
  list: Pick<SanctionsList, "listsVersion" | "snapshotDate">,
  now: Date,
): SnapshotStaleAlert | null {
  const taken = Date.parse(`${list.snapshotDate}T00:00:00Z`);
  const today = Math.floor(now.getTime() / DAY_MS);
  if (!Number.isFinite(taken) || !Number.isFinite(today))
    throw new RangeError("snapshotStaleAlert: not a date");
  const ageDays = today - taken / DAY_MS;
  return ageDays > STALE_AFTER_DAYS
    ? { level: "warn", alert: "sanctions-snapshot-stale", listsVersion: list.listsVersion, ageDays }
    : null;
}
