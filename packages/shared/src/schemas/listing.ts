import { z } from "zod";

import { Amount, CurrencyCode, Hex32, KeyHash, PosixMs } from "./primitives.js";

const AtomicSwap = z.strictObject({
  mode: z.literal("atomic_swap"),
  buyer: KeyHash,
  expiresAt: PosixMs,
  /** tUSD-D base units. */
  price: Amount.min(1),
  lenderAmount: Amount,
});

const BankConfirmed = z.strictObject({
  mode: z.literal("bank_confirmed"),
  buyer: KeyHash,
  expiresAt: PosixMs,
  buyerBank: KeyHash,
  termsHash: Hex32,
});

/** Sale terms of a listing, as they appear on chain (DESIGN §5.4 SaleTerms). */
export const ListingTerms = z
  .discriminatedUnion("mode", [AtomicSwap, BankConfirmed])
  .superRefine((terms, ctx) => {
    if (terms.mode === "atomic_swap" && terms.lenderAmount > terms.price) {
      ctx.addIssue({ code: "custom", path: ["lenderAmount"], message: "lenderAmount must not exceed price" });
    }
  });
export type ListingTerms = z.infer<typeof ListingTerms>;

/**
 * Mode A terms: the preimage of `terms_hash` (DESIGN §5.4). The lender's node, the importer's bank node
 * and the exporter portal must all hash exactly this object, with these snake_case keys.
 */
export const ModeATerms = z
  .strictObject({
    /** Minor units of `currency`. */
    price: Amount.min(1),
    lender_amount: Amount,
    currency: CurrencyCode,
    remittance_account: z.string().min(1).max(64),
  })
  .superRefine((terms, ctx) => {
    if (terms.lender_amount > terms.price) {
      ctx.addIssue({
        code: "custom",
        path: ["lender_amount"],
        message: "lender_amount must not exceed price",
      });
    }
  });
export type ModeATerms = z.infer<typeof ModeATerms>;
