import { createPublicKey, verify } from "node:crypto";

import {
  buildCancelListing,
  buildConfirmRelease,
  buildIssue,
  buildList,
  buildPledge,
  buildSurrender,
  buildTransfer,
  TITLE_LOVELACE,
  type BuiltTx,
} from "@clearshade/cardano";
import type { Pledge, TitleDatum } from "@clearshade/cardano/codecs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  contracts,
  scene,
  TIP,
  TITLE_ID,
  titleUtxo,
  SET_UP_LIMIT_MS,
  warmUpBuilders,
  type FakeChain,
  type Scene,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { registryDatum } from "../../../../packages/cardano/test/fixtures.js";
import {
  addressToHex,
  createCustody,
  CustodyRefusal,
  type ChainReader,
  type Custody,
} from "../../src/custody/index.js";
import { INTENT_LIFETIME_MS } from "../../src/custody/intents.js";
import { decodeTransaction } from "../../src/custody/tx-decoder.js";
import { EMAIL, seededDatabase, type Seeded } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";

/*
 * Custody's signing policy against what the REAL builders produce (issue #32, step 1).
 *
 * Until now the policy was tested on transactions put together byte by byte in test/custody/tx.ts.
 * Here each transaction is built by the builders of @clearshade/cardano with Mesh, on the builders'
 * own chain in memory (packages/cardano/test/chain-fixture.ts: the real validators with made-up
 * parameters, evaluated on this machine). The intent is recorded from the request alone, as the
 * platform records it, and custody must then sign the builder's transaction unchanged.
 *
 * No network, no real key: the two custody keys are made from a fixed byte source.
 */
const found = await findTestDatabase();

/** A test value: 32 bytes of 0x4d. The master key of nothing. */
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);
/** The chain fixture's tip is this moment: Thu 10 Dec 2026 12:00:00 UTC. */
const NOW = new Date("2026-12-10T12:00:00.000Z");
const LENDER = `1d${"00".repeat(26)}04`;
const NEW_HOLDER = `1e${"00".repeat(26)}03`;
const REPORT_HASH = "4e".repeat(32);
const WEEK = 7 * 24 * 60 * 60 * 1000;
/**
 * The window the platform gives the builders for a transaction custody signs. The builders' own
 * default is 30 minutes; an intent lasts 15, and custody refuses a transaction that could still
 * land after its intent has ended.
 */
const PLATFORM_WINDOW_MS = 10 * 60 * 1000;
const platformWindows = { issue: PLATFORM_WINDOW_MS, transfer: PLATFORM_WINDOW_MS };

function fixedSource(): (size: number) => Uint8Array {
  let call = 0;
  return (size) => {
    call += 1;
    return Uint8Array.from({ length: size }, (_unused, index) => (call * 43 + index * 17 + 7) % 256);
  };
}

/** Custody's two reads of the chain, over the outputs of the builders' chain in memory. */
function custodyReader(chain: FakeChain, titlePolicyId: string): ChainReader {
  const forCustody = (utxo: FakeChain["utxos"][number]) => ({
    address: addressToHex(utxo.output.address),
    lovelace: BigInt(utxo.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0"),
    assets: utxo.output.amount
      .filter((held) => held.unit !== "lovelace")
      .map((held) => ({
        policyId: held.unit.slice(0, 56),
        assetName: held.unit.slice(56),
        quantity: BigInt(held.quantity),
      })),
    inlineDatum: utxo.output.plutusData ?? null,
  });
  return {
    output: (ref) => {
      const utxo = chain.utxos.find(
        (item) => item.input.txHash === ref.txHash && item.input.outputIndex === ref.outputIndex,
      );
      return Promise.resolve(utxo === undefined ? null : forCustody(utxo));
    },
    titleUtxo: (titleId) => {
      const utxo = chain.utxos.find((item) =>
        item.output.amount.some((held) => held.unit === `${titlePolicyId}${titleId}`),
      );
      return Promise.resolve(
        utxo === undefined
          ? null
          : { ...forCustody(utxo), ref: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex } },
      );
    },
  };
}

