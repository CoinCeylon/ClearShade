import { z } from "zod";

/*
 * Public configuration. Every NEXT_PUBLIC_* value is compiled into the JavaScript sent to every
 * browser, so nothing secret may ever be added here (no Blockfrost project ID, no API keys).
 *
 * A value that is set but wrong stops the build with the variable's name. A value that is not set
 * falls back to the local-development default below, so a fresh clone builds without an env file.
 */

const txTemplate = z.url().refine((value) => value.includes("{hash}"), "must contain {hash}");

const Env = z.object({
  /**
   * Origin and base path of the platform API, for example http://127.0.0.1:4000.
   * Unset means the API is not connected: the app then answers the session calls itself with demo
   * users (app/mock-api). Remove that stand-in when the API's sign-in (#15) is merged.
   */
  NEXT_PUBLIC_API_URL: z.url().optional(),
  NEXT_PUBLIC_APP_URL: z.url().default("http://localhost:3000"),
  NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE: txTemplate.default(
    "https://preprod.cardanoscan.io/transaction/{hash}",
  ),
  // The host is the Preview explorer named in the Midnight docs. The path after it still has to be
  // checked against a real Preview transaction (first needed by the transaction stepper, #35).
  NEXT_PUBLIC_MIDNIGHT_TX_URL_TEMPLATE: txTemplate.default(
    "https://preview.midnightexplorer.com/transactions/{hash}",
  ),
  /**
   * The AI checker's Ed25519 public key, 32 bytes in hexadecimal, shown on the verify page so anyone
   * can check a report's signature (published by #42). A public key: safe to ship. Unset means the
   * key is not shown.
   */
  NEXT_PUBLIC_CHECKER_PUBLIC_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, "must be 64 hexadecimal characters")
    .optional(),
});

export type PublicConfig = {
  apiUrl: string;
  /** True while the app answers its own session calls because no API URL is configured. */
  standIn: boolean;
  appUrl: string;
  cardanoTxUrl: (hash: string) => string;
  midnightTxUrl: (hash: string) => string;
  /** The same two explorer addresses as templates with `{hash}`, for the shared `TxProgress`. */
  cardanoTxUrlTemplate: string;
  midnightTxUrlTemplate: string;
  /** The AI checker's public key in lower-case hexadecimal, or null when it is not published yet. */
  checkerPublicKey: string | null;
};

export function parsePublicConfig(env: Record<string, string | undefined>): PublicConfig {
  // An empty string in an env file means "not set".
  const cleaned = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value !== ""),
  );
  const parsed = Env.safeParse(cleaned);
  if (!parsed.success) {
    // Names and reasons only: values are never printed.
    const problems = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid public configuration. ${problems}`);
  }
  const value = parsed.data;
  const strip = (url: string) => url.replace(/\/+$/, "");
  return {
    apiUrl: value.NEXT_PUBLIC_API_URL ? strip(value.NEXT_PUBLIC_API_URL) : "/mock-api",
    standIn: value.NEXT_PUBLIC_API_URL === undefined,
    appUrl: strip(value.NEXT_PUBLIC_APP_URL),
    cardanoTxUrl: (hash) =>
      value.NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE.replace("{hash}", encodeURIComponent(hash)),
    midnightTxUrl: (hash) =>
      value.NEXT_PUBLIC_MIDNIGHT_TX_URL_TEMPLATE.replace("{hash}", encodeURIComponent(hash)),
    cardanoTxUrlTemplate: value.NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE,
    midnightTxUrlTemplate: value.NEXT_PUBLIC_MIDNIGHT_TX_URL_TEMPLATE,
    checkerPublicKey: value.NEXT_PUBLIC_CHECKER_PUBLIC_KEY?.toLowerCase() ?? null,
  };
}

// Next.js replaces each `process.env.NEXT_PUBLIC_*` expression at build time, so every name has to
// be written out in full here; `process.env[name]` would be empty in the browser.
export const config = parsePublicConfig({
  NEXT_PUBLIC_API_URL: process.env.NEXT_PUBLIC_API_URL,
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
  NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE: process.env.NEXT_PUBLIC_CARDANO_TX_URL_TEMPLATE,
  NEXT_PUBLIC_MIDNIGHT_TX_URL_TEMPLATE: process.env.NEXT_PUBLIC_MIDNIGHT_TX_URL_TEMPLATE,
  NEXT_PUBLIC_CHECKER_PUBLIC_KEY: process.env.NEXT_PUBLIC_CHECKER_PUBLIC_KEY,
});
