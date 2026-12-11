import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { runConfirmations } from "../../src/confirmations/confirm.js";
import {
  collectLog,
  ELSEWHERE,
  FakeChain,
  findDatabase,
  hex,
  workerDatabase,
  type WorkerDatabase,
} from "./harness.js";

const found = await findDatabase();

describe.skipIf(!found.ok)("the confirmation tracker", () => {
  let base: WorkerDatabase;
  let chain: FakeChain;
  let serial = 0;

  beforeAll(async () => {
    if (!found.ok) return;
    base = await workerDatabase(found.url);
  });
  afterAll(async () => {
    await base?.drop();
  });
  beforeEach(async () => {
    await base.database.admin.query("truncate events, transactions cascade");
    chain = new FakeChain();
    chain.advance(5);
  });

  const run = (confirmationDepth = 3) =>
    runConfirmations({
      db: base.db,
      chain,
      log: collectLog(),
      confirmationDepth,
      now: () => new Date("2026-12-11T00:00:00Z"),
    });

  /** A row of the transaction service (#32), written directly: these tests do not build transactions. */
  async function row(values: {
    status: string;
    txHash?: string | null;
    validToSlot?: number | null;
    org?: string | null;
  }) {
    serial += 1;
    const inserted = await base.database.admin.query<{ id: string }>(
      `insert into transactions (purpose, cbor_unsigned, body_hash, status, tx_hash, valid_to_slot, created_by_org)
       values ('pledge', '84a0', $1, $2::transaction_status, $3, $4, $5) returning id`,
      [
        hex(serial, 32),
        values.status,
        values.txHash ?? null,
        values.validToSlot ?? null,
        values.org === undefined ? base.org["bank-a"] : values.org,
      ],
    );
    return inserted.rows[0]?.id ?? "";
  }
  const status = async (id: string) =>
    (
      await base.database.admin.query<{
        status: string;
        block_hash: string | null;
        confirmed_at: Date | null;
      }>("select status, block_hash, confirmed_at from transactions where id = $1", [id])
    ).rows[0];
  const include = () => chain.addBlock({ outputs: [{ address: ELSEWHERE }] })[0] ?? "";
  const slot = async () => (await chain.tip()).slot;

  it("depth 2 stays submitted, depth 3 becomes confirmed with its block, and the requester is told once", async () => {
    const txHash = include();
    const id = await row({ status: "submitted", txHash, validToSlot: (await slot()) + 600 });
    chain.advance(2);
    expect(await run()).toEqual({ confirmed: 0, expired: 0, waiting: 1 });
    expect(await status(id)).toMatchObject({ status: "submitted", block_hash: null });
    expect(await base.feed()).toEqual([]);

    chain.advance(1);
    expect(await run()).toEqual({ confirmed: 1, expired: 0, waiting: 0 });
    const tx = await chain.tx(txHash);
    expect(await status(id)).toMatchObject({ status: "confirmed", block_hash: tx?.blockHash });
    expect((await status(id))?.confirmed_at).not.toBeNull();
    expect(await base.feed()).toEqual([
      {
        audience: "bank-a",
        type: "transaction.confirmed",
        titleId: null,
        subjectId: id,
        data: { transactionId: id, status: "confirmed", txHash },
      },
    ]);
    // A confirmed row is final: another run changes and says nothing.
    expect(await run()).toEqual({ confirmed: 0, expired: 0, waiting: 0 });
    expect(await base.feed()).toHaveLength(1);
  });

  it("uses the depth it is given", async () => {
    const txHash = include();
    const id = await row({ status: "submitted", txHash });
    expect((await run(1)).confirmed).toBe(0);
    chain.advance(1);
    expect((await run(1)).confirmed).toBe(1);
    expect(await status(id)).toMatchObject({ status: "confirmed" });
  });

  it("a submitted transaction the chain does not have expires once the tip reaches the end of its window, not before", async () => {
    const validToSlot = (await slot()) + 40;
    const id = await row({ status: "submitted", txHash: hex(0xee, 32), validToSlot });
    chain.advance(1);
    expect(await run()).toEqual({ confirmed: 0, expired: 0, waiting: 1 });
    chain.advance(1);
    // The tip's slot is now the first slot in which the transaction is no longer valid.
    expect(await slot()).toBe(validToSlot);
    expect(await run()).toEqual({ confirmed: 0, expired: 1, waiting: 0 });
    expect(await status(id)).toMatchObject({ status: "expired", block_hash: null, confirmed_at: null });
    expect(await base.feed()).toMatchObject([
      { audience: "bank-a", type: "transaction.expired", subjectId: id },
    ]);
  });

  it("does not expire a transaction that is on chain, however late, or one with no window", async () => {
    const txHash = include();
    const onChain = await row({ status: "submitted", txHash, validToSlot: 1 });
    const open = await row({ status: "submitted", txHash: hex(0xef, 32), validToSlot: null });
    expect(await run()).toEqual({ confirmed: 0, expired: 0, waiting: 2 });
    chain.advance(3);
    await run();
    expect(await status(onChain)).toMatchObject({ status: "confirmed" });
    expect(await status(open)).toMatchObject({ status: "submitted" });
  });

  it("expires built and signed rows whose window has passed, and leaves the others", async () => {
    const now = await slot();
    const builtPast = await row({ status: "built", validToSlot: now });
    const signedPast = await row({ status: "signed", validToSlot: now - 100, org: base.org.carrier });
    const builtOpen = await row({ status: "built", validToSlot: now + 1 });
    const noOrg = await row({ status: "built", validToSlot: now, org: null });
    const failed = await row({ status: "failed", validToSlot: now });
    expect(await run()).toEqual({ confirmed: 0, expired: 3, waiting: 0 });
    expect(await status(builtPast)).toMatchObject({ status: "expired" });
    expect(await status(signedPast)).toMatchObject({ status: "expired" });
    expect(await status(noOrg)).toMatchObject({ status: "expired" });
    expect(await status(builtOpen)).toMatchObject({ status: "built" });
    expect(await status(failed)).toMatchObject({ status: "failed" });
    // Each requester hears of its own transaction; a row with no requester is expired without an event.
    expect((await base.feed()).map((event) => [event.audience, event.type, event.subjectId]).sort()).toEqual(
      [
        ["bank-a", "transaction.expired", builtPast],
        ["carrier", "transaction.expired", signedPast],
      ].sort(),
    );
  });

  it("asks the chain nothing when no transaction is waiting", async () => {
    await row({ status: "confirmed", txHash: hex(0xed, 32) });
    await run();
    expect(chain.asked.tip ?? 0).toBe(0);
  });
  it("tells the buyer, and only the buyer, that a listing is on offer once its List is confirmed", async () => {
    const title = hex(0xd9, 32);
    await base.database.admin.query("truncate titles cascade");
    await base.issueTitle(title, "DEMO 000401");
    const txHash = include();
    const id = await row({ status: "submitted", txHash, org: base.org.exporter });
    await base.database.admin.query("update transactions set purpose = 'list' where id = $1", [id]);
    const listing = await base.database.admin.query<{ id: string }>(
      `insert into listings (title_id, mode, buyer_key_hash, expires_at, price, lender_amount, status, seller_org_id, buyer_org_id, lender_org_id, pledged, transaction_id)
       values ($1, 'atomic_swap', $2, 1900000000000, 50000, 35000, 'listed', $3, $4, $5, true, $6) returning id`,
      [title, hex(0x7e, 28), base.org.exporter, base.org.importer, base.org["bank-a"], id],
    );
    chain.advance(3);
    expect((await run()).confirmed).toBe(1);
    const feed = await base.feed();
    expect(feed.map((event) => [event.audience, event.type])).toEqual([
      ["exporter", "transaction.confirmed"],
      ["importer", "listing.offered"],
    ]);
    // The offer names the listing and nothing else: no price, no share, no lender.
    expect(feed[1]).toMatchObject({
      subjectId: listing.rows[0]?.id,
      data: { listingId: listing.rows[0]?.id },
    });
    expect(JSON.stringify(feed)).not.toContain(base.org["bank-a"]);
  });

  it("a confirmed Pledge marks the financing request its custody intent was bound to", async () => {
    const title = hex(0xda, 32);
    await base.issueTitle(title, "DEMO 000402");
    const bodyHash = hex(0xdb, 32);
    const txHash = include();
    const user = await base.database.admin.query<{ id: string }>(
      `insert into users (email, password_hash, display_name) values ('exporter-pledge@demo.clearshade.test', '$argon2id$v=19$m=1,t=1,p=1$aa$bb', 'Exporter') returning id`,
    );
    const check = await base.database.admin.query<{ id: string }>(
      `insert into ai_checks (title_id, requested_by, organisation_id, status) values ($1, $2, $3, 'queued') returning id`,
      [title, user.rows[0]?.id, base.org.exporter],
    );
    const request = await base.database.admin.query<{ id: string }>(
      `insert into financing_requests (instrument, title_id, exporter_org_id, bank_org_id, check_id, status)
       values ('title', $1, $2, $3, $4, 'open') returning id`,
      [title, base.org.exporter, base.org["bank-a"], check.rows[0]?.id],
    );
    const key = await base.database.admin.query<{ id: string }>(
      `insert into custody_keys (organisation_id, purpose, key_hash, public_key, ciphertext, iv, auth_tag, wrapped_dek, dek_iv, dek_auth_tag, master_key_version)
       values ($1, 'holder', $2, $3, '\\x00', '\\x000000000000000000000000', '\\x00000000000000000000000000000000', '\\x00', '\\x000000000000000000000000', '\\x00000000000000000000000000000000', 1)
       returning id`,
      [base.org.exporter, hex(0xdc, 28), hex(0xdd, 32)],
    );
    await base.database.admin.query(
      `insert into custody_intents (action, organisation_id, custody_key_id, title_id, financing_request_id, requesting_bank_org_id, expected, status, expires_at, consumed_tx_hash)
       values ('pledge', $1, $2, $3, $4, $5, '{}', 'consumed', now() + interval '1 hour', $6)`,
      [base.org.exporter, key.rows[0]?.id, title, request.rows[0]?.id, base.org["bank-a"], bodyHash],
    );
    const id = await base.database.admin.query<{ id: string }>(
      `insert into transactions (purpose, title_id, cbor_unsigned, body_hash, status, tx_hash, valid_to_slot, created_by_org)
       values ('pledge', $1, '84a0', $2, 'submitted', $3, $4, $5) returning id`,
      [title, bodyHash, txHash, (await slot()) + 600, base.org["bank-a"]],
    );
    chain.advance(3);
    expect((await run()).confirmed).toBe(1);
    const pledged = await base.database.admin.query<{ status: string }>(
      "select status from financing_requests where id = $1",
      [request.rows[0]?.id],
    );
    expect(pledged.rows[0]?.status).toBe("pledged");
    expect(id.rows[0]?.id).toBeTruthy();
  });
});
