/* Answers the platform API would give, for the portal tests. Everything here is fictional. */

export const TITLE_ID = `71${"00".repeat(30)}01`;
export const OTHER_TITLE_ID = `71${"00".repeat(30)}02`;
export const TX_HASH = `ab${"00".repeat(31)}`;
export const DOC_SALT = `d0${"11".repeat(31)}`;
/** The API sends this to the carrier. The web app must never read it. */
export const BL_SALT = `b1${"22".repeat(31)}`;

export const EXPORTER = { id: "5e7e0d1b-0002-4000-8000-000000000002", name: "Ceylon Leaf Exports" };
export const IMPORTER = { id: "5e7e0d1b-0003-4000-8000-000000000003", name: "Hanse Tea Import" };
export const OTHER_EXPORTER = { id: "5e7e0d1b-0005-4000-8000-000000000005", name: "Kandy Spice Traders" };
/** The key that holds the exporter's titles on Cardano: 28 bytes. */
export const HOLDER_KEY = `4b${"0a".repeat(27)}`;
/** Some other holder's key. */
export const NEW_HOLDER_KEY = `9c${"1d".repeat(27)}`;

export function titleSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: TITLE_ID,
    status: "active",
    pledged: false,
    listed: false,
    blNumber: "SOLU2612040017",
    vessel: { name: "Serendib Pearl" },
    voyage: "048W",
    holder: { organisationId: EXPORTER.id, name: EXPORTER.name },
    issuedAt: "2026-12-04T09:04:00.000Z",
    issueTxHash: TX_HASH,
    ...overrides,
  };
}

export function titleDetail(overrides: Record<string, unknown> = {}) {
  return {
    ...titleSummary(),
    bl: {
      portOfLoading: "LKCMB",
      portOfDischarge: "DEHAM",
      shipper: { name: EXPORTER.name },
      consignee: { name: "Hanse Tea Import GmbH" },
      containers: ["CSQU3054383"],
      shippedOnBoardDate: "2026-12-03",
    },
    carrierCode: "SOLU",
    docSalt: DOC_SALT,
    blSalt: BL_SALT,
    documentSha256: `5a${"33".repeat(31)}`,
    history: [{ kind: "issued", at: "2026-12-04T09:04:00.000Z", txHash: TX_HASH }],
    indexedAt: "2026-12-09T10:00:00.000Z",
    ...overrides,
  };
}

export function transaction(status: string, overrides: Record<string, unknown> = {}) {
  return {
    id: "tx-1",
    purpose: "issue",
    status,
    txHash: TX_HASH,
    requiredSigners: [{ role: "carrier", signed: status !== "built" }],
    ...overrides,
  };
}

export function carrierSession(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "demo-carrier", name: "Nimal Perera", email: "nimal@serendib-lines.example" },
    organisation: { id: "5e7e0d1b-0001-4000-8000-000000000001", name: "Serendib Ocean Lines" },
    role: "carrier",
    csrfToken: "csrf-for-tests",
    demoMode: true,
    ...overrides,
  };
}

export function exporterSession(overrides: Record<string, unknown> = {}) {
  return {
    user: { id: "demo-exporter", name: "Ayesha Fernando", email: "ayesha@ceylon-leaf.example" },
    organisation: EXPORTER,
    role: "exporter",
    csrfToken: "csrf-for-tests",
    demoMode: true,
    ...overrides,
  };
}

/** A small file that starts like a PDF. */
export function pdfFile(name = "bill.pdf", text = "%PDF-1.7\nFictional bill of lading\n%%EOF\n"): File {
  return new File([text], name, { type: "application/pdf" });
}

/** The address a stubbed `fetch` was called with, as text. */
export function urlOf(call: unknown[]): string {
  const input = call[0];
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return (input as Request).url;
}
