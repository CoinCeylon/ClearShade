/*
 * The due-diligence report of a financing request (#39, step 3): what saga steps 2 and 3 check,
 * read again from the two chains and shown one check at a time. It changes nothing.
 *
 * What it says about Midnight is one word: `free`, `already_financed` or `unknown`. It never
 * says who holds a claim, since when, or until when: the registry does not name banks, and a
 * time or an expiry would help guess the lender or the tenor.
 */
import {
  blCommitment,
  bytesEqual,
  fromHex,
  hex,
  normaliseBlNumber,
  verifyCheckReport,
} from "@clearshade/shared";

import type { TitleUtxo } from "../chain/reader.js";
import type { inbox } from "../db/schema.js";
import { shipmentKeyOf } from "../saga/cases.js";
import type { SagaDeps } from "../saga/types.js";
import { iso } from "./context.js";

export type CheckId =
  | "title_active"
  | "carrier_registered"
  | "holder_matches"
  | "bill_number_matches"
  | "title_found_by_lookup"
  | "report_signature";
export type CheckResult = "pass" | "fail" | "unknown";

export type Check = {
  id: CheckId;
  result: CheckResult;
  checkedAt: string;
  carrierCode?: string;
  reportHash?: string;
  checkerKey?: string;
};

export type RegistryResult = { result: "free" | "already_financed" | "unknown"; checkedAt: string };
export type Diligence = { checks: Check[]; registry: RegistryResult };

type Request = typeof inbox.$inferSelect;

/** Whether the shipment has a live claim. One word; a failure to read is `unknown`, never `free`. */
export async function registryResult(
  deps: Pick<SagaDeps, "keys" | "scrubber" | "midnight" | "clock">,
  carrierCode: string | undefined,
  blNumber: string,
): Promise<RegistryResult> {
  const checkedAt = iso(deps.clock());
  if (carrierCode === undefined) return { result: "unknown", checkedAt };
  try {
    const key = shipmentKeyOf(deps, carrierCode, blNumber);
    const { financed } = await deps.midnight.reader.checkShipment(key);
    return { result: financed ? "already_financed" : "free", checkedAt };
  } catch {
    return { result: "unknown", checkedAt };
  }
}

/** The report for one request, read now. */
export async function dueDiligence(deps: SagaDeps, request: Request): Promise<Diligence> {
  const checkedAt = iso(deps.clock());
  const checks: Check[] = [];
  const add = (id: CheckId, result: CheckResult, extra: Partial<Check> = {}) =>
    checks.push({ id, result, checkedAt, ...extra });

  // The title: the one the request names, or the one the platform knows for the bill.
  let titleId = request.titleId;
  if (titleId === null) {
    let found: CheckResult = "unknown";
    if (request.carrierCode !== null) {
      try {
        titleId = await deps.platform.blLookup({
          carrierCode: request.carrierCode,
          blNumber: normaliseBlNumber(request.blNumber),
        });
        // No title is not a failure: a bank may lend against a paper bill (DESIGN §7.4).
        found = titleId === null ? "unknown" : "pass";
      } catch {
        found = "unknown";
      }
    }
    add("title_found_by_lookup", found);
  }

  let carrierCode = request.carrierCode ?? undefined;
  let title: TitleUtxo | null | undefined;
  if (titleId !== null && deps.cardano !== null) {
    try {
      title = await deps.chain.titleByToken(titleId);
    } catch (error) {
      // A token that is not at the title script, or whose datum cannot be read, is not a title.
      title = (error as { code?: unknown } | null)?.code === "not_a_title" ? null : undefined;
    }
    add(
      "title_active",
      title === undefined ? "unknown" : title?.datum.status.kind === "Active" ? "pass" : "fail",
    );

    if (title) {
      const found = title;
      try {
        const registry = await deps.chain.registry();
        const carrier = registry.datum.carriers.find((entry) => entry.keyHash === found.datum.carrier);
        const matches =
          carrier !== undefined && (request.carrierCode === null || request.carrierCode === carrier.code);
        if (carrier !== undefined) carrierCode = carrier.code;
        add("carrier_registered", matches ? "pass" : "fail", {
          ...(carrier && /^[A-Z0-9]{2,8}$/.test(carrier.code) ? { carrierCode: carrier.code } : {}),
        });
      } catch {
        add("carrier_registered", "unknown");
      }
      // Only a pledge shares the holder, the bill salt and the signed report (DESIGN §7.4). An
      // invoice names the bill alone, so those three are not checks and a missing value is not a fail.
      if (request.source === "platform" && request.instrument === "title") {
        add("holder_matches", request.holderKeyHash === found.datum.holder ? "pass" : "fail");
        add(
          "bill_number_matches",
          request.blSalt !== null &&
            bytesEqual(blCommitment(request.blSalt, request.blNumber), fromHex(found.datum.blCommitment))
            ? "pass"
            : "fail",
        );
      }
    } else if (title === null) {
      add("carrier_registered", "fail");
    }
  }

  if (request.source === "platform" && request.instrument === "title") {
    const canonical = (request.report as { canonical?: unknown } | null)?.canonical;
    if (typeof canonical === "string" && request.reportHash !== null && request.reportSignature !== null) {
      const verdict = verifyCheckReport(
        { canonical, reportHash: hex(request.reportHash), signature: hex(request.reportSignature) },
        deps.checkerPublicKey,
      );
      add("report_signature", verdict.ok && verdict.report.titleId === titleId ? "pass" : "fail", {
        reportHash: hex(request.reportHash),
        checkerKey: deps.checkerPublicKey,
      });
    } else {
      add("report_signature", "fail");
    }
  }

  return { checks, registry: await registryResult(deps, carrierCode, request.blNumber) };
}
