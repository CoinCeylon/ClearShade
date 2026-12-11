import { PREPROD_SLOT_CONFIG, readTransaction } from "@clearshade/cardano";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  contracts,
  LIFE_CYCLE_LIMIT_MS,
  SET_UP_LIMIT_MS,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { createTitleActions } from "../../src/titles/actions.js";
import { bodyHashOf, keyHashOf, witnessesOf } from "../../src/transactions/tx-bytes.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { LENDER_KEY, SPONSOR_KEY, STRANGER_KEY, WALLET_KEY } from "./harness.js";
import { DAY, pledgedScene, type PledgedScene } from "./pledged-scene.js";

const found = await findTestDatabase();
const TEN_MINUTES = 10 * 60;

type Pending = {
  id: string;
  status: string;
  txHash: string;
  cbor?: string;
  requiredSigners: { role: string; signed: boolean }[];
};

/*
 * A pledge's later life (#43, items 7, 8 and 9), on the chain in memory with the real builders:
 * a listing cancelled by its lender, by its holder and by anyone after its end; the pledge released
 * on early repayment; the pledge enforced once its time has come, and not a second before.
 */
describe.skipIf(!found.ok)("cancelling a listing, releasing and enforcing a pledge", () => {
  let scene: PledgedScene;
  let listingId = "";

  beforeAll(async () => {
    if (!found.ok) return;
    scene = await pledgedScene(found.url);
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  const propose = async (expiresAt = scene.world.now().getTime() + 3 * DAY): Promise<string> => {
    const proposed = await scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/listings`, {
      settlement: "atomic_swap",
      buyerOrganisationId: scene.world.org["demo-imports-hamburg"],
      price: "50000",
      expiresAt,
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    return proposed.json<{ listingId: string }>().listingId;
  };
  /** Proposed, approved by Bank A for 35,000, signed by its one-time key, landed. */
  const list = async (expiresAt?: number): Promise<string> => {
    const id = await propose(expiresAt);
    const approved = await scene.post(scene.bankA(), `/v1/listings/${id}/approve`, { lenderAmount: 35_000 });
    expect(approved.statusCode, approved.body).toBe(201);
    expect((await scene.lenderSigns(approved.json<Pending>())).statusCode).toBe(200);
    await scene.landAs("listed", "listed");
    expect(scene.titleOnChain().status.kind).toBe("Listed");
    return id;
  };
  /** Ten minutes at most, as every transaction the platform builds for a custody or a node key. */
  const expectShortLived = (cbor: string | undefined) => {
    const view = readTransaction(cbor ?? "");
    expect((view.validToSlot ?? Infinity) - scene.world.chain.tip).toBeLessThanOrEqual(TEN_MINUTES);
    return view;
  };
  const statusOf = async (id: string) =>
    (await scene.get({ cookie: scene.exporter.cookie }, `/v1/listings/${id}`)).json<{ status: string }>()
      .status;

  it("refuses to enforce before enforceable_after, whoever asks and whatever the settings", async () => {
    const enforce = (headers: Record<string, string>) =>
      scene.post(headers, `/v1/titles/${scene.titleId}/enforce-transactions`, {
        newHolder: STRANGER_KEY.keyHash,
      });
    const early = expectProblem(await enforce(scene.bankA()), 409, "not-yet-enforceable");
    expect(early.detail).toContain(new Date(scene.enforceableAfter).toISOString());
    // One second before: still refused. The chain's tip is where the platform's clock is.
    const almost = scene.enforceableAfter - scene.world.now().getTime() - 1000;
    scene.world.advance(almost);
    expectProblem(await enforce(scene.bankA()), 409, "not-yet-enforceable");
    scene.world.advance(-almost);

    // Demo mode shortens nothing here: the same refusal from a platform that runs with it on.
    const demo = createTitleActions({
      db: scene.world.seeded.db,
      chain: scene.world.chain,
      contracts,
      slotConfig: PREPROD_SLOT_CONFIG,
      sponsor: scene.world.sponsor,
      custody: scene.world.custody,
      demoMode: true,
      now: () => scene.world.now(),
      random: (size) => Buffer.alloc(size, 0x44),
    });
    await expect(
      demo.enforce({
        bankOrganisationId: scene.world.org["bank-a"] ?? "",
        titleId: scene.titleId,
        newHolder: STRANGER_KEY.keyHash,
      }),
    ).rejects.toMatchObject({ slug: "not-yet-enforceable" });

    // Another bank, a person, a malformed key: none of them gets as far as the clock.
    expectProblem(await enforce(scene.bankB()), 403, "forbidden");
    expectProblem(await enforce(scene.exporter.headers), 403, "forbidden");
    expectProblem(
      await scene.post(scene.bankA(), `/v1/titles/${scene.titleId}/enforce-transactions`, {
        newHolder: "ab".repeat(27),
      }),
      400,
      "validation-error",
    );
    // Nothing was built for any of it.
    const built = await scene.world.seeded.database.admin.query(
      "select 1 from transactions where purpose = 'enforce'",
    );
    expect(built.rowCount).toBe(0);
  });

  it("closes a proposal that never reached Cardano without a transaction, for its seller only", async () => {
    listingId = await propose();
    const cancel = (headers: Record<string, string>) =>
      scene.post(headers, `/v1/listings/${listingId}/cancel`);
    expectProblem(await cancel(scene.importer.headers), 403, "forbidden");
    expectProblem(await cancel(scene.bankB()), 403, "forbidden");
    expectProblem(await cancel(scene.bankA()), 409, "conflict");
    const closed = await cancel(scene.exporter.headers);
    expect(closed.statusCode, closed.body).toBe(200);
    expect(closed.json()).toEqual({ listingId, status: "cancelled" });
    expect(await statusOf(listingId)).toBe("cancelled");
    // The lender cannot approve what its seller took back.
    expectProblem(
      await scene.post(scene.bankA(), `/v1/listings/${listingId}/approve`, { lenderAmount: 35_000 }),
      409,
      "conflict",
    );
    expectProblem(await cancel(scene.exporter.headers), 409, "conflict");
  });

  it(
    "lets the lender's node cancel a listing with its one-time key, and nobody who is not a party",
    async () => {
      listingId = await list();
      // While the title is listed, the pledge can be neither enforced nor released.
      for (const path of ["enforce-transactions", "release-pledge-transactions"]) {
        const body = path.startsWith("enforce") ? { newHolder: STRANGER_KEY.keyHash } : {};
        expectProblem(
          await scene.post(scene.bankA(), `/v1/titles/${scene.titleId}/${path}`, body),
          409,
          "cancel-listing-first",
        );
        // Another bank learns nothing but that the pledge is not its own.
        expectProblem(
          await scene.post(scene.bankB(), `/v1/titles/${scene.titleId}/${path}`, body),
          403,
          "forbidden",
        );
      }
      // The buyer and another bank may not cancel a listing that has not expired.
      expectProblem(
        await scene.post(scene.importer.headers, `/v1/listings/${listingId}/cancel`),
        403,
        "forbidden",
      );
      expectProblem(await scene.post(scene.bankB(), `/v1/listings/${listingId}/cancel`), 403, "forbidden");

      // The node asks through its own client and gets the CancelListing to check and sign.
      const client = scene.nodeClient(scene.world.seeded.keys["bank-a/bank-node"]);
      const pending = await client.cancelListing(listingId, "cancel:listing-1");
      expect(pending).toMatchObject({ status: "built" });
      const view = expectShortLived(pending.cbor);
      expect(view.requiredSigners).toEqual([LENDER_KEY.keyHash]);

      // A witness from any other key is refused; the lender's makes it complete.
      const wrong = await scene.lenderSigns(pending, STRANGER_KEY);
      expectProblem(wrong, 422, "invalid-witness");
      expect((await scene.lenderSigns(pending)).json()).toMatchObject({ status: "signed" });
      const landed = await scene.landAs("listing_cancelled", "pledged");
      expect(bodyHashOf(landed)).toBe(pending.txHash);
      // The pledge is where it was, with the same one-time key.
      expect(scene.titleOnChain()).toMatchObject({
        holder: scene.world.holderKey,
        status: { kind: "Pledged", pledge: { lender: LENDER_KEY.keyHash } },
      });
      expect(await statusOf(listingId)).toBe("cancelled");
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it(
    "lets the holder cancel through custody, approved by its member",
    async () => {
      listingId = await list();
      const cancelled = await scene.post(scene.exporter.headers, `/v1/listings/${listingId}/cancel`);
      expect(cancelled.statusCode, cancelled.body).toBe(201);
      const pending = cancelled.json<Pending & { transactionId: string }>();
      // Custody signed against the member's request; the sponsor signed last. Nothing is left to sign.
      expect(pending).toMatchObject({ status: "signed", transactionId: pending.id });
      expect(pending.requiredSigners).toEqual([
        { role: "holder", signed: true },
        { role: "feeSponsor", signed: true },
      ]);
      const landed = await scene.landAs("listing_cancelled", "pledged");
      expectShortLived(landed);
      expect(
        witnessesOf(landed)
          .map((witness) => keyHashOf(witness.publicKey))
          .sort(),
      ).toEqual([scene.world.holderKey, SPONSOR_KEY.keyHash].sort());
      expect(scene.titleOnChain().status.kind).toBe("Pledged");
      // A cancelled listing cannot be cancelled again: it is not the one on Cardano.
      expectProblem(
        await scene.post(scene.exporter.headers, `/v1/listings/${listingId}/cancel`),
        409,
        "conflict",
      );
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it(
    "releases the pledge on early repayment: the lender's key and the sponsor sign, the holder does not",
    async () => {
      const release = (headers: Record<string, string>) =>
        scene.post(headers, `/v1/titles/${scene.titleId}/release-pledge-transactions`);
      expectProblem(await release(scene.bankB()), 403, "forbidden");
      expectProblem(await release(scene.exporter.headers), 403, "forbidden");

      // The node asks through its own client: no body, the title's ID and an idempotency key.
      const client = scene.nodeClient(scene.world.seeded.keys["bank-a/bank-node"]);
      const pending = (await client.requestReleasePledgeTransaction(
        scene.titleId,
        "release-pledge:loan-1",
      )) as unknown as Pending;
      expect(pending).toMatchObject({ status: "built", purpose: "releasePledge", titleId: scene.titleId });
      // The same key again is the same transaction, not a second one.
      const again = await client.requestReleasePledgeTransaction(scene.titleId, "release-pledge:loan-1");
      expect(again.id).toBe(pending.id);
      expect(pending.requiredSigners).toEqual([
        { role: "lender", signed: false },
        { role: "feeSponsor", signed: false },
      ]);
      // The transaction asks for the lender's key and for no other: not the holder's.
      expect(expectShortLived(pending.cbor).requiredSigners).toEqual([LENDER_KEY.keyHash]);

      // Another bank's key cannot complete it, even through its own node.
      expectProblem(
        await scene.post(scene.bankB(), `/v1/transactions/${pending.id}/witnesses`, { witness: "a0" }),
        404,
        "not-found",
      );
      expect((await scene.lenderSigns(pending)).json()).toMatchObject({ status: "signed" });
      await scene.landAs("pledge_released", "active");
      expect(scene.titleOnChain()).toMatchObject({
        holder: scene.world.holderKey,
        status: { kind: "Active" },
      });

      // No pledge: nothing to release, nothing to enforce.
      expectProblem(await release(scene.bankA()), 409, "not-pledged");
      expectProblem(
        await scene.post(scene.bankA(), `/v1/titles/${scene.titleId}/enforce-transactions`, {
          newHolder: STRANGER_KEY.keyHash,
        }),
        409,
        "not-pledged",
      );
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it(
    "lets anyone cancel after the listing's end, with only the sponsor signing",
    async () => {
      // Pledged again, listed until tomorrow.
      const { enforceableAfter } = await scene.pledge();
      listingId = await list(scene.world.now().getTime() + DAY);
      expectProblem(await scene.post(scene.bankB(), `/v1/listings/${listingId}/cancel`), 403, "forbidden");

      scene.world.advance(DAY + 60_000);
      const cancelled = await scene.post(scene.bankB(), `/v1/listings/${listingId}/cancel`);
      expect(cancelled.statusCode, cancelled.body).toBe(201);
      const pending = cancelled.json<Pending>();
      expect(pending.status).toBe("signed");
      expect(pending.requiredSigners).toEqual([{ role: "feeSponsor", signed: true }]);
      const landed = await scene.landAs("listing_cancelled", "pledged");
      const view = expectShortLived(landed);
      // It cannot be valid before the listing's end.
      expect(view.validFromSlot).toBeGreaterThan(scene.world.chain.tip - 120);
      expect(view.requiredSigners).toEqual([]);
      expect(witnessesOf(landed).map((witness) => keyHashOf(witness.publicKey))).toEqual([
        SPONSOR_KEY.keyHash,
      ]);
      expect(scene.titleOnChain().status.kind).toBe("Pledged");

      // And now the pledge's time comes: the lender takes the title.
      const enforce = () =>
        scene.post(scene.bankA(), `/v1/titles/${scene.titleId}/enforce-transactions`, {
          newHolder: WALLET_KEY.keyHash,
        });
      expectProblem(await enforce(), 409, "not-yet-enforceable");
      scene.world.advance(enforceableAfter - scene.world.now().getTime() + 60_000);
      const built = await enforce();
      expect(built.statusCode, built.body).toBe(201);
      const enforcing = built.json<Pending>();
      expect(enforcing.requiredSigners).toEqual([
        { role: "lender", signed: false },
        { role: "feeSponsor", signed: false },
      ]);
      expect(expectShortLived(enforcing.cbor).requiredSigners).toEqual([LENDER_KEY.keyHash]);
      expect((await scene.lenderSigns(enforcing)).json()).toMatchObject({ status: "signed" });
      await scene.landAs("enforced", "active");
      expect(scene.titleOnChain()).toMatchObject({ holder: WALLET_KEY.keyHash, status: { kind: "Active" } });
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it("wrote no amount and no lender's name into any event, and no bill number into any log line", async () => {
    const events = await scene.world.seeded.database.admin.query<{ type: string; data: unknown }>(
      "select type, data from events",
    );
    for (const event of events.rows) expect(JSON.stringify(event.data)).not.toMatch(/Bank A|amount|35000/i);
    expect(scene.world.logs.text).not.toContain("DEMO 000");
  });
});
