/**
 * The sanctions snapshot that rule R12 screens against, and the manifest that describes it (issue #59,
 * DESIGN §10.1 step 5). The snapshot script writes these files and the worker reads them, so both use
 * these schemas. Nothing is fetched at run time.
 */
import { z } from "zod";

import { Hex32 } from "./primitives.js";

/** A calendar date, `YYYY-MM-DD`. */
const IsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected a date as YYYY-MM-DD");

export const SanctionsSource = z.enum(["OFAC-SDN", "UN"]);
export type SanctionsSource = z.infer<typeof SanctionsSource>;

/** One listed party, with every name and alias the list gives for it. */
export const SanctionsEntry = z.strictObject({
  source: SanctionsSource,
  /** The list's own identifier for the entry. */
  id: z.string().min(1).max(64),
  kind: z.enum(["individual", "entity", "vessel"]),
  names: z.array(z.string().min(1).max(500)).min(1).max(500),
  /** The IMO ship number, when the list gives one: seven digits. */
  imo: z
    .string()
    .regex(/^\d{7}$/)
    .optional(),
});
export type SanctionsEntry = z.infer<typeof SanctionsEntry>;

export const SANCTIONS_SNAPSHOT_SCHEMA = "clearshade.sanctions-snapshot/v1";
export const SANCTIONS_MANIFEST_SCHEMA = "clearshade.sanctions-manifest/v1";

/** The normalised snapshot: `snapshot-<YYYY-MM-DD>.json`, usually gzipped. */
export const SanctionsSnapshot = z.strictObject({
  schema: z.literal(SANCTIONS_SNAPSHOT_SCHEMA),
  /** The date of the snapshot. */
  listsVersion: IsoDay,
  /** True for a made-up list used by tests and the demo. A report screened against it says so. */
  fictional: z.boolean(),
  entries: z.array(SanctionsEntry),
});
export type SanctionsSnapshot = z.infer<typeof SanctionsSnapshot>;

/** `manifest.json`: where the snapshot came from, and the hash that pins its file. */
export const SanctionsManifest = z.strictObject({
  schema: z.literal(SANCTIONS_MANIFEST_SCHEMA),
  listsVersion: IsoDay,
  /** The day the raw files were downloaded from the official sources. */
  retrievedAt: IsoDay,
  fictional: z.boolean(),
  snapshot: z.strictObject({
    /** File name beside the manifest. No folders: the snapshot is not read from anywhere else. */
    file: z.string().regex(/^snapshot-\d{4}-\d{2}-\d{2}\.json(\.gz)?$/),
    /** SHA-256 of the file as stored. */
    sha256: Hex32,
    entries: z.number().int().min(0),
  }),
  sources: z.array(
    z.strictObject({
      source: SanctionsSource,
      url: z.url(),
      files: z.array(z.strictObject({ name: z.string().min(1), sha256: Hex32 })).min(1),
    }),
  ),
  /** What the terms of use of each source say about bundling and redistribution, and who checked. */
  termsOfUse: z.string().min(1),
});
export type SanctionsManifest = z.infer<typeof SanctionsManifest>;
