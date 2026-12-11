import { z } from "zod";

import { Hash, Time, TX_STATUSES } from "./financing.js";

/* Where one Cardano transaction of the bank node has got to, as the node reports it. */

/** Who can be asked to sign a title transaction. */
export const SIGNERS = ["importer_bank", "holder", "lender"] as const;
export type Signer = (typeof SIGNERS)[number];

export const TxStateSchema = z.object({
  status: z.enum(TX_STATUSES),
  txHash: Hash.nullable(),
  /** Who has to sign, and who has. */
  signatures: z
    .array(z.object({ signer: z.enum(SIGNERS), done: z.boolean() }))
    .max(SIGNERS.length)
    .optional(),
  confirmations: z.object({ have: z.number().int().min(0), need: z.number().int().min(1) }).optional(),
  validTo: Time.optional(),
  /** What the Cardano node said when it refused the transaction. Shown as plain text. */
  nodeMessage: z.string().max(600).optional(),
});
export type TxState = z.infer<typeof TxStateSchema>;

/** True while a transaction can still change by itself, so the page should keep asking. */
export const isTxMoving = (tx: TxState | null | undefined): boolean =>
  tx != null && (tx.status === "built" || tx.status === "signed" || tx.status === "submitted");
