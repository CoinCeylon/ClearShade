/*
 * The carrier simulator's settings, read from the environment (`simulators/.env`, which git ignores)
 * and checked before anything is sent. A setting that is missing or wrong stops the run with one
 * line that names it. The API key is never printed, logged or put in an error.
 */
import { z } from "zod";

const httpUrl = (name: string) =>
  z
    .string({ error: `${name} is not set` })
    .refine((value) => {
      if (!URL.canParse(value)) return false;
      const url = new URL(value);
      return (
        (url.protocol === "https:" || url.protocol === "http:") && url.username === "" && url.password === ""
      );
    }, `${name} must be an http or https URL, with no credentials in it`)
    .transform((value) => value.replace(/\/+$/, ""));

const Settings = z.object({
  /** The platform API: `http://localhost:4000` on a developer's machine. */
  SIM_API_URL: httpUrl("SIM_API_URL"),
  /** The carrier's API key, as the seed printed it once. Test networks only: every key starts `cs_test_`. */
  SIM_CARRIER_API_KEY: z
    .string({ error: "SIM_CARRIER_API_KEY is not set" })
    .regex(
      // The platform's own format (apps/api/src/auth/api-keys.ts): `cs_test_` and 32 bytes in base64url.
      /^cs_test_[A-Za-z0-9_-]{43}$/,
      "SIM_CARRIER_API_KEY is not an API key of this platform (cs_test_…)",
    )
    .refine(
      (value) => new Set(value.slice("cs_test_".length)).size >= 6,
      "SIM_CARRIER_API_KEY is the placeholder: paste the key the seed printed",
    ),
  /** Where a transaction can be looked at: `https://preprod.cardanoscan.io`. */
  CARDANO_EXPLORER_URL: httpUrl("CARDANO_EXPLORER_URL"),
  /** The exporter organisation a bill is issued to, when the bill does not name one. */
  SIM_HOLDER_ORGANISATION_ID: z
    .uuid("SIM_HOLDER_ORGANISATION_ID must be an organisation ID (a UUID)")
    .optional(),
});

export type CarrierConfig = {
  apiUrl: string;
  apiKey: string;
  explorerUrl: string;
  holderOrganisationId: string | undefined;
};

/** A setting is missing or wrong. The message names settings and never holds a value. */
export class CarrierConfigError extends Error {
  override readonly name = "CarrierConfigError";
}

export function loadCarrierConfig(env: Readonly<Record<string, string | undefined>>): CarrierConfig {
  const given = Object.fromEntries(
    Object.keys(Settings.shape)
      .map((name) => [name, env[name]?.trim()] as const)
      .filter(([, value]) => value !== undefined && value !== ""),
  );
  const parsed = Settings.safeParse(given);
  if (!parsed.success)
    // zod's messages here are the fixed texts above: none repeats what was given.
    throw new CarrierConfigError([...new Set(parsed.error.issues.map((issue) => issue.message))].join("; "));
  return {
    apiUrl: parsed.data.SIM_API_URL,
    apiKey: parsed.data.SIM_CARRIER_API_KEY,
    explorerUrl: parsed.data.CARDANO_EXPLORER_URL,
    holderOrganisationId: parsed.data.SIM_HOLDER_ORGANISATION_ID,
  };
}
