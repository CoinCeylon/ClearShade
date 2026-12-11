/*
 * Step 2, verify independently (DESIGN §7.1 step 2; §7.4).
 *
 * The bank checks the case against the chain itself, never against what the platform says:
 *
 *   - the title is found by its policy token, at the title script's address, with a datum the
 *     bank can read; it is Active; its carrier is in the registry (found by its auth NFT); its
 *     holder is the requester; its bill commitment opens with the shared salt and bill number;
 *   - the AI report is the one that was signed: its canonical text hashes to the shared hash,
 *     and the signature verifies against the checker key this bank was configured with.
 *
 * A case from the bank's own loan system has no title of its own (#65). If the platform knows a
 * title for the bill, the carrier is checked against it; if not, the bank's own examination
 * vouches for the bill, and the case goes on as "no_title".
 */
import {
  blCommitment,
  bytesEqual,
  fromHex,
  hex,
  normaliseBlNumber,
  verifyCheckReport,
} from "@clearshade/shared";

import { PlatformProblem, SeveralTitlesForBill } from "../../platform/client.js";
import { loadCase, type InboxCase } from "../cases.js";
import type { SagaData, SagaDeps, Step, Transition } from "../types.js";

const refuse = (code: string): Transition => ({ to: "refuse", code });

/** The report's verified hash, or the code it is refused for. */
function reportVerdict(
  request: InboxCase,
  titleId: string,
  checkerPublicKey: string,
): { hash: string } | { code: string } {
  if (request.report === null || request.reportHash === null || request.reportSignature === null)
    return { code: "report_missing" };
  const canonical = (request.report as { canonical?: unknown }).canonical;
  if (typeof canonical !== "string") return { code: "report_malformed" };
  const verdict = verifyCheckReport(
    { canonical, reportHash: hex(request.reportHash), signature: hex(request.reportSignature) },
    checkerPublicKey,
  );
  if (!verdict.ok) {
    if (verdict.reason === "hash-mismatch") return { code: "report_hash_mismatch" };
    if (verdict.reason === "bad-signature" || verdict.reason === "bad-public-key")
      return { code: "bad_report_signature" };
    return { code: "report_malformed" };
  }
  // A genuine report about another title says nothing about this one.
  if (verdict.report.titleId !== titleId) return { code: "report_for_another_title" };
  return { hash: hex(request.reportHash) };
}

async function verifyTitle(deps: SagaDeps, request: InboxCase, titleId: string): Promise<Transition> {
  let title;
  try {
    title = await deps.chain.titleByToken(titleId);
  } catch (error) {
    // The token exists but is not a title: not at the title script, or its datum is unreadable.
    if ((error as { code?: unknown } | null)?.code === "not_a_title") return refuse("title_invalid");
    throw error;
  }
  if (title === null) return refuse("title_not_found");
  if (title.datum.status.kind !== "Active") return refuse("title_not_active");

  const registry = await deps.chain.registry();
  const carrier = registry.datum.carriers.find((entry) => entry.keyHash === title.datum.carrier);
  if (carrier === undefined) return refuse("carrier_not_in_registry");

  const data: Partial<SagaData> = {
    titleId,
    carrierCode: carrier.code,
    verified: "title",
    title: { ref: title.ref, datumCbor: title.datumCbor, holder: title.datum.holder },
  };

  // A request against the title itself comes with the salt, the holder and the signed report, and
  // each is checked. A request against an invoice (#43) names the bill only, as the bank's own
  // loan system does: the carrier is checked, and the title is not pledged for it.
  if (request.source === "platform" && request.instrument !== "invoice") {
    if (request.holderKeyHash === null || request.blSalt === null) return refuse("request_incomplete");
    if (title.datum.holder !== request.holderKeyHash) return refuse("holder_mismatch");
    const commitment = blCommitment(request.blSalt, request.blNumber);
    if (!bytesEqual(commitment, fromHex(title.datum.blCommitment))) return refuse("bill_number_mismatch");
    const report = reportVerdict(request, titleId, deps.checkerPublicKey);
    if ("code" in report) return refuse(report.code);
    data.reportHash = report.hash;
  } else if (request.carrierCode !== carrier.code) {
    // The bank's case names one carrier and the title for that bill was issued by another.
    return refuse("carrier_mismatch");
  }
  return { to: "step", step: 3, data, detail: { verified: "title" } };
}

export const verify: Step = async (deps, saga): Promise<Transition> => {
  const request = await loadCase(deps.db, saga);

  if (request.titleId !== null) {
    if (deps.cardano === null) return refuse("title_contract_not_configured");
    return verifyTitle(deps, request, request.titleId);
  }

  // No title came with the case. Ask whether one exists for this bill.
  if (request.carrierCode === null) return refuse("unverified_needs_carrier_confirmation");
  let titleId: string | null = null;
  let lookup: "found" | "none" | "unavailable" = "none";
  try {
    titleId = await deps.platform.blLookup({
      carrierCode: request.carrierCode,
      blNumber: normaliseBlNumber(request.blNumber),
    });
    if (titleId !== null) lookup = "found";
  } catch (error) {
    // Two titles for one bill: the bank lends against neither.
    if (error instanceof SeveralTitlesForBill) return refuse("several_titles_for_bill");
    // The lookup is an aid, not a gate: a platform that refuses it does not stop the bank's own
    // loan. A platform that does not answer at all is tried again.
    if (!(error instanceof PlatformProblem)) throw error;
    lookup = "unavailable";
  }
  if (titleId !== null && deps.cardano !== null) return verifyTitle(deps, request, titleId);
  return {
    to: "step",
    step: 3,
    data: { carrierCode: request.carrierCode, verified: "no_title" },
    detail: { verified: "no_title", lookup },
  };
};
