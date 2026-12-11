import { createPublicKey, verify } from "node:crypto";

import type { Pledge, TitleDatum } from "@clearshade/cardano/codecs";
import { blake2b224, hex } from "@clearshade/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createCustody, CustodyRefusal, type Custody, type RefusalCode } from "../../src/custody/index.js";
import { realDatumCodec } from "../../src/custody/ports.js";
import { decodeTransaction } from "../../src/custody/tx-decoder.js";
import { EMAIL, seededDatabase, type Seeded } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import {
  buildTx,
  cbor,
  COLLATERAL_REF,
  fakeChain,
  LENDER,
  NEW_HOLDER,
  NOW,
  slotAt,
  SPONSOR_ADDRESS,
  SPONSOR_REF,
  STRANGER_ADDRESS,
  TITLE_ADDRESS,
  TITLE_ID,
  TITLE_LOVELACE,
  TITLE_POLICY,
  TITLE_REF,
  titleToken,
  toBech32,
  type FakeChain,
  type TxParts,
} from "./tx.js";

const found = await findTestDatabase();

/** A test value: 32 bytes of 0x4d. The master key of nothing. */
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);
const WEEK = 7 * 24 * 60 * 60 * 1000;
const UNKNOWN_ID = "3f1c2a4e-8b7d-4c1e-9a2b-1d2e3f4a5b6c";
const REPORT_HASH = "e0".repeat(32);

/** A fixed source of "random" bytes for the two test keys: no real key is made. */
function fixedSource(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from({ length: size }, (_unused, index) => (call * 41 + index * 13 + 5) % 256);
  };
}

