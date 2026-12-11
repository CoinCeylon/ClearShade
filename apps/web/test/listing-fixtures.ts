import { BANK_C } from "./check-fixtures";
import { IMPORTER, NEW_HOLDER_KEY, TITLE_ID } from "./title-fixtures";

/* A sale as the API reports it, for the exporter's tests. Everything here is fictional. */

export const LISTING_ID = "5e7e0d1b-00e1-4000-8000-000000000001";
export const TERMS_HASH = `7e${"45".repeat(31)}`;

/** `GET /v1/listings/{id}`: an open atomic swap unless told otherwise. */
export function listing(overrides: Record<string, unknown> = {}) {
  return {
    id: LISTING_ID,
    titleId: TITLE_ID,
    blNumber: "SOLU2612040017",
    settlement: "atomic_swap",
    status: "open",
    pledged: false,
    buyer: { name: IMPORTER.name, keyHash: NEW_HOLDER_KEY },
    price: "48500",
    createdAt: "2026-12-06T09:00:00.000Z",
    expiresAt: "2026-12-20T09:00:00.000Z",
    ...overrides,
  };
}

/** The same sale settled through the banks: no price, only the hash of the terms. */
export const bankConfirmed = (overrides: Record<string, unknown> = {}) =>
  listing({
    settlement: "bank_confirmed",
    price: undefined,
    termsHash: TERMS_HASH,
    buyerBank: { id: BANK_C.id, name: "Bank C (Hamburg)" },
    ...overrides,
  });
