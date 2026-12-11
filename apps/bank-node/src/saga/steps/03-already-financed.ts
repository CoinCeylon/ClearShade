/*
 * Step 3, already financed? (DESIGN §7.1 step 3)
 *
 * The shipment's key is computed here, in the bank, from the consortium's pepper, the carrier's
 * registry code and the bill number, and looked up on Midnight. A live claim means a member
 * bank has financed this shipment: the case is refused with that sentence and never more. Who,
 * when and how much are on no chain, and the reader could not tell them if it wanted to.
 */
import type { FinancingDeclineReason } from "@clearshade/shared";

import { loadCase, shipmentKeyOf } from "../cases.js";
import type { SagaDeps, Step, Transition } from "../types.js";

export const ALREADY_FINANCED = "Already financed by a member bank";

/** Tells the platform the request is declined, with a code only. Best effort: never throws. */
export async function declineAtPlatform(
  deps: Pick<SagaDeps, "platform" | "log">,
  saga: { id: string; financingRequestId: string | null; data: { source: string } },
  reasonCode: FinancingDeclineReason,
): Promise<void> {
  if (saga.data.source !== "platform" || saga.financingRequestId === null) return;
  try {
    await deps.platform.declineFinancingRequest(saga.financingRequestId, reasonCode, `${saga.id}:decline`);
  } catch {
    deps.log.warn({ sagaId: saga.id }, "the platform could not be told that the request is declined");
  }
}

export const checkNotFinanced: Step = async (deps, saga): Promise<Transition> => {
  const { carrierCode } = saga.data;
  if (carrierCode === undefined) return { to: "alert", reason: "case_has_no_carrier_code" };
  const request = await loadCase(deps.db, saga);

  const key = shipmentKeyOf(deps, carrierCode, request.blNumber);
  const check = await deps.midnight.reader.checkShipment(key);
  if (check.financed) {
    await declineAtPlatform(deps, saga, "already_financed");
    return { to: "refuse", code: "already_financed", detail: { message: ALREADY_FINANCED } };
  }
  return { to: "step", step: 4, state: "awaiting_approval" };
};
