/*
 * What the event tests share: a title with its salts and bill number, a completed check and
 * financing requests, written straight into the seeded database. Every value here is made up.
 */
import type { Seeded } from "../auth/harness.js";
import { EMAIL } from "../auth/harness.js";

export const TITLE_A = "a1".repeat(32);
export const TITLE_B = "b2".repeat(32);
/** Test values: the salt of nothing. Recognisable, so that a test can look for them where they must not be. */
export const BL_SALT_A = "5a".repeat(32);
export const DOC_SALT_A = "d0".repeat(32);
export const BL_SALT_B = "5b".repeat(32);
export const BL_NUMBER_A = "DEMO 000123";
export const REPORT_HASH = "e7".repeat(32);
export const HOLDER_KEY = "0e".repeat(28);
export const CARRIER_KEY = "0c".repeat(28);

export type Fixture = {
  org: Record<string, string>;
  checkId: string;
  /** Addressed to Bank A, for title A. */
  requestToA: string;
  /** Addressed to Bank B, for title B. */
  requestToB: string;
};

export async function eventFixture(seeded: Seeded): Promise<Fixture> {
  const admin = seeded.database.admin;
  const organisations = await admin.query<{ slug: string; id: string }>("select slug, id from organisations");
  const org = Object.fromEntries(organisations.rows.map((row) => [row.slug, row.id]));
  const users = await admin.query<{ id: string }>("select id from users where email = $1", [EMAIL.exporter]);
  await admin.query(
    `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
     values ($1, $2, $3, $4, 'active', $5, 'DEMO', 'DEMO123', '{}', $6, $7, $8),
            ($9, $2, $3, $4, 'active', 'DEMO 000124', 'DEMO', 'DEMO124', '{}', $10, $7, $8)`,
    [
      TITLE_A,
      org["demo-ocean-line"],
      CARRIER_KEY,
      HOLDER_KEY,
      BL_NUMBER_A,
      BL_SALT_A,
      DOC_SALT_A,
      "c2".repeat(32),
      TITLE_B,
      BL_SALT_B,
    ],
  );
  // A completed check is a whole signed report (0005_ai_check_storage.sql). The feed reads its hash
  // only; the other parts are fixed, fictional bytes that sign nothing.
  const check = await admin.query<{ id: string }>(
    `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
       report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
     values ($1, $2, $3, 'completed', 'pass', '{}', '{}', '{}', $4, $5, $6, 'test', 'test', now()) returning id`,
    [TITLE_A, users.rows[0]?.id, org["demo-tea-exports"], REPORT_HASH, "5b".repeat(64), "5c".repeat(32)],
  );
  const checkId = check.rows[0]?.id ?? "";
  const request = async (titleId: string, bank: string) =>
    (
      await admin.query<{ id: string }>(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open') returning id",
        [titleId, org["demo-tea-exports"], org[bank], checkId],
      )
    ).rows[0]?.id ?? "";
  return {
    org,
    checkId,
    requestToA: await request(TITLE_A, "bank-a"),
    requestToB: await request(TITLE_B, "bank-b"),
  };
}

/** What the chosen bank receives with a financing request (the shared `FinancingRequestShared`, and the signed report). */
export function handOver(requestId: string, checkId: string, titleId = TITLE_A) {
  return {
    request: {
      id: requestId,
      titleId,
      checkId,
      reportHash: REPORT_HASH,
      blNumber: BL_NUMBER_A,
      blSalt: titleId === TITLE_A ? BL_SALT_A : BL_SALT_B,
      holderKeyHash: HOLDER_KEY,
      createdAt: "2026-12-10T08:00:00.000Z",
    },
    report: { canonical: '{"outcome":"pass"}', signature: "ab".repeat(64) },
  };
}
