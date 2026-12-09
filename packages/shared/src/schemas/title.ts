import { z } from "zod";

import { BlNumber, ContainerNumber, Party, UnLocode } from "./primitives.js";

/** POST /v1/titles body (carrier). The B/L PDF travels as a multipart file, not in this schema. */
export const TitleIssueRequest = z.strictObject({
  blNumber: BlNumber,
  vessel: z.strictObject({
    name: z.string().min(1).max(100),
    imo: z
      .string()
      .regex(/^\d{7}$/, "expected a 7-digit IMO number")
      .optional(),
  }),
  voyage: z.string().min(1).max(20),
  portOfLoading: UnLocode,
  portOfDischarge: UnLocode,
  shipper: Party,
  consignee: Party,
  notifyParty: Party.optional(),
  containers: z.array(ContainerNumber).min(1).max(100),
  shippedOnBoardDate: z.iso.date(),
  holderOrganisationId: z.uuid(),
});
export type TitleIssueRequest = z.infer<typeof TitleIssueRequest>;
