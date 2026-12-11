/*
 * The carrier's bills (`bills.json`): fictional bills of lading, each with the PDF the carrier issued.
 *
 * Every entry is checked against `TitleIssueRequest` of @clearshade/shared when the simulator starts,
 * so a change of the platform's schema is found here, at once, and not on the day of the demo.
 *
 * A bill may leave out `holderOrganisationId`: the exporter's ID on the platform differs from one
 * database to the next, so it usually comes from `SIM_HOLDER_ORGANISATION_ID`.
 */
import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { startsAsPdf, TitleIssueRequest } from "@clearshade/shared";
import { z } from "zod";

/** simulators/carrier, from src and from dist alike. */
export const CARRIER_FOLDER = fileURLToPath(new URL("../", import.meta.url));
export const BILLS_FILE = join(CARRIER_FOLDER, "bills.json");

/** A file under simulators/carrier: `pdfs/CS-DOL-000123.pdf`. Never a path that leaves the folder. */
const PdfPath = z
  .string()
  .regex(
    /^pdfs\/[A-Za-z0-9][A-Za-z0-9._-]{0,80}\.pdf$/,
    "expected a file in pdfs/, such as pdfs/CS-DOL-000123.pdf",
  );

const BillEntry = TitleIssueRequest.omit({ holderOrganisationId: true }).extend({
  holderOrganisationId: z.uuid().optional(),
  pdf: PdfPath,
});

export type Bill = {
  /** What is sent as the `data` part: exactly a `TitleIssueRequest`. */
  request: TitleIssueRequest;
  /** The bill's PDF, relative to simulators/carrier. */
  pdf: string;
};

export class BillsError extends Error {
  override readonly name = "BillsError";
}

/**
 * The bills, each checked against the platform's own schema. Throws `BillsError`, naming the bill
 * and the field, if one does not pass or has no holder to be issued to.
 */
export function loadBills(
  options: { holderOrganisationId?: string | undefined; file?: string } = {},
): Bill[] {
  const file = options.file ?? BILLS_FILE;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new BillsError("bills.json cannot be read as JSON");
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new BillsError("bills.json must be a list of bills");

  const bills: Bill[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of raw.entries()) {
    const parsed = BillEntry.safeParse(entry);
    const name =
      typeof (entry as { blNumber?: unknown })?.blNumber === "string"
        ? String((entry as { blNumber: string }).blNumber)
        : `#${index + 1}`;
    if (!parsed.success)
      throw new BillsError(
        `bill ${name} does not match the platform's schema: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "bill"}: ${issue.message}`)
          .join("; ")}`,
      );
    const { pdf, holderOrganisationId, ...bill } = parsed.data;
    const holder = holderOrganisationId ?? options.holderOrganisationId;
    if (holder === undefined)
      throw new BillsError(`bill ${name} names no holder: set SIM_HOLDER_ORGANISATION_ID in simulators/.env`);
    // Checked once more as a whole: this is the object that is sent.
    const request = TitleIssueRequest.parse({ ...bill, holderOrganisationId: holder });
    if (seen.has(request.blNumber)) throw new BillsError(`bill ${name} is in bills.json twice`);
    seen.add(request.blNumber);
    bills.push({ request, pdf });
  }
  return bills;
}

/** The bytes of a bill's PDF. Refuses a path that leaves simulators/carrier, and a file that is not a PDF. */
export function readPdf(bill: Bill, folder: string = CARRIER_FOLDER): Uint8Array {
  const path = normalize(join(folder, bill.pdf));
  if (isAbsolute(bill.pdf) || !path.startsWith(normalize(folder + sep)))
    throw new BillsError(`the PDF of ${bill.request.blNumber} is outside simulators/carrier`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch {
    throw new BillsError(
      `the PDF of ${bill.request.blNumber} is missing: run pnpm --filter @clearshade/sim-carrier gen:pdfs`,
    );
  }
  if (!startsAsPdf(bytes)) throw new BillsError(`the file of ${bill.request.blNumber} is not a PDF`);
  return bytes;
}
