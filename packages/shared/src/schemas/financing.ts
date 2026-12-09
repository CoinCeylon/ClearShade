import { z } from "zod";

import { BlNumber, Hex32, KeyHash, TitleId } from "./primitives.js";

/** What the exporter sends to ask one bank for finance. Deliberately no amount, tenor or rate. */
export const FinancingRequestCreate = z.strictObject({
  titleId: TitleId,
  bankOrganisationId: z.uuid(),
  checkId: z.uuid(),
  /** The exporter agrees to share the report and the bill-number salt with this bank only. */
  consent: z.literal(true),
});
export type FinancingRequestCreate = z.infer<typeof FinancingRequestCreate>;

/** What the chosen bank node receives. Still no amounts: the loan terms live only in the bank node. */
export const FinancingRequestShared = z.strictObject({
  id: z.uuid(),
  titleId: TitleId,
  checkId: z.uuid(),
  reportHash: Hex32,
  blNumber: BlNumber,
  blSalt: Hex32,
  holderKeyHash: KeyHash,
  createdAt: z.iso.datetime(),
});
export type FinancingRequestShared = z.infer<typeof FinancingRequestShared>;