describe.skipIf(!found.ok)("custody signs what the real builders build", () => {
  let seeded: Seeded;
  const org: Record<string, string> = {};
  const user: Record<string, string> = {};
  let carrierKey = "";
  let holderKey = "";

  const custodyOn = (built: Scene, now = NOW): Custody =>
    createCustody({
      db: seeded.db,
      masterKey: { key: TEST_MASTER_KEY, version: 1 },
      chain: custodyReader(built.chain, contracts.title.policyId),
      titlePolicyId: contracts.title.policyId,
      feeSponsorAddress: built.ctx.sponsor.address,
      demoMode: false,
      now: () => now,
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
    const custody = custodyOn(scene());
    carrierKey = (
      await custody.generateKey({ organisationId: org["demo-ocean-line"] ?? "", purpose: "carrier_member" })
    ).keyHash;
    holderKey = (
      await custody.generateKey({ organisationId: org["demo-tea-exports"] ?? "", purpose: "holder" })
    ).keyHash;
    await warmUpBuilders();
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await seeded?.database.drop();
  });

  const registry = () => ({ ...registryDatum, carriers: [{ keyHash: carrierKey, code: "DEMO" }] });
  const active = (): TitleDatum => ({
    version: 1n,
    carrier: carrierKey,
    blCommitment: "b1".repeat(32),
    docCommitment: "d0".repeat(32),
    holder: holderKey,
    status: { kind: "Active" },
  });
  const exporter = () => ({
    organisationId: org["demo-tea-exports"] ?? "",
    approvedByUserId: user[EMAIL.exporter] ?? "",
  });
  const carrier = () => ({
    organisationId: org["demo-ocean-line"] ?? "",
    approvedByUserId: user[EMAIL.carrier] ?? "",
  });

  /** The witness is a real Ed25519 signature, by the key asked for, over the hash the builder reported. */
  function expectWitness(
    witness: { publicKey: string; signature: string; keyHash: string; bodyHash: string },
    built: BuiltTx,
    keyHash: string,
  ) {
    expect(witness.keyHash).toBe(keyHash);
    // Custody hashes the body's own bytes; the builder (Mesh) reports the transaction's ID: they must agree.
    expect(witness.bodyHash).toBe(built.txHash);
    const publicKey = createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        Buffer.from(witness.publicKey, "hex"),
      ]),
      format: "der",
      type: "spki",
    });
    expect(
      verify(null, Buffer.from(built.txHash, "hex"), publicKey, Buffer.from(witness.signature, "hex")),
    ).toBe(true);
  }
  const refusal = (attempt: Promise<unknown>) =>
    attempt.then(
      () => "signed",
      (error: unknown) => (error instanceof CustodyRefusal ? error.code : `threw ${String(error)}`),
    );

  it("Issue: the builder's transaction passes the policy unchanged, and the carrier's key signs it", async () => {
    const built = scene({ registry: registry() });
    const custody = custodyOn(built);
    const tx = await buildIssue(
      { ...built.ctx, validityWindows: platformWindows },
      {
        carrier: carrierKey,
        holder: holderKey,
        blCommitment: "b1".repeat(32),
        docCommitment: "d0".repeat(32),
      },
    );
    const [seed] = built.sponsorUtxos;
    const intent = await custody.createIntent({
      ...carrier(),
      action: "issue",
      seed: { txHash: seed?.input.txHash ?? "", outputIndex: seed?.input.outputIndex ?? 0 },
      holder: holderKey,
      blCommitment: "b1".repeat(32),
      docCommitment: "d0".repeat(32),
      lovelace: TITLE_LOVELACE,
    });
    // The intent names the title the builder minted, without having seen the transaction.
    expect(intent.titleId).toBe(tx.titleId);
    expectWitness(
      await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: carrierKey }),
      tx,
      carrierKey,
    );
  });

  it("Transfer: the builder's transaction passes the policy unchanged, and the holder's key signs it", async () => {
    const built = scene({ registry: registry(), title: titleUtxo(active()) });
    const custody = custodyOn(built);
    const tx = await buildTransfer(
      { ...built.ctx, validityWindows: platformWindows },
      { titleId: TITLE_ID, newHolder: NEW_HOLDER },
    );
    const intent = await custody.createIntent({
      ...exporter(),
      action: "transfer",
      titleId: TITLE_ID,
      newHolder: NEW_HOLDER,
    });
    expectWitness(
      await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
      tx,
      holderKey,
    );
    // The same intent does not sign a transfer to someone else, built by the same builder.
    const other = await buildTransfer(
      { ...built.ctx, validityWindows: platformWindows },
      { titleId: TITLE_ID, newHolder: LENDER },
    );
    const second = await custody.createIntent({
      ...exporter(),
      action: "transfer",
      titleId: TITLE_ID,
      newHolder: NEW_HOLDER,
    });
    expect(
      await refusal(
        custody.sign({ txCbor: other.unsignedTx, intentId: second.intentId, keyHash: holderKey }),
      ),
    ).toBe("datum-mismatch");
  });

  it("refuses a builder's transaction with the builders' default 30-minute window: it would outlive the intent", async () => {
    const built = scene({ registry: registry(), title: titleUtxo(active()) });
    const custody = custodyOn(built);
    const tx = await buildTransfer(built.ctx, { titleId: TITLE_ID, newHolder: NEW_HOLDER });
    expect(tx.validity.toSlot - TIP).toBe(1800);
    const intent = await custody.createIntent({
      ...exporter(),
      action: "transfer",
      titleId: TITLE_ID,
      newHolder: NEW_HOLDER,
    });
    expect(
      await refusal(custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey })),
    ).toBe("validity-too-long");
  });

  it("signs wherever the title input sorts among the fee sponsor's inputs: the redeemer's index follows it", async () => {
    // The fixture's fee outputs are f0…01#0 and f0…02#0; the title's own output is c3…#1.
    const refs = [
      { txHash: `ff${"00".repeat(31)}`, outputIndex: 0 },
      { txHash: `${"f0".repeat(31)}01`, outputIndex: 1 },
      { txHash: `00${"11".repeat(31)}`, outputIndex: 0 },
    ];
    const places: number[] = [];
    for (const ref of refs) {
      const built = scene({ registry: registry(), title: titleUtxo(active(), { ref }) });
      const custody = custodyOn(built);
      const tx = await buildTransfer(
        { ...built.ctx, validityWindows: platformWindows },
        { titleId: TITLE_ID, newHolder: NEW_HOLDER },
      );
      const intent = await custody.createIntent({
        ...exporter(),
        action: "transfer",
        titleId: TITLE_ID,
        newHolder: NEW_HOLDER,
      });
      expectWitness(
        await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
        tx,
        holderKey,
      );
      places.push(decodeTransaction(tx.unsignedTx).redeemers[0]?.index ?? -1);
    }
    expect(new Set(places).size).toBeGreaterThan(1);
  });

  describe("Pledge", () => {
    const pledge = (): Pledge => ({
      lender: LENDER,
      claimCommitment: "c1".repeat(32),
      reportHash: REPORT_HASH,
      // A whole week, about a week ahead of the chain fixture's tip.
      enforceableAfter: BigInt(Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK),
    });
    let requestId = "";

    beforeAll(async () => {
      if (!found.ok) return;
      const admin = seeded.database.admin;
      await admin.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $4, 'active', 'DEMO 000123', 'DEMO', 'DEMO123', '{}', $5, $5, $5)`,
        [TITLE_ID, org["demo-ocean-line"], carrierKey, holderKey, "5a".repeat(32)],
      );
      const check = await admin.query<{ id: string }>(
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
      const request = await admin.query<{ id: string }>(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open') returning id",
        [TITLE_ID, org["demo-tea-exports"], org["bank-a"], check.rows[0]?.id],
      );
      requestId = request.rows[0]?.id ?? "";
    });

    it("the builder's transaction passes the policy unchanged, and the holder's key signs it", async () => {
      const built = scene({ registry: registry(), title: titleUtxo(active()) });
      const custody = custodyOn(built);
      // Built first, then the intent: the transaction ends ten minutes after the chain's tip, and the
      // intent allows ten minutes from the moment it is recorded, which is never earlier than the tip.
      const tx = await buildPledge(built.ctx, { titleId: TITLE_ID, pledge: pledge() });
      const intent = await custody.createPledgeIntent({
        financingRequestId: requestId,
        requestingBankOrgId: org["bank-a"] ?? "",
        titleId: TITLE_ID,
        pledge: pledge(),
      });
      expectWitness(
        await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
        tx,
        holderKey,
      );

      // What custody's decoder reads from Mesh's bytes is what the builder says it built.
      const decoded = decodeTransaction(tx.unsignedTx);
      expect(decoded.bodyHash).toBe(tx.txHash);
      expect([...decoded.requiredSigners].sort()).toEqual([holderKey, LENDER].sort());
      expect(decoded.validToSlot).toBe(BigInt(tx.validity.toSlot));
      expect(tx.validity.toSlot - TIP).toBeLessThanOrEqual(600);
      expect(decoded.fee).toBe(tx.fee);
      expect(decoded.unknownBodyFields).toEqual([]);
    });

    it("refuses the builder's pledge to another lender, and one for other terms, under the same intent", async () => {
      const built = scene({ registry: registry(), title: titleUtxo(active()) });
      const custody = custodyOn(built);
      const intent = await custody.createPledgeIntent({
        financingRequestId: requestId,
        requestingBankOrgId: org["bank-a"] ?? "",
        titleId: TITLE_ID,
        pledge: pledge(),
      });
      const otherLender = await buildPledge(built.ctx, {
        titleId: TITLE_ID,
        pledge: { ...pledge(), lender: NEW_HOLDER },
      });
      expect(
        await refusal(
          custody.sign({ txCbor: otherLender.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
        ),
      ).toMatch(/datum-mismatch|required-signers-mismatch/);
      const later = await buildPledge(built.ctx, {
        titleId: TITLE_ID,
        pledge: { ...pledge(), enforceableAfter: pledge().enforceableAfter + BigInt(WEEK) },
      });
      expect(
        await refusal(
          custody.sign({ txCbor: later.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
        ),
      ).toBe("datum-mismatch");
    });
  });
  describe("the sale and the surrender (#43)", () => {
    const BANK_C = `bc${"00".repeat(26)}05`;
    // Three days after the chain fixture's tip.
    const EXPIRES = BigInt(NOW.getTime() + 3 * 24 * 60 * 60 * 1000);
    const windows = {
      list: PLATFORM_WINDOW_MS,
      cancelListing: PLATFORM_WINDOW_MS,
      surrender: PLATFORM_WINDOW_MS,
      confirmRelease: PLATFORM_WINDOW_MS,
    };
    const pledgeOf = (): Pledge => ({
      lender: LENDER,
      claimCommitment: "c1".repeat(32),
      reportHash: REPORT_HASH,
      enforceableAfter: BigInt(Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK),
    });
    const swap = (lenderAmount: bigint) => ({
      buyer: NEW_HOLDER,
      expiresAt: EXPIRES,
      settlement: { kind: "AtomicSwap" as const, price: 50_000n, lenderAmount },
    });
    const bankConfirmed = {
      buyer: NEW_HOLDER,
      expiresAt: EXPIRES,
      settlement: { kind: "BankConfirmed" as const, buyerBank: BANK_C, termsHash: "74".repeat(32) },
    };
    const registryWithBank = () => ({ ...registry(), banks: [BANK_C] });
    const sceneWith = (datum: TitleDatum) => {
      const built = scene({ registry: registryWithBank(), title: titleUtxo(datum) });
      return { built, custody: custodyOn(built), ctx: { ...built.ctx, validityWindows: windows } };
    };

    it("List: an unpledged title for an atomic swap, and a pledged one in either mode, each signed by the holder", async () => {
      const cases: [TitleDatum, ReturnType<typeof swap> | typeof bankConfirmed][] = [
        [active(), swap(0n)],
        [{ ...active(), status: { kind: "Pledged", pledge: pledgeOf() } }, swap(35_000n)],
        [{ ...active(), status: { kind: "Pledged", pledge: pledgeOf() } }, bankConfirmed],
        [active(), bankConfirmed],
      ];
      for (const [datum, terms] of cases) {
        const { custody, ctx } = sceneWith(datum);
        const tx = await buildList(ctx, { titleId: TITLE_ID, terms });
        const intent = await custody.createIntent({
          ...exporter(),
          action: "list",
          titleId: TITLE_ID,
          terms,
        });
        expectWitness(
          await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
          tx,
          holderKey,
        );
        // The same intent does not cover the builder's List for other terms: one tUSD-D less for the lender, a later expiry.
        const other =
          terms.settlement.kind === "AtomicSwap" && terms.settlement.lenderAmount > 0n
            ? {
                ...terms,
                settlement: { ...terms.settlement, lenderAmount: terms.settlement.lenderAmount - 1n },
              }
            : { ...terms, expiresAt: terms.expiresAt + 60_000n };
        const changed = await buildList(ctx, { titleId: TITLE_ID, terms: other });
        const second = await custody.createIntent({
          ...exporter(),
          action: "list",
          titleId: TITLE_ID,
          terms,
        });
        expect(
          await refusal(
            custody.sign({ txCbor: changed.unsignedTx, intentId: second.intentId, keyHash: holderKey }),
          ),
        ).toBe("datum-mismatch");
      }
    });

    it("CancelListing by the holder: the pledge comes back as it was", async () => {
      for (const pledge of [null, pledgeOf()]) {
        const terms = swap(pledge === null ? 0n : 35_000n);
        const { custody, ctx } = sceneWith({ ...active(), status: { kind: "Listed", pledge, terms } });
        const tx = await buildCancelListing(ctx, { titleId: TITLE_ID, by: "holder" });
        const intent = await custody.createIntent({
          ...exporter(),
          action: "cancel_listing",
          titleId: TITLE_ID,
        });
        expectWitness(
          await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
          tx,
          holderKey,
        );
      }
    });

    it("ConfirmRelease: the holder's key signs the builder's release, pledged or not", async () => {
      const paymentRef = "9a".repeat(32);
      for (const pledge of [null, pledgeOf()]) {
        const { custody, ctx } = sceneWith({
          ...active(),
          status: { kind: "Listed", pledge, terms: bankConfirmed },
        });
        const tx = await buildConfirmRelease(ctx, { titleId: TITLE_ID, paymentRef });
        const intent = await custody.createIntent({
          ...exporter(),
          action: "confirm_release",
          titleId: TITLE_ID,
          paymentRef,
        });
        expectWitness(
          await custody.sign({ txCbor: tx.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
          tx,
          holderKey,
        );
        // Another payment reference is another transaction: not covered.
        const other = await buildConfirmRelease(ctx, { titleId: TITLE_ID, paymentRef: "9b".repeat(32) });
        const second = await custody.createIntent({
          ...exporter(),
          action: "confirm_release",
          titleId: TITLE_ID,
          paymentRef,
        });
        expect(
          await refusal(
            custody.sign({ txCbor: other.unsignedTx, intentId: second.intentId, keyHash: holderKey }),
          ),
        ).toBe("unexpected-redeemer");
      }
    });

    it("an intent lives as long as its action allows, from one table: two hours for a release, never for anything else", async () => {
      const MINUTE = 60_000;
      // The whole table, pinned: a change to it is a change to what custody will sign.
      expect(INTENT_LIFETIME_MS).toEqual({
        issue: 15 * MINUTE,
        transfer: 15 * MINUTE,
        pledge: 10 * MINUTE,
        list: 15 * MINUTE,
        cancel_listing: 15 * MINUTE,
        confirm_release: 120 * MINUTE,
        request_surrender: 15 * MINUTE,
        approve_surrender: 15 * MINUTE,
      });
      expect(Object.isFrozen(INTENT_LIFETIME_MS)).toBe(true);

      const paymentRef = "9a".repeat(32);
      const listed = (): TitleDatum => ({
        ...active(),
        status: { kind: "Listed", pledge: pledgeOf(), terms: bankConfirmed },
      });
      // The builder's own window for a ConfirmRelease is two hours. Custody signs it as it is.
      const { built, custody } = sceneWith(listed());
      const release = await buildConfirmRelease(built.ctx, { titleId: TITLE_ID, paymentRef });
      expect(release.validity.toSlot - TIP).toBe(7200);
      // A caller cannot ask for more: a lifetime it passes is not read.
      const request = { ...exporter(), action: "confirm_release" as const, titleId: TITLE_ID, paymentRef };
      const intent = await custody.createIntent({
        ...request,
        lifetimeMs: 24 * 60 * MINUTE,
      } as typeof request);
      expect(intent.expiresAt.getTime()).toBe(NOW.getTime() + 120 * MINUTE);
      expectWitness(
        await custody.sign({ txCbor: release.unsignedTx, intentId: intent.intentId, keyHash: holderKey }),
        release,
        holderKey,
      );

      // A release that could land a minute after its intent has ended is refused.
      const longer = await buildConfirmRelease(
        { ...built.ctx, validityWindows: { confirmRelease: 121 * MINUTE } },
        { titleId: TITLE_ID, paymentRef },
      );
      const second = await custody.createIntent(request);
      expect(
        await refusal(
          custody.sign({ txCbor: longer.unsignedTx, intentId: second.intentId, keyHash: holderKey }),
        ),
      ).toBe("validity-too-long");

      // Two hours are for a release only: a transfer that long is still refused.
      const plain = scene({ registry: registry(), title: titleUtxo(active()) });
      const transfer = await buildTransfer(
        { ...plain.ctx, validityWindows: { transfer: 120 * MINUTE } },
        { titleId: TITLE_ID, newHolder: NEW_HOLDER },
      );
      const plainCustody = custodyOn(plain);
      const moving = await plainCustody.createIntent({
        ...exporter(),
        action: "transfer",
        titleId: TITLE_ID,
        newHolder: NEW_HOLDER,
      });
      expect(moving.expiresAt.getTime()).toBe(NOW.getTime() + 15 * MINUTE);
      expect(
        await refusal(
          plainCustody.sign({ txCbor: transfer.unsignedTx, intentId: moving.intentId, keyHash: holderKey }),
        ),
      ).toBe("validity-too-long");
    });

    it("Surrender: the holder's key and the carrier's key each sign the builder's burn, for their own intent", async () => {
      const { custody, ctx } = sceneWith(active());
      const tx = await buildSurrender(ctx, { titleId: TITLE_ID });
      const holderIntent = await custody.createIntent({
        ...exporter(),
        action: "request_surrender",
        titleId: TITLE_ID,
      });
      const carrierIntent = await custody.createIntent({
        ...carrier(),
        action: "approve_surrender",
        titleId: TITLE_ID,
      });
      expectWitness(
        await custody.sign({ txCbor: tx.unsignedTx, intentId: holderIntent.intentId, keyHash: holderKey }),
        tx,
        holderKey,
      );
      expectWitness(
        await custody.sign({ txCbor: tx.unsignedTx, intentId: carrierIntent.intentId, keyHash: carrierKey }),
        tx,
        carrierKey,
      );
      // The carrier's key does not sign for the holder's intent.
      const again = await custody.createIntent({
        ...exporter(),
        action: "request_surrender",
        titleId: TITLE_ID,
      });
      expect(
        await refusal(custody.sign({ txCbor: tx.unsignedTx, intentId: again.intentId, keyHash: carrierKey })),
      ).toBe("wrong-key-for-intent");
    });
  });
});