describe.skipIf(!found.ok)("intents and signing", () => {
  let seeded: Seeded;
  let chain: FakeChain;
  let custody: Custody;
  let now: number;
  const org: Record<string, string> = {};
  const user: Record<string, string> = {};
  let carrierKey: string;
  let holderKey: string;

  const options = (demoMode = false) => ({
    db: seeded.db,
    masterKey: { key: TEST_MASTER_KEY, version: 1 },
    chain,
    titlePolicyId: TITLE_POLICY,
    feeSponsorAddress: toBech32(SPONSOR_ADDRESS),
    demoMode,
    now: () => new Date(now),
    random: fixedSource(),
  });

  beforeAll(async () => {
    if (!found.ok) return;
    seeded = await seededDatabase(found.url);
    for (const row of (
      await seeded.database.admin.query<{ slug: string; id: string }>("select slug, id from organisations")
    ).rows)
      org[row.slug] = row.id;
    for (const row of (
      await seeded.database.admin.query<{ email: string; id: string }>("select email, id from users")
    ).rows)
      user[row.email] = row.id;
    chain = fakeChain();
    now = NOW.getTime();
    custody = createCustody(options());
    carrierKey = (
      await custody.generateKey({ organisationId: org["demo-ocean-line"] ?? "", purpose: "carrier_member" })
    ).keyHash;
    holderKey = (
      await custody.generateKey({ organisationId: org["demo-tea-exports"] ?? "", purpose: "holder" })
    ).keyHash;
  });
  afterAll(async () => {
    await seeded?.database.drop();
  });
  beforeEach(() => {
    now = NOW.getTime();
    chain = fakeChain();
    custody = createCustody(options());
    chain.putTitle(TITLE_ID, TITLE_REF, title());
  });

  const title = (status: TitleDatum["status"] = { kind: "Active" }, holder = holderKey): TitleDatum => ({
    version: 1n,
    carrier: carrierKey,
    blCommitment: "b1".repeat(32),
    docCommitment: "d0".repeat(32),
    holder,
    status,
  });
  const exporter = () => ({
    organisationId: org["demo-tea-exports"] ?? "",
    approvedByUserId: user[EMAIL.exporter] ?? "",
  });
  const carrier = () => ({
    organisationId: org["demo-ocean-line"] ?? "",
    approvedByUserId: user[EMAIL.carrier] ?? "",
  });

  /** A transaction that continues the title with `datum`, signed for by `signers`. */
  const titleTx = (
    datum: TitleDatum,
    action: Parameters<typeof realDatumCodec.encodeTitleAction>[0],
    signers: string[],
  ): TxParts => ({
    inputs: [TITLE_REF, SPONSOR_REF],
    outputs: [
      {
        address: TITLE_ADDRESS,
        lovelace: TITLE_LOVELACE,
        assets: [titleToken],
        inlineDatum: realDatumCodec.encodeTitleDatum(datum),
      },
      { address: SPONSOR_ADDRESS, lovelace: 49_800_000n },
    ],
    requiredSigners: signers,
    collateral: [COLLATERAL_REF],
    redeemers: [{ purpose: 0, index: 0, data: realDatumCodec.encodeTitleAction(action) }],
  });
  const transferTx = (to = NEW_HOLDER) =>
    titleTx(title({ kind: "Active" }, to), { kind: "Transfer", newHolder: to }, [holderKey]);
  const transferIntent = () =>
    custody.createIntent({ ...exporter(), action: "transfer", titleId: TITLE_ID, newHolder: NEW_HOLDER });

  const refusal = async (attempt: Promise<unknown>): Promise<RefusalCode | "accepted"> => {
    try {
      await attempt;
    } catch (error) {
      if (error instanceof CustodyRefusal) return error.code;
      throw error;
    }
    return "accepted";
  };
  const intentRow = async (id: string) =>
    (
      await seeded.database.admin.query<{
        status: string;
        consumed_tx_hash: string | null;
        expected: unknown;
        custody_key_id: string;
      }>("select status, consumed_tx_hash, expected, custody_key_id from custody_intents where id = $1", [id])
    ).rows[0];
  const audit = async () =>
    (
      await seeded.database.admin.query<{
        action: string;
        outcome: string;
        actor_type: string;
        target_id: string | null;
        organisation_id: string | null;
        details: Record<string, unknown>;
      }>(
        "select action, outcome, actor_type, target_id, organisation_id, details from audit_log where actor_type = 'custody' order by id",
      )
    ).rows;

  it("records each key it makes in the audit trail, by key hash and purpose", async () => {
    const made = (await audit()).filter((row) => row.action === "custody.key_created");
    expect(made.map((row) => [row.outcome, row.organisation_id, row.details])).toEqual([
      ["success", org["demo-ocean-line"], { keyHash: carrierKey, purpose: "carrier_member" }],
      ["success", org["demo-tea-exports"], { keyHash: holderKey, purpose: "holder" }],
    ]);
  });

  it("signs the transaction an approved intent expects, with the key the chain knows", async () => {
    const intent = await transferIntent();
    expect(intent).toMatchObject({ action: "transfer", keyHash: holderKey, titleId: TITLE_ID });
    expect(intent.expiresAt.getTime()).toBe(now + 15 * 60_000);

    const txCbor = buildTx(transferTx());
    const witness = await custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey });
    expect(Object.keys(witness).sort()).toEqual(["bodyHash", "keyHash", "publicKey", "signature"]);
    expect(witness.keyHash).toBe(holderKey);
    expect(hex(blake2b224(Buffer.from(witness.publicKey, "hex")))).toBe(holderKey);
    // The signature is over the hash of the body's own bytes: what the ledger checks.
    expect(witness.bodyHash).toBe(decodeTransaction(txCbor).bodyHash);
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(witness.publicKey, "hex"),
    ]);
    const publicKey = createPublicKey({ key: spki, format: "der", type: "spki" });
    expect(
      verify(null, Buffer.from(witness.bodyHash, "hex"), publicKey, Buffer.from(witness.signature, "hex")),
    ).toBe(true);

    expect(await intentRow(intent.intentId)).toMatchObject({
      status: "consumed",
      consumed_tx_hash: witness.bodyHash,
    });
  });

  it("works out what it expects from the request and the chain, not from any transaction", async () => {
    const intent = await transferIntent();
    expect((await intentRow(intent.intentId))?.expected).toEqual({
      spends: [TITLE_REF],
      titleOutput: {
        address: TITLE_ADDRESS,
        policyId: TITLE_POLICY,
        assetName: TITLE_ID,
        minLovelace: TITLE_LOVELACE.toString(),
        datumCbor: realDatumCodec.encodeTitleDatum(title({ kind: "Active" }, NEW_HOLDER)),
      },
      mint: [],
      maxValidToMs: String(now + 15 * 60_000),
      requiredSigners: [holderKey],
      redeemers: {
        spend: realDatumCodec.encodeTitleAction({ kind: "Transfer", newHolder: NEW_HOLDER }),
        mint: null,
      },
    });
  });

  it("refuses_without_intent", async () => {
    const txCbor = buildTx(transferTx());
    for (const intentId of [UNKNOWN_ID, "", "not-an-id", "'; drop table custody_intents; --"])
      expect(await refusal(custody.sign({ txCbor, intentId, keyHash: holderKey })), intentId).toBe(
        "intent-not-found",
      );
    // A revoked intent is no intent.
    const intent = await transferIntent();
    expect(await custody.revokeIntent(intent.intentId)).toBe(true);
    expect(await refusal(custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey }))).toBe(
      "intent-revoked",
    );
    expect(await custody.revokeIntent(intent.intentId)).toBe(false);
  });

  it("refuses_expired_intent", async () => {
    const intent = await transferIntent();
    const txCbor = buildTx(transferTx());
    now += 15 * 60_000 - 1;
    const other = await transferIntent();
    now += 1;
    expect(await refusal(custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey }))).toBe(
      "intent-expired",
    );
    expect(await intentRow(intent.intentId)).toMatchObject({ status: "approved", consumed_tx_hash: null });
    // Housekeeping marks it; the newer one is left alone.
    expect(await custody.expireIntents()).toBeGreaterThanOrEqual(1);
    expect((await intentRow(intent.intentId))?.status).toBe("expired");
    expect((await intentRow(other.intentId))?.status).toBe("approved");
    expect(await refusal(custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey }))).toBe(
      "intent-expired",
    );
  });

  it("refuses_consumed_intent_with_other_body", async () => {
    const intent = await transferIntent();
    const first = transferTx();
    await custody.sign({ txCbor: buildTx(first), intentId: intent.intentId, keyHash: holderKey });
    // The same transfer again, with another fee: a different body.
    const second = { ...transferTx(), fee: 210_000n };
    expect(
      await refusal(custody.sign({ txCbor: buildTx(second), intentId: intent.intentId, keyHash: holderKey })),
    ).toBe("intent-consumed-other-body");
  });

  it("same_body_signed_twice_returns_same_witness", async () => {
    const intent = await transferIntent();
    const txCbor = buildTx(transferTx());
    const first = await custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey });
    const again = await custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey });
    expect(again).toEqual(first);
    // The same body with someone else's witness already attached is the same body.
    const witnessed = buildTx({
      ...transferTx(),
      extraWitnesses: [
        [0, cbor.array([cbor.array([cbor.bytes("aa".repeat(32)), cbor.bytes("bb".repeat(64))])])],
      ],
    });
    expect(witnessed).not.toBe(txCbor);
    expect(
      (await custody.sign({ txCbor: witnessed, intentId: intent.intentId, keyHash: holderKey })).signature,
    ).toBe(first.signature);
  });

  it("lets two different transactions race for one intent, and signs exactly one", async () => {
    const intent = await transferIntent();
    const bodies = [200_000n, 201_000n, 202_000n, 203_000n].map((fee) => buildTx({ ...transferTx(), fee }));
    const results = await Promise.allSettled(
      bodies.map((txCbor) => custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey })),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    for (const result of results)
      if (result.status === "rejected")
        expect((result.reason as CustodyRefusal).code).toBe("intent-consumed-other-body");
  });

  it("refuses_wrong_key_for_intent", async () => {
    const intent = await transferIntent();
    const txCbor = buildTx(transferTx());
    // The carrier's key is a custody key too, but this intent names the holder's.
    for (const keyHash of [carrierKey, LENDER, "", "00".repeat(28)])
      expect(await refusal(custody.sign({ txCbor, intentId: intent.intentId, keyHash })), keyHash).toBe(
        "wrong-key-for-intent",
      );
    expect((await intentRow(intent.intentId))?.status).toBe("approved");
  });

  it("refuses bytes that are not a transaction, and leaves the intent for the right one", async () => {
    const intent = await transferIntent();
    for (const txCbor of [
      "",
      "00",
      "zz",
      "84a0a0f5f6ff",
      buildTx(transferTx()).slice(0, -2),
      buildTx(transferTx()).toUpperCase(),
    ])
      expect(
        await refusal(custody.sign({ txCbor, intentId: intent.intentId, keyHash: holderKey })),
        txCbor.slice(0, 12),
      ).toBe("undecodable-transaction");
    // A transaction that pays a stranger: refused by the policy, by its own code.
    const paysStranger = transferTx();
    paysStranger.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n });
    expect(
      await refusal(
        custody.sign({ txCbor: buildTx(paysStranger), intentId: intent.intentId, keyHash: holderKey }),
      ),
    ).toBe("unexpected-output");
    // A transfer to someone other than the approved new holder.
    expect(
      await refusal(
        custody.sign({ txCbor: buildTx(transferTx(LENDER)), intentId: intent.intentId, keyHash: holderKey }),
      ),
    ).toBe("datum-mismatch");
    // None of those used the intent up.
    expect((await intentRow(intent.intentId))?.status).toBe("approved");
    await expect(
      custody.sign({ txCbor: buildTx(transferTx()), intentId: intent.intentId, keyHash: holderKey }),
    ).resolves.toBeDefined();
  });

  it("takes the chain's word for what an input is, not the transaction's", async () => {
    const intent = await transferIntent();
    // The holder's own UTxO (tUSD-D from a sale, say), slipped in as an extra input.
    const mine = { txHash: "f7".repeat(32), outputIndex: 0 };
    chain.put(mine, { address: `60${holderKey}`, lovelace: 9_000_000n, assets: [], inlineDatum: null });
    const parts = transferTx();
    parts.inputs.push(mine);
    expect(
      await refusal(custody.sign({ txCbor: buildTx(parts), intentId: intent.intentId, keyHash: holderKey })),
    ).toBe("input-from-custody-address");
    // An input the chain has never heard of.
    const ghost = transferTx();
    ghost.inputs.push({ txHash: "f8".repeat(32), outputIndex: 0 });
    expect(
      await refusal(custody.sign({ txCbor: buildTx(ghost), intentId: intent.intentId, keyHash: holderKey })),
    ).toBe("input-unresolved");
  });

  it("every_signature_and_refusal_is_audited", async () => {
    const before = (await audit()).length;
    const intent = await transferIntent();
    const good = buildTx(transferTx());
    const bad = transferTx();
    bad.outputs.push({ address: STRANGER_ADDRESS, lovelace: 1_000_000n });

    await refusal(
      custody.sign({
        txCbor: buildTx(bad),
        intentId: intent.intentId,
        keyHash: holderKey,
        requestId: "req-audit-1",
      }),
    );
    await refusal(custody.sign({ txCbor: good, intentId: UNKNOWN_ID, keyHash: holderKey }));
    await refusal(custody.sign({ txCbor: "00", intentId: intent.intentId, keyHash: holderKey }));
    await refusal(custody.sign({ txCbor: good, intentId: intent.intentId, keyHash: carrierKey }));
    const witness = await custody.sign({ txCbor: good, intentId: intent.intentId, keyHash: holderKey });
    await refusal(
      custody.sign({
        txCbor: buildTx({ ...transferTx(), fee: 1n }),
        intentId: intent.intentId,
        keyHash: holderKey,
      }),
    );
    // A request custody will not even record is a refusal too.
    await refusal(
      custody.createIntent({ ...carrier(), action: "transfer", titleId: TITLE_ID, newHolder: NEW_HOLDER }),
    );

    const rows = (await audit()).slice(before);
    expect(rows.map((row) => [row.action, row.outcome, row.details.reason ?? null])).toEqual([
      ["custody.refused", "denied", "unexpected-output"],
      ["custody.refused", "denied", "intent-not-found"],
      ["custody.refused", "denied", "undecodable-transaction"],
      ["custody.refused", "denied", "wrong-key-for-intent"],
      ["custody.signed", "success", null],
      ["custody.refused", "denied", "intent-consumed-other-body"],
      ["custody.refused", "denied", "no-custody-key"],
    ]);
    for (const row of rows) expect(row.actor_type).toBe("custody");
    expect(rows[4]).toMatchObject({
      target_id: intent.intentId,
      organisation_id: org["demo-tea-exports"],
      details: { intentAction: "transfer", keyHash: holderKey, bodyHash: witness.bodyHash },
    });
    expect(rows[0]).toMatchObject({ target_id: intent.intentId, details: { intentAction: "transfer" } });

    // Hashes and codes only: no transaction, no signature, no key in any spelling.
    const text = JSON.stringify(rows);
    expect(text).not.toContain(good);
    expect(text).not.toContain(witness.signature);
    expect(text).not.toContain(TEST_MASTER_KEY.toString("hex"));
    expect(text.length).toBeLessThan(4000);
    // And nothing in the whole database holds the master key or a signature.
    const everything = await dumpEverything(seeded.database.admin);
    expect(everything).not.toContain(TEST_MASTER_KEY.toString("base64"));
    expect(everything).not.toContain(witness.signature);
  });

  describe("recording an intent", () => {
    it("refuses an approver who is not a member of the organisation", async () => {
      const request = {
        organisationId: org["demo-tea-exports"] ?? "",
        approvedByUserId: user[EMAIL.importer] ?? "",
      };
      expect(
        await refusal(
          custody.createIntent({ ...request, action: "transfer", titleId: TITLE_ID, newHolder: NEW_HOLDER }),
        ),
      ).toBe("approver-not-a-member");
    });

    it("refuses an organisation with no key of the kind the action needs", async () => {
      // The carrier has a carrier key, not a holder key; the importer has none.
      expect(
        await refusal(
          custody.createIntent({
            ...carrier(),
            action: "transfer",
            titleId: TITLE_ID,
            newHolder: NEW_HOLDER,
          }),
        ),
      ).toBe("no-custody-key");
      expect(
        await refusal(
          custody.createIntent({ ...exporter(), action: "approve_surrender", titleId: TITLE_ID }),
        ),
      ).toBe("no-custody-key");
    });

    it("refuses a title it cannot find by its token, or that is not where titles live", async () => {
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "transfer",
            titleId: "c9".repeat(32),
            newHolder: NEW_HOLDER,
          }),
        ),
      ).toBe("title-not-found");
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "transfer",
            titleId: "not-a-title-id",
            newHolder: NEW_HOLDER,
          }),
        ),
      ).toBe("invalid-request");
      // The token at another address, a second token beside it, or a datum that does not decode.
      const held = chain.titles.get(TITLE_ID)!;
      chain.titles.set(TITLE_ID, { ...held, address: STRANGER_ADDRESS });
      expect(await refusal(transferIntent())).toBe("title-not-at-title-address");
      chain.titles.set(TITLE_ID, {
        ...held,
        assets: [...held.assets, { policyId: "a2".repeat(28), assetName: "00", quantity: 1n }],
      });
      expect(await refusal(transferIntent())).toBe("title-not-at-title-address");
      chain.titles.set(TITLE_ID, { ...held, inlineDatum: "d87980" });
      expect(await refusal(transferIntent())).toBe("title-datum-invalid");
      chain.titles.set(TITLE_ID, { ...held, inlineDatum: null });
      expect(await refusal(transferIntent())).toBe("title-datum-invalid");
    });

    it("refuses the carrier's approval for a title another carrier issued", async () => {
      chain.putTitle(TITLE_ID, TITLE_REF, { ...title(), carrier: "cb".repeat(28) });
      expect(
        await refusal(custody.createIntent({ ...carrier(), action: "approve_surrender", titleId: TITLE_ID })),
      ).toBe("not-the-carrier");
      chain.putTitle(TITLE_ID, TITLE_REF, title());
      expect(
        await refusal(custody.createIntent({ ...carrier(), action: "approve_surrender", titleId: TITLE_ID })),
      ).toBe("accepted");
    });

    it("refuses an action on a title the organisation's key does not hold, or in the wrong state", async () => {
      chain.putTitle(TITLE_ID, TITLE_REF, title({ kind: "Active" }, NEW_HOLDER));
      expect(await refusal(transferIntent())).toBe("not-the-holder");

      const pledge: Pledge = {
        lender: LENDER,
        claimCommitment: "c0".repeat(32),
        reportHash: REPORT_HASH,
        enforceableAfter: BigInt(WEEK * 3000),
      };
      chain.putTitle(TITLE_ID, TITLE_REF, title({ kind: "Pledged", pledge }));
      // A pledged title cannot be transferred or surrendered; a transfer to oneself is no transfer.
      expect(await refusal(transferIntent())).toBe("wrong-title-status");
      expect(
        await refusal(
          custody.createIntent({ ...exporter(), action: "request_surrender", titleId: TITLE_ID }),
        ),
      ).toBe("wrong-title-status");
      expect(
        await refusal(custody.createIntent({ ...exporter(), action: "cancel_listing", titleId: TITLE_ID })),
      ).toBe("wrong-title-status");
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "confirm_release",
            titleId: TITLE_ID,
            paymentRef: "aa".repeat(32),
          }),
        ),
      ).toBe("wrong-title-status");
      chain.putTitle(TITLE_ID, TITLE_REF, title());
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "transfer",
            titleId: TITLE_ID,
            newHolder: holderKey,
          }),
        ),
      ).toBe("invalid-request");
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "transfer",
            titleId: TITLE_ID,
            newHolder: "too-short",
          }),
        ),
      ).toBe("invalid-request");
    });

    it("carries a pledge through a listing, and needs the lender to sign it too", async () => {
      const pledge: Pledge = {
        lender: LENDER,
        claimCommitment: "c0".repeat(32),
        reportHash: REPORT_HASH,
        enforceableAfter: BigInt(WEEK * 3000),
      };
      chain.putTitle(TITLE_ID, TITLE_REF, title({ kind: "Pledged", pledge }));
      const terms = {
        buyer: NEW_HOLDER,
        expiresAt: BigInt(now + 5 * 60_000),
        settlement: {
          kind: "BankConfirmed" as const,
          buyerBank: "ba".repeat(28),
          termsHash: "7e".repeat(32),
        },
      };
      const intent = await custody.createIntent({ ...exporter(), action: "list", titleId: TITLE_ID, terms });
      const listed = title({ kind: "Listed", pledge, terms });
      const tx = titleTx(listed, { kind: "List", terms }, [holderKey, LENDER]);
      // The listing expires in five minutes, so the transaction may not be valid for longer than that.
      tx.ttl = slotAt(now + 5 * 60_000) + 1n;
      expect(
        await refusal(custody.sign({ txCbor: buildTx(tx), intentId: intent.intentId, keyHash: holderKey })),
      ).toBe("validity-too-long");
      // The pledge dropped on the way into the listing.
      const dropped = titleTx(title({ kind: "Listed", pledge: null, terms }), { kind: "List", terms }, [
        holderKey,
        LENDER,
      ]);
      dropped.ttl = slotAt(now + 4 * 60_000);
      expect(
        await refusal(
          custody.sign({ txCbor: buildTx(dropped), intentId: intent.intentId, keyHash: holderKey }),
        ),
      ).toBe("datum-mismatch");
      // Without the lender among the signers.
      const alone = titleTx(listed, { kind: "List", terms }, [holderKey]);
      alone.ttl = slotAt(now + 4 * 60_000);
      expect(
        await refusal(
          custody.sign({ txCbor: buildTx(alone), intentId: intent.intentId, keyHash: holderKey }),
        ),
      ).toBe("required-signers-mismatch");
      tx.ttl = slotAt(now + 4 * 60_000);
      await expect(
        custody.sign({ txCbor: buildTx(tx), intentId: intent.intentId, keyHash: holderKey }),
      ).resolves.toBeDefined();
      // A listing that has already expired, or to oneself, is not recorded.
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "list",
            titleId: TITLE_ID,
            terms: { ...terms, expiresAt: BigInt(now) },
          }),
        ),
      ).toBe("invalid-request");
      expect(
        await refusal(
          custody.createIntent({
            ...exporter(),
            action: "list",
            titleId: TITLE_ID,
            terms: { ...terms, buyer: holderKey },
          }),
        ),
      ).toBe("invalid-request");
    });

    it("signs an issue only as one new title, minted into the title address, named after its seed", async () => {
      const seed = { txHash: "5e".repeat(32), outputIndex: 2 };
      chain.put(seed, { address: SPONSOR_ADDRESS, lovelace: 10_000_000n, assets: [], inlineDatum: null });
      const request = {
        ...carrier(),
        action: "issue" as const,
        seed,
        holder: holderKey,
        blCommitment: "b1".repeat(32),
        docCommitment: "d0".repeat(32),
        lovelace: TITLE_LOVELACE,
      };
      const intent = await custody.createIntent(request);
      expect(intent.keyHash).toBe(carrierKey);
      const name = intent.titleId;
      expect(name).toMatch(/^[0-9a-f]{64}$/);
      const token = { policyId: TITLE_POLICY, assetName: name, quantity: 1n };
      const mint = (): TxParts => ({
        inputs: [seed, SPONSOR_REF],
        outputs: [
          {
            address: TITLE_ADDRESS,
            lovelace: TITLE_LOVELACE,
            assets: [token],
            inlineDatum: realDatumCodec.encodeTitleDatum(title()),
          },
          { address: SPONSOR_ADDRESS, lovelace: 57_000_000n },
        ],
        mint: [token],
        requiredSigners: [carrierKey],
        collateral: [COLLATERAL_REF],
        redeemers: [{ purpose: 1, index: 0, data: realDatumCodec.encodeTitleMint({ kind: "Issue", seed }) }],
      });
      // Minted into a wallet, two minted, another name, or without spending the seed: refused.
      const toWallet = mint();
      toWallet.outputs[0]!.address = STRANGER_ADDRESS;
      expect(
        await refusal(
          custody.sign({ txCbor: buildTx(toWallet), intentId: intent.intentId, keyHash: carrierKey }),
        ),
      ).toBe("title-output-wrong-address");
      const two = mint();
      two.mint = [{ ...token, quantity: 2n }];
      expect(
        await refusal(custody.sign({ txCbor: buildTx(two), intentId: intent.intentId, keyHash: carrierKey })),
      ).toBe("unexpected-mint");
      const noSeed = mint();
      noSeed.inputs = [SPONSOR_REF];
      expect(
        await refusal(
          custody.sign({ txCbor: buildTx(noSeed), intentId: intent.intentId, keyHash: carrierKey }),
        ),
      ).toBe("missing-expected-input");
      const pledgedAtBirth = mint();
      pledgedAtBirth.outputs[0]!.inlineDatum = realDatumCodec.encodeTitleDatum(
        title({
          kind: "Pledged",
          pledge: {
            lender: LENDER,
            claimCommitment: "c0".repeat(32),
            reportHash: REPORT_HASH,
            enforceableAfter: 1n,
          },
        }),
      );
      expect(
        await refusal(
          custody.sign({ txCbor: buildTx(pledgedAtBirth), intentId: intent.intentId, keyHash: carrierKey }),
        ),
      ).toBe("datum-mismatch");
      await expect(
        custody.sign({ txCbor: buildTx(mint()), intentId: intent.intentId, keyHash: carrierKey }),
      ).resolves.toMatchObject({ keyHash: carrierKey });
      // A commitment of the wrong length, or the carrier as its own first holder: not recorded.
      expect(await refusal(custody.createIntent({ ...request, blCommitment: "b1".repeat(31) }))).toBe(
        "invalid-request",
      );
      expect(await refusal(custody.createIntent({ ...request, holder: carrierKey }))).toBe("invalid-request");
    });

    it("signs a surrender for the holder and for the carrier, each with its own intent and key", async () => {
      const burn = (): TxParts => ({
        inputs: [TITLE_REF, SPONSOR_REF],
        outputs: [{ address: SPONSOR_ADDRESS, lovelace: 51_800_000n }],
        mint: [{ ...titleToken, quantity: -1n }],
        requiredSigners: [holderKey, carrierKey],
        collateral: [COLLATERAL_REF],
        redeemers: [
          { purpose: 0, index: 0, data: realDatumCodec.encodeTitleAction({ kind: "Surrender" }) },
          { purpose: 1, index: 0, data: realDatumCodec.encodeTitleMint({ kind: "Retire" }) },
        ],
      });
      const asked = await custody.createIntent({
        ...exporter(),
        action: "request_surrender",
        titleId: TITLE_ID,
      });
      const approved = await custody.createIntent({
        ...carrier(),
        action: "approve_surrender",
        titleId: TITLE_ID,
      });
      const txCbor = buildTx(burn());
      const holderWitness = await custody.sign({ txCbor, intentId: asked.intentId, keyHash: holderKey });
      const carrierWitness = await custody.sign({ txCbor, intentId: approved.intentId, keyHash: carrierKey });
      expect(holderWitness.bodyHash).toBe(carrierWitness.bodyHash);
      expect(holderWitness.signature).not.toBe(carrierWitness.signature);
      // The holder's intent does not get the carrier's signature.
      const again = await custody.createIntent({
        ...exporter(),
        action: "request_surrender",
        titleId: TITLE_ID,
      });
      expect(await refusal(custody.sign({ txCbor, intentId: again.intentId, keyHash: carrierKey }))).toBe(
        "wrong-key-for-intent",
      );
    });
  });

  describe("pledges", () => {
    let requestId: string;
    const enforceableAfter = () => BigInt(Math.ceil((now + 30 * 24 * 60 * 60 * 1000) / WEEK) * WEEK);
    const pledge = (change: Partial<Pledge> = {}): Pledge => ({
      lender: LENDER,
      claimCommitment: "c0".repeat(32),
      reportHash: REPORT_HASH,
      enforceableAfter: enforceableAfter(),
      ...change,
    });
    const ask = (
      change: Partial<{
        financingRequestId: string;
        requestingBankOrgId: string;
        titleId: string;
        pledge: Pledge;
      }> = {},
    ) =>
      custody.createPledgeIntent({
        financingRequestId: requestId,
        requestingBankOrgId: org["bank-a"] ?? "",
        titleId: TITLE_ID,
        pledge: pledge(),
        ...change,
      });
    const pledgeTx = (with_: Pledge = pledge()) => {
      const tx = titleTx(title({ kind: "Pledged", pledge: with_ }), { kind: "Pledge", pledge: with_ }, [
        holderKey,
        with_.lender,
      ]);
      tx.ttl = slotAt(now + 9 * 60_000);
      return tx;
    };
    let checkId = "";
    const setRequest = (set: string, values: unknown[] = []) =>
      seeded.database.admin.query(`update financing_requests set ${set} where id = $1`, [
        requestId,
        ...values,
      ]);

    beforeAll(async () => {
      if (!found.ok) return;
      // The platform's own records of the title, the check and the request. (Custody reads the title from the chain.)
      await seeded.database.admin.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $4, 'active', 'DEMO 000123', 'DEMO', 'DEMO123', '{}', $5, $5, $5), ($6, $2, $3, $4, 'active', 'DEMO 000124', 'DEMO', 'DEMO124', '{}', $5, $5, $5)`,
        [TITLE_ID, org["demo-ocean-line"], carrierKey, holderKey, "5a".repeat(32), "c2".repeat(32)],
      );
      // A completed check is a whole signed report (0005_ai_check_storage.sql). Custody reads its hash
      // only; the other parts are fixed, fictional bytes that sign nothing.
      const check = await seeded.database.admin.query<{ id: string }>(
        `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
           report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
         values ($1, $2, $3, 'completed', 'pass', '{}', '{}', '{}', $4, $5, $6, 'test', 'test', now()) returning id`,
        [
          TITLE_ID,
          user[EMAIL.exporter],
          org["demo-tea-exports"],
          REPORT_HASH,
          "5b".repeat(64),
          "5c".repeat(32),
        ],
      );
      checkId = check.rows[0]?.id ?? "";
      const request = await seeded.database.admin.query<{ id: string }>(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open') returning id",
        [TITLE_ID, org["demo-tea-exports"], org["bank-a"], checkId],
      );
      requestId = request.rows[0]?.id ?? "";
    });

    it("pledge_signed_for_matching_request", async () => {
      const intent = await ask();
      expect(intent).toMatchObject({ action: "pledge", keyHash: holderKey, titleId: TITLE_ID });
      // Ten minutes, not fifteen.
      expect(intent.expiresAt.getTime()).toBe(now + 10 * 60_000);
      const witness = await custody.sign({
        txCbor: buildTx(pledgeTx()),
        intentId: intent.intentId,
        keyHash: holderKey,
      });
      expect(witness.keyHash).toBe(holderKey);
      expect((await audit()).at(-1)).toMatchObject({
        action: "custody.signed",
        details: { intentAction: "pledge" },
      });
    });

    it("signs a pledge only with exactly the pledge that was asked for, valid for at most ten minutes", async () => {
      const intent = await ask();
      const sign = (tx: TxParts) =>
        refusal(custody.sign({ txCbor: buildTx(tx), intentId: intent.intentId, keyHash: holderKey }));
      // Another lender, another commitment, a later date, another report: each is another datum.
      for (const change of [
        { lender: "1f".repeat(28) },
        { claimCommitment: "c9".repeat(32) },
        { enforceableAfter: enforceableAfter() + BigInt(WEEK) },
        { reportHash: "e9".repeat(32) },
      ])
        expect(await sign(pledgeTx(pledge(change))), Object.keys(change)[0]).toMatch(
          /datum-mismatch|required-signers-mismatch/,
        );
      // The holder changed while pledging.
      const moved = pledgeTx();
      moved.outputs[0]!.inlineDatum = realDatumCodec.encodeTitleDatum(
        title({ kind: "Pledged", pledge: pledge() }, NEW_HOLDER),
      );
      expect(await sign(moved)).toBe("datum-mismatch");
      // Without the lender's signature required, or valid for eleven minutes.
      const alone = pledgeTx();
      alone.requiredSigners = [holderKey];
      expect(await sign(alone)).toBe("required-signers-mismatch");
      const long = pledgeTx();
      long.ttl = slotAt(now + 11 * 60_000);
      expect(await sign(long)).toBe("validity-too-long");
      expect(await sign(pledgeTx())).toBe("accepted");
    });

    it("pledge_refused_without_open_financing_request", async () => {
      expect(await refusal(ask({ financingRequestId: UNKNOWN_ID }))).toBe("financing-request-not-open");
      for (const status of ["accepted", "declined", "withdrawn", "pledged", "closed"]) {
        await setRequest("status = $2", [status]);
        expect(await refusal(ask()), status).toBe("financing-request-not-open");
      }
      await setRequest("status = 'open'");
      expect(await refusal(ask())).toBe("accepted");
    });

    it("pledge_refused_for_other_bank", async () => {
      // Bank B's node asks for the pledge of a request addressed to Bank A.
      expect(await refusal(ask({ requestingBankOrgId: org["bank-b"] ?? "" }))).toBe(
        "financing-request-other-bank",
      );
      expect(await refusal(ask({ requestingBankOrgId: org["demo-tea-exports"] ?? "" }))).toBe(
        "financing-request-other-bank",
      );
    });

    it("pledge_refused_for_other_title", async () => {
      const other = "c2".repeat(32);
      chain.putTitle(other, { txHash: "d2".repeat(32), outputIndex: 0 }, title());
      expect(await refusal(ask({ titleId: other }))).toBe("financing-request-other-title");
    });

    it("pledge_refused_for_other_exporter", async () => {
      // The title is held by a key that is not the requesting exporter's custody key.
      chain.putTitle(TITLE_ID, TITLE_REF, title({ kind: "Active" }, NEW_HOLDER));
      expect(await refusal(ask())).toBe("financing-request-other-exporter");
      // The request is from another organisation (which holds no custody key at all).
      chain.putTitle(TITLE_ID, TITLE_REF, title());
      await setRequest("exporter_org_id = $2", [org["demo-imports-hamburg"]]);
      expect(await refusal(ask())).toBe("financing-request-other-exporter");
      // Or from the carrier, whose custody key is not a holder key.
      await setRequest("exporter_org_id = $2", [org["demo-ocean-line"]]);
      expect(await refusal(ask())).toBe("financing-request-other-exporter");
      await setRequest("exporter_org_id = $2", [org["demo-tea-exports"]]);
    });

    it("pledge_refused_when_report_hash_differs", async () => {
      expect(await refusal(ask({ pledge: pledge({ reportHash: "e9".repeat(32) }) }))).toBe(
        "report-hash-mismatch",
      );
      // A check with no report yet has no hash to match. (A signed report cannot be changed, so this is
      // another check of the same title, still queued.)
      const queued = await seeded.database.admin.query<{ id: string }>(
        "insert into ai_checks (title_id, requested_by, organisation_id) values ($1, $2, $3) returning id",
        [TITLE_ID, user[EMAIL.exporter], org["demo-tea-exports"]],
      );
      await setRequest("check_id = $2", [queued.rows[0]?.id]);
      expect(await refusal(ask())).toBe("report-hash-mismatch");
      await setRequest("check_id = $2", [checkId]);
    });

    it("refuses a lender that is the holder or a custody key, and a title that is not free to pledge", async () => {
      expect(await refusal(ask({ pledge: pledge({ lender: holderKey }) }))).toBe(
        "lender-is-holder-or-custody-key",
      );
      expect(await refusal(ask({ pledge: pledge({ lender: carrierKey }) }))).toBe(
        "lender-is-holder-or-custody-key",
      );
      expect(await refusal(ask({ pledge: pledge({ lender: "1e" }) }))).toBe("invalid-request");
      expect(await refusal(ask({ pledge: pledge({ claimCommitment: "c0".repeat(31) }) }))).toBe(
        "invalid-request",
      );
      chain.putTitle(TITLE_ID, TITLE_REF, title({ kind: "Pledged", pledge: pledge() }));
      expect(await refusal(ask())).toBe("wrong-title-status");
    });

    it("takes an enforcement date only in the future and on a whole week, or a whole hour in demo mode", async () => {
      const HOUR = 60 * 60 * 1000;
      for (const at of [
        enforceableAfter() + 1n,
        enforceableAfter() - BigInt(HOUR),
        BigInt(Math.floor(now / WEEK) * WEEK),
        0n,
      ])
        expect(await refusal(ask({ pledge: pledge({ enforceableAfter: at }) })), String(at)).toBe(
          "enforceable-after-invalid",
        );
      expect(await refusal(ask())).toBe("accepted");

      // Demo mode: a whole hour is enough, so that Enforce can be shown live. Half an hour is not.
      custody = createCustody(options(true));
      const nextHour = BigInt(Math.ceil((now + 1) / HOUR) * HOUR);
      expect(await refusal(ask({ pledge: pledge({ enforceableAfter: nextHour }) }))).toBe("accepted");
      expect(await refusal(ask({ pledge: pledge({ enforceableAfter: nextHour + BigInt(HOUR / 2) }) }))).toBe(
        "enforceable-after-invalid",
      );
      custody = createCustody(options(false));
      expect(await refusal(ask({ pledge: pledge({ enforceableAfter: nextHour }) }))).toBe(
        "enforceable-after-invalid",
      );
    });

    it("records a refused pledge request in the audit trail, with the request it was for", async () => {
      await refusal(ask({ requestingBankOrgId: org["bank-b"] ?? "" }));
      expect((await audit()).at(-1)).toMatchObject({
        action: "custody.refused",
        outcome: "denied",
        target_id: requestId,
        details: { reason: "financing-request-other-bank", stage: "intent" },
      });
    });
  });

  it("refuses to start with a fee sponsor address that is not a test-network address", () => {
    expect(() =>
      createCustody({ ...options(), feeSponsorAddress: toBech32(`61${"5f".repeat(28)}`, "addr") }),
    ).toThrow(/test-network/);
    expect(() => createCustody({ ...options(), feeSponsorAddress: "addr_test1qqqqqq" })).toThrow();
    expect(() => createCustody({ ...options(), titlePolicyId: "a1" })).toThrow(RangeError);
    expect(() => createCustody({ ...options(), masterKey: { key: Buffer.alloc(16), version: 1 } })).toThrow(
      RangeError,
    );
  });
});
