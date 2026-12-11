import { enterpriseKeyAddress, readTransaction } from "@clearshade/cardano";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { LIFE_CYCLE_LIMIT_MS, SET_UP_LIMIT_MS } from "../../../../packages/cardano/test/chain-fixture.js";
import { keyHashOf, witnessesOf } from "../../src/transactions/tx-bytes.js";
import { bearer, EMAIL, signIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { SPONSOR_KEY, STRANGER_KEY, WALLET_KEY, witnessSet } from "./harness.js";
import { DAY, issuedScene, type IssuedScene } from "./pledged-scene.js";

const found = await findTestDatabase();
const MINUTE = 60_000;

type Approved = { transactionId: string; txHash: string; holderSigns: string };
type ForWallet = { transactionId: string; unsignedTx: string; txHash: string; validTo: string };

const count = async (scene: IssuedScene, sql: string) =>
  (await scene.world.seeded.database.admin.query(sql)).rowCount;
const transaction = async (scene: IssuedScene, id: string) =>
  (
    await scene.world.seeded.database.admin.query<{ status: string; cbor_unsigned: string }>(
      "select status, cbor_unsigned from transactions where id = $1",
      [id],
    )
  ).rows[0];

/*
 * Surrender (#43), on the chain in memory with the real builder: the holder asks, the carrier
 * approves, and only then is anything built or signed.
 */
describe.skipIf(!found.ok)("surrendering a title held in custody", () => {
  let scene: IssuedScene;
  let surrenderRequestId = "";
  const surrender = (headers: Record<string, string>, body: object = {}) =>
    scene.post(headers, `/v1/titles/${scene.titleId}/surrender`, body);

  beforeAll(async () => {
    if (!found.ok) return;
    scene = await issuedScene(found.url);
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  it(
    "refuses a pledged title, and everyone but the holder",
    async () => {
      await scene.pledge();
      expectProblem(await surrender(scene.exporter.headers), 422, "title-state");
      // The loan is repaid and the pledge released: the title is Active again.
      const release = await scene.post(
        scene.bankA(),
        `/v1/titles/${scene.titleId}/release-pledge-transactions`,
      );
      expect((await scene.lenderSigns(release.json<{ id: string; txHash: string }>())).statusCode).toBe(200);
      await scene.landAs("pledge_released", "active");

      expectProblem(await surrender(scene.importer.headers), 404, "not-found");
      // The carrier does not ask for its own title back, and a key asks for nothing.
      expectProblem(await surrender(scene.carrier.headers), 403, "forbidden");
      expectProblem(await surrender(scene.bankA()), 403, "forbidden");
      expectProblem(
        await surrender(bearer(scene.world.seeded.keys["demo-ocean-line/carrier-simulator"])),
        403,
        "forbidden",
      );
      expect(await count(scene, "select 1 from surrender_requests")).toBe(0);
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it("records the holder's request and tells the carrier, without building or signing anything", async () => {
    const asked = await surrender(scene.exporter.headers);
    expect(asked.statusCode, asked.body).toBe(201);
    const body = asked.json<{ requestId: string; requestedAt: string }>();
    expect(body.requestedAt).toBe(scene.world.now().toISOString());
    surrenderRequestId = body.requestId;

    expect(await count(scene, "select 1 from transactions where purpose = 'surrender'")).toBe(0);
    expect(await count(scene, "select 1 from custody_intents where action::text like '%surrender'")).toBe(0);
    const events = await scene.world.seeded.database.admin.query<{ audience_org_id: string; data: unknown }>(
      "select audience_org_id, data from events where type = 'surrender.requested'",
    );
    expect(events.rows).toEqual([
      { audience_org_id: scene.world.org["demo-ocean-line"], data: { requestId: surrenderRequestId } },
    ]);
    // One request at a time; and the portals show the title as waiting for the carrier.
    expectProblem(await surrender(scene.exporter.headers), 409, "conflict");
    const titles = await scene.get({ cookie: scene.exporter.cookie }, "/v1/titles");
    expect(titles.json<{ items: unknown[] }>().items).toMatchObject([
      { id: scene.titleId, status: "surrender_requested", surrenderRequest: { id: surrenderRequestId } },
    ]);
  });

  it(
    "builds the Surrender when the carrier's member approves, days later, and both custody keys sign",
    async () => {
      // Three days pass while the carrier decides. Nothing was opened, so nothing has run out.
      scene.world.advance(3 * DAY);
      const carrier = await signIn(scene.world.app, EMAIL.carrier);
      const exporter = await signIn(scene.world.app, EMAIL.exporter);
      const approve = (headers: Record<string, string>, requestId = surrenderRequestId) =>
        surrender(headers, { approve: true, requestId });
      // The holder cannot approve its own request; a key cannot approve; another request is not this one.
      expectProblem(await approve(exporter.headers), 403, "forbidden");
      expectProblem(
        await approve(bearer(scene.world.seeded.keys["demo-ocean-line/carrier-simulator"])),
        403,
        "forbidden",
      );
      expectProblem(await approve(carrier.headers, "7d5e1f0a-3b9c-4c1d-8e2f-5a6b7c8d9e0f"), 404, "not-found");
      expect(await count(scene, "select 1 from transactions where purpose = 'surrender'")).toBe(0);

      const approved = await approve(carrier.headers);
      expect(approved.statusCode, approved.body).toBe(202);
      const body = approved.json<Approved>();
      expect(body.holderSigns).toBe("custody");
      // Two approvals, opened at the approval: the carrier's by its member, the holder's by the member who asked.
      const intents = await scene.world.seeded.database.admin.query<{
        action: string;
        approved_by_user_id: string;
        created_at: Date;
      }>(
        "select action, approved_by_user_id, created_at from custody_intents where action::text like '%surrender' order by action",
      );
      expect(intents.rows).toEqual([
        {
          action: "request_surrender",
          approved_by_user_id: scene.world.user[EMAIL.exporter],
          created_at: scene.world.now(),
        },
        {
          action: "approve_surrender",
          approved_by_user_id: scene.world.user[EMAIL.carrier],
          created_at: scene.world.now(),
        },
      ]);
      expect((await transaction(scene, body.transactionId))?.status).toBe("signed");

      const landed = await scene.landAs("surrendered", "surrendered");
      expect(
        witnessesOf(landed)
          .map((witness) => keyHashOf(witness.publicKey))
          .sort(),
      ).toEqual([scene.world.holderKey, scene.world.carrierKey, SPONSOR_KEY.keyHash].sort());
      // The token is burnt: the title exists nowhere on the chain.
      expect(scene.titleExists()).toBe(false);
      expect(Object.values(readTransaction(landed).mint)).toEqual([-1n]);

      const told = await scene.world.seeded.database.admin.query<{ audience_org_id: string; data: unknown }>(
        "select audience_org_id, data from events where type = 'surrender.approved'",
      );
      expect(told.rows).toEqual([
        {
          audience_org_id: scene.world.org["demo-tea-exports"],
          data: { requestId: surrenderRequestId, transactionId: body.transactionId },
        },
      ]);
      expectProblem(await approve(carrier.headers), 409, "conflict");
    },
    LIFE_CYCLE_LIMIT_MS,
  );
});

describe.skipIf(!found.ok)("surrendering a title held by the holder's own wallet", () => {
  let scene: IssuedScene;
  const surrender = (headers: Record<string, string>, body: object = {}) =>
    scene.post(headers, `/v1/titles/${scene.titleId}/surrender`, body);
  const forWallet = (headers: Record<string, string>) =>
    scene.post(headers, `/v1/titles/${scene.titleId}/surrender-transaction`);
  const walletSigns = (pending: ForWallet, signer = WALLET_KEY) =>
    scene.post(scene.importer.headers, `/v1/transactions/${pending.transactionId}/witnesses`, {
      witnessSet: witnessSet([signer.witness(pending.txHash)]),
    });

  beforeAll(async () => {
    if (!found.ok) return;
    scene = await issuedScene(found.url);
    // The exporter endorses the title to the importer's own wallet key.
    const moved = await scene.post(scene.exporter.headers, `/v1/titles/${scene.titleId}/transfer`, {
      newHolder: WALLET_KEY.keyHash,
    });
    expect(moved.statusCode, moved.body).toBe(202);
    await scene.landAs("transferred", "active", WALLET_KEY.keyHash);
    expect(scene.titleOnChain().holder).toBe(WALLET_KEY.keyHash);
  }, SET_UP_LIMIT_MS + LIFE_CYCLE_LIMIT_MS);
  afterAll(async () => {
    await scene?.world.close();
  });

  it(
    "names the transaction for the wallet when the carrier approves, and custody signs for the carrier only",
    async () => {
      // The exporter no longer holds it; the importer does, with its linked wallet.
      expectProblem(await surrender(scene.exporter.headers), 404, "not-found");
      expectProblem(await forWallet(scene.importer.headers), 409, "conflict");
      const asked = await surrender(scene.importer.headers);
      expect(asked.statusCode, asked.body).toBe(201);
      const { requestId } = asked.json<{ requestId: string }>();
      expectProblem(await forWallet(scene.importer.headers), 409, "conflict");

      const approved = await surrender(scene.carrier.headers, { approve: true, requestId });
      expect(approved.statusCode, approved.body).toBe(202);
      const body = approved.json<Approved>();
      expect(body.holderSigns).toBe("wallet");
      // No custody approval stands for the holder: it is not in custody.
      const intents = await scene.world.seeded.database.admin.query<{ action: string }>(
        "select action from custody_intents where action::text like '%surrender'",
      );
      expect(intents.rows).toEqual([{ action: "approve_surrender" }]);
      expect((await transaction(scene, body.transactionId))?.status).toBe("built");

      // The wallet is shown exactly the stored bytes, and the list of its titles names the transaction.
      const shown = await forWallet(scene.importer.headers);
      expect(shown.statusCode, shown.body).toBe(201);
      const pending = shown.json<ForWallet>();
      expect(pending.transactionId).toBe(body.transactionId);
      expect(pending.unsignedTx).toBe((await transaction(scene, body.transactionId))?.cbor_unsigned);
      const view = readTransaction(pending.unsignedTx);
      expect([...view.requiredSigners].sort()).toEqual([WALLET_KEY.keyHash, scene.world.carrierKey].sort());
      expect((view.validToSlot ?? 0) - scene.world.chain.tip).toBeLessThanOrEqual(10 * 60);
      // Nothing of the wallet is spent: the fee sponsor pays.
      const walletAddress = enterpriseKeyAddress(WALLET_KEY.keyHash);
      for (const input of view.inputs) {
        const [spent] = await scene.world.chain.fetchUTxOs(input.txHash, input.outputIndex);
        expect(spent?.output.address).not.toBe(walletAddress);
      }
      const held = await scene.get(
        { cookie: scene.importer.cookie },
        `/v1/titles?holder=${WALLET_KEY.keyHash}`,
      );
      expect(held.json<{ items: unknown[] }>().items).toMatchObject([
        { id: scene.titleId, surrenderTransactionId: body.transactionId },
      ]);
      // Nobody else is given it.
      expectProblem(await forWallet(scene.exporter.headers), 404, "not-found");
      expectProblem(await forWallet(scene.carrier.headers), 403, "forbidden");

      // The wallet takes its time. The transaction lapses; it is not extended, a new one is built
      // on the carrier's approval of the same request.
      scene.world.advance(11 * MINUTE);
      const fresh = (await forWallet(scene.importer.headers)).json<ForWallet>();
      expect(fresh.transactionId).not.toBe(pending.transactionId);
      expect(fresh.txHash).not.toBe(pending.txHash);
      expect(Date.parse(fresh.validTo)).toBeGreaterThan(Date.parse(pending.validTo));
      // The same request again is the same transaction.
      expect((await forWallet(scene.importer.headers)).json<ForWallet>().transactionId).toBe(
        fresh.transactionId,
      );

      // Another key's signature is refused, and so is the wallet's over the lapsed transaction's ID.
      expectProblem(await walletSigns(fresh, STRANGER_KEY), 422, "invalid-witness");
      expectProblem(await walletSigns({ ...fresh, txHash: pending.txHash }), 422, "invalid-witness");
      const signed = await walletSigns(fresh);
      expect(signed.statusCode, signed.body).toBe(200);
      expect(signed.json()).toMatchObject({ status: "signed" });

      const landed = await scene.landAs("surrendered", "surrendered");
      expect(landed.startsWith(fresh.unsignedTx.slice(0, 2))).toBe(true);
      expect(
        witnessesOf(landed)
          .map((witness) => keyHashOf(witness.publicKey))
          .sort(),
      ).toEqual([WALLET_KEY.keyHash, scene.world.carrierKey, SPONSOR_KEY.keyHash].sort());
      expect(scene.titleExists()).toBe(false);
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it("put no bill number in any event or log line", async () => {
    const events = await scene.world.seeded.database.admin.query<{ data: unknown }>(
      "select data from events",
    );
    for (const event of events.rows) expect(JSON.stringify(event.data)).not.toContain("DEMO 000");
    expect(scene.world.logs.text).not.toContain("DEMO 000");
  });
});
