import { enterpriseKeyAddress, readTransaction } from "@clearshade/cardano";
import { decodeTitleDatum, fromCbor } from "@clearshade/cardano/codecs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  contracts,
  LIFE_CYCLE_LIMIT_MS,
  payerWallet,
  SET_UP_LIMIT_MS,
  TUSD,
  warmUpBuilders,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { createPlatformClient } from "../../../bank-node/src/platform/client.js";
import { signedTransactionIds, submitTransaction } from "../../src/transactions/service.js";
import { bodyHashOf, splitTransaction, witnessesOf } from "../../src/transactions/tx-bytes.js";
import { bearer, call, EMAIL, freshAddress, signIn, type SignedIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  ISSUE_DATA,
  LENDER_KEY,
  multipartBody,
  NOW,
  STRANGER_KEY,
  TEST_PDF,
  titleWorld,
  WALLET_KEY,
  witnessSet,
  type World,
} from "./harness.js";

const found = await findTestDatabase();
const WEEK = 7 * 24 * 60 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;
const REPORT_HASH = "4e".repeat(32);

/*
 * Demo step 2:05 on the chain in memory: a pledged title is offered for an atomic swap, its lender
 * approves a share, and one Buy signed by the importer's own wallet pays the lender's one-time key
 * and the exporter and moves the title. Every transaction is built by the real builders; the
 * lender and the importer's wallet are fixed test keys that really sign; the node is this file.
 */
describe.skipIf(!found.ok)("selling a pledged title for tUSD-D", () => {
  let world: World;
  let carrier: SignedIn;
  let exporter: SignedIn;
  let importer: SignedIn;
  let key = 0;
  let titleId = "";
  let listingId = "";
  const walletAddress = enterpriseKeyAddress(WALLET_KEY.keyHash);
  const PRICE = 50_000n;
  const LENDER_SHARE = 35_000n;

  const idempotency = () => ({ "idempotency-key": `sale-test-${(key += 1)}-xxxxxxxx` });
  const bankA = () => bearer(world.seeded.keys["bank-a/bank-node"]);
  const bankB = () => bearer(world.seeded.keys["bank-b/bank-node"]);
  const post = (headers: Record<string, string>, url: string, payload: object) =>
    call(world.app, { method: "POST", url, headers: { ...headers, ...idempotency() }, payload });
  const get = (headers: Record<string, string>, url: string) =>
    call(world.app, { method: "GET", url, headers });
  /** The worker's `tx-submit`, with a node that takes everything and lets it land. */
  const submitAll = async () => {
    const landed: string[] = [];
    for (const id of await signedTransactionIds(world.seeded.db))
      await submitTransaction(
        {
          db: world.seeded.db,
          submitTx: (cbor) => {
            world.land(cbor);
            landed.push(cbor);
            return Promise.resolve(bodyHashOf(cbor));
          },
          tipSlot: () => world.chain.tipSlot(),
          isOutage: () => false,
          now: () => NOW,
        },
        id,
      );
    return landed;
  };
  /** What the indexer (#33) writes when it sees a transaction of the title. Here: by hand. */
  const indexed = async (kind: string, txHash: string, status: string, height: number) => {
    const admin = world.seeded.database.admin;
    await admin.query(
      "insert into title_events (title_id, kind, tx_hash, block_height, tx_index) values ($1, $2::title_event_kind, $3, $4, 0)",
      [titleId, kind, txHash, height],
    );
    await admin.query("update titles set status = $2::title_status where title_id = $1", [titleId, status]);
    await admin.query("update transactions set status = 'confirmed' where tx_hash = $1", [txHash]);
  };
  const stored = async (id: string) =>
    (
      await world.seeded.database.admin.query<{
        status: string;
        cbor_unsigned: string;
        tx_hash: string;
        sponsor_inputs: string[];
      }>("select status, cbor_unsigned, tx_hash, sponsor_inputs from transactions where id = $1", [id])
    ).rows[0];
  const titleOnChain = () => {
    const utxo = world.chain.utxos.find((item) =>
      item.output.amount.some((held) => held.unit === `${contracts.title.policyId}${titleId}`),
    );
    return decodeTitleDatum(fromCbor(utxo?.output.plutusData ?? ""));
  };

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    await warmUpBuilders();
    carrier = await signIn(world.app, EMAIL.carrier);
    exporter = await signIn(world.app, EMAIL.exporter);
    importer = await signIn(world.app, EMAIL.importer);
    const admin = world.seeded.database.admin;

    // The importer's own wallet, linked to its organisation, with ADA, tUSD-D and a collateral output.
    await admin.query(
      "insert into organisation_wallets (organisation_id, key_hash, address, linked_by_user) values ($1, $2, $3, $4)",
      [world.org["demo-imports-hamburg"], WALLET_KEY.keyHash, walletAddress, world.user[EMAIL.importer]],
    );
    const wallet = payerWallet(WALLET_KEY.keyHash, 60_000n);
    world.chain.utxos.push(...wallet.utxos, wallet.collateral);

    // A title, issued and landed.
    const body = multipartBody(
      { ...ISSUE_DATA, holderOrganisationId: world.org["demo-tea-exports"] },
      TEST_PDF,
    );
    const issued = await call(world.app, {
      method: "POST",
      url: "/v1/titles",
      headers: { ...carrier.headers, "content-type": body.contentType, ...idempotency() },
      payload: body.payload,
    });
    expect(issued.statusCode, issued.body).toBe(202);
    titleId = issued.json<{ titleId: string }>().titleId;
    const [mint] = await submitAll();
    await indexed("issued", bodyHashOf(mint ?? ""), "active", 1);

    // Pledged to Bank A's one-time key, through the platform.
    const check = await admin.query<{ id: string }>(
      `insert into ai_checks (title_id, requested_by, organisation_id, status, outcome, extraction, report_json,
         report_canonical, report_hash, signature, signer_public_key, ruleset_version, model_id, completed_at)
       values ($1, $2, $3, 'completed', 'pass', '{}', '{}', '{}', $4, $5, $6, 'test', 'test', now()) returning id`,
      [
        titleId,
        world.user[EMAIL.exporter],
        world.org["demo-tea-exports"],
        REPORT_HASH,
        "5b".repeat(64),
        "5c".repeat(32),
      ],
    );
    await admin.query(
      "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open')",
      [titleId, world.org["demo-tea-exports"], world.org["bank-a"], check.rows[0]?.id],
    );
    const pledge = await post(bankA(), `/v1/titles/${titleId}/pledge-transactions`, {
      lender: LENDER_KEY.keyHash,
      claimCommitment: "c1".repeat(32),
      reportHash: REPORT_HASH,
      enforceableAfter: Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK,
    });
    expect(pledge.statusCode, pledge.body).toBe(201);
    const pending = pledge.json<{ id: string; txHash: string }>();
    const witnessed = await post(bankA(), `/v1/transactions/${pending.id}/witnesses`, {
      witness: witnessSet([LENDER_KEY.witness(pending.txHash)]),
    });
    expect(witnessed.statusCode, witnessed.body).toBe(200);
    const [pledged] = await submitAll();
    await indexed("pledged", bodyHashOf(pledged ?? ""), "pledged", 2);
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await world?.close();
  });

  const listingBody = (changes: Record<string, unknown> = {}) => ({
    settlement: "atomic_swap",
    buyerOrganisationId: world.org["demo-imports-hamburg"],
    price: PRICE.toString(),
    expiresAt: NOW.getTime() + 3 * DAY,
    ...changes,
  });

  it("refuses a listing that is not the holder's, has no price, runs too long or goes to the holder", async () => {
    const propose = (who: SignedIn, body: object) =>
      post(who.headers, `/v1/titles/${titleId}/listings`, body);
    expectProblem(await propose(importer, listingBody()), 404, "not-found");
    expectProblem(await propose(carrier, listingBody()), 403, "forbidden");
    expectProblem(await propose(exporter, listingBody({ price: "0" })), 400, "validation-error");
    expectProblem(await propose(exporter, listingBody({ price: "-5" })), 400, "validation-error");
    expectProblem(
      await propose(exporter, listingBody({ expiresAt: NOW.getTime() - 1 })),
      400,
      "validation-error",
    );
    expectProblem(
      await propose(exporter, listingBody({ expiresAt: NOW.getTime() + 31 * DAY })),
      400,
      "validation-error",
    );
    expectProblem(
      await propose(exporter, listingBody({ buyerOrganisationId: world.org["demo-tea-exports"] })),
      400,
      "validation-error",
    );
    expectProblem(
      await propose(exporter, listingBody({ buyerOrganisationId: world.org["bank-a"] })),
      400,
      "validation-error",
    );
    expectProblem(
      await propose(exporter, listingBody({ buyerKeyHash: WALLET_KEY.keyHash })),
      400,
      "validation-error",
    );
    // The platform is never told a lender's share by the seller.
    expectProblem(await propose(exporter, listingBody({ lenderAmount: "1" })), 400, "validation-error");
    expectProblem(
      await propose(exporter, listingBody({ lenderWaivesProceeds: true })),
      400,
      "validation-error",
    );
    expect((await world.seeded.database.admin.query("select 1 from listings")).rowCount).toBe(0);
  });

  it("a pledged title is only proposed: nothing is built, and its lender alone is asked", async () => {
    const response = await post(exporter.headers, `/v1/titles/${titleId}/listings`, listingBody());
    expect(response.statusCode, response.body).toBe(201);
    const started = response.json<{ listingId: string; status: string; transactionId?: string }>();
    expect(started).toMatchObject({ status: "awaiting_lender" });
    expect(started.transactionId).toBeUndefined();
    listingId = started.listingId;

    const row = (await world.seeded.database.admin.query<Record<string, unknown>>("select * from listings"))
      .rows[0];
    expect(row).toMatchObject({
      mode: "atomic_swap",
      price: PRICE.toString(),
      lender_amount: null,
      pledged: true,
      status: "awaiting_lender",
    });
    // Bank A, whose pledge the title carries, is asked. Nobody else hears of it.
    const events = await world.seeded.database.admin.query<{ audience_org_id: string; data: unknown }>(
      "select audience_org_id, data from events where type = 'listing.approval_requested'",
    );
    expect(events.rows).toEqual([{ audience_org_id: world.org["bank-a"], data: { listingId } }]);

    // The seller sees its proposal; the buyer sees no offer yet; another bank sees nothing.
    const own = (await get({ cookie: exporter.cookie }, "/v1/listings?seller=me")).json<{
      items: { id: string; status: string }[];
    }>();
    expect(own.items).toMatchObject([{ id: listingId, status: "awaiting_lender", pledged: true }]);
    const offers = (await get({ cookie: importer.cookie }, `/v1/listings?buyer=${WALLET_KEY.keyHash}`)).json<{
      items: unknown[];
    }>();
    expect(offers.items).toEqual([]);
    expect((await get(bankB(), "/v1/listings")).json()).toEqual({ listings: [] });
    expectProblem(await get(bankB(), `/v1/listings/${listingId}`), 404, "not-found");
  });

  it("the lender's node reads the proposal with its own client, approves its share and signs the List", async () => {
    const client = createPlatformClient({
      baseUrl: "http://platform.test",
      apiKey: world.seeded.keys["bank-a/bank-node"] ?? "",
      attempts: 1,
      fetch: async (url, init) => {
        const target = new URL(url);
        const response = await world.app.inject({
          method: init.method === "POST" ? "POST" : "GET",
          url: `${target.pathname}${target.search}`,
          headers: init.headers as Record<string, string>,
          remoteAddress: freshAddress(),
          ...(typeof init.body === "string" ? { payload: init.body } : {}),
        });
        return new Response(response.statusCode === 204 ? null : response.body, {
          status: response.statusCode,
          headers: { "content-type": String(response.headers["content-type"] ?? "application/json") },
        });
      },
    });
    // The listing, as the node's client reads it: all of it public on Cardano once listed.
    expect(await client.getListings()).toMatchObject([
      {
        id: listingId,
        titleId,
        mode: "atomic_swap",
        buyer: WALLET_KEY.keyHash,
        price: Number(PRICE),
        expiresAt: NOW.getTime() + 3 * DAY,
      },
    ]);

    // Another bank cannot approve; a share above the price is refused; a share of 0 is not built unless the lender says so.
    expectProblem(
      await post(bankB(), `/v1/listings/${listingId}/approve`, { lenderAmount: 1 }),
      404,
      "not-found",
    );
    expectProblem(
      await post(bankA(), `/v1/listings/${listingId}/approve`, { lenderAmount: Number(PRICE) + 1 }),
      400,
      "validation-error",
    );
    expectProblem(
      await post(bankA(), `/v1/listings/${listingId}/approve`, { termsHash: "74".repeat(32) }),
      400,
      "validation-error",
    );
    const zero = expectProblem(
      await post(bankA(), `/v1/listings/${listingId}/approve`, { lenderAmount: 0 }),
      422,
      "title-state",
    );
    expect(zero.detail).toMatch(/lenderWaivesProceeds/);

    const pending = await client.approveListing(
      listingId,
      { lenderAmount: Number(LENDER_SHARE) },
      "list:approval-1",
    );
    expect(pending).toMatchObject({ status: "built" });
    // The List the node is asked to sign: exactly the approved terms, the pledge carried over.
    const view = readTransaction(pending.cbor ?? "");
    expect([...view.requiredSigners].sort()).toEqual([world.holderKey, LENDER_KEY.keyHash].sort());
    const listedOutput = view.outputs.find((output) =>
      Object.keys(output.assets).some((unit) => unit.endsWith(titleId)),
    );
    expect(decodeTitleDatum(fromCbor(listedOutput?.inlineDatum ?? ""))).toMatchObject({
      holder: world.holderKey,
      status: {
        kind: "Listed",
        pledge: { lender: LENDER_KEY.keyHash },
        terms: {
          buyer: WALLET_KEY.keyHash,
          settlement: { kind: "AtomicSwap", price: PRICE, lenderAmount: LENDER_SHARE },
        },
      },
    });

    const signed = await client.postWitness(
      pending.id,
      witnessSet([LENDER_KEY.witness(pending.txHash ?? "")]),
      "list:witness-1",
    );
    expect(signed.status).toBe("signed");
    const [list] = await submitAll();
    expect(titleOnChain().status.kind).toBe("Listed");
    await indexed("listed", bodyHashOf(list ?? ""), "listed", 3);
    expect(
      (await world.seeded.database.admin.query("select lender_amount, status from listings")).rows[0],
    ).toEqual({
      lender_amount: LENDER_SHARE.toString(),
      status: "listed",
    });
  });

  it("shows the buyer the offer, without the lender: the price, its split, the seller's name", async () => {
    const offers = (await get({ cookie: importer.cookie }, `/v1/listings?buyer=${WALLET_KEY.keyHash}`)).json<{
      items: Record<string, unknown>[];
    }>();
    expect(offers.items).toMatchObject([
      {
        id: listingId,
        titleId,
        settlement: "atomic_swap",
        status: "open",
        pledged: true,
        price: PRICE.toString(),
        lenderAmount: LENDER_SHARE.toString(),
        buyer: { keyHash: WALLET_KEY.keyHash },
        seller: { name: "Demo Tea Exports (Colombo)" },
      },
    ]);
    const one = await get({ cookie: importer.cookie }, `/v1/listings/${listingId}`);
    expect(one.statusCode, one.body).toBe(200);
    // Nothing the buyer is sent names the lender: not its organisation, not its name.
    for (const text of [JSON.stringify(offers), one.body]) {
      expect(text).not.toContain(world.org["bank-a"]);
      expect(text).not.toMatch(/Bank A/i);
    }
    // A key that is not the caller's shows nothing, and someone who is no party gets 404.
    expect(
      (await get({ cookie: exporter.cookie }, `/v1/listings?buyer=${WALLET_KEY.keyHash}`)).json(),
    ).toEqual({ items: [] });
    expectProblem(await get({ cookie: carrier.cookie }, `/v1/listings/${listingId}`), 403, "forbidden");
  });

  describe("the Buy", () => {
    const buy = (who: SignedIn, body: object = { changeAddress: walletAddress }) =>
      post(who.headers, `/v1/listings/${listingId}/buy-transaction`, body);
    let built: { transactionId: string; unsignedTx: string; txHash: string; validTo: string };

    it("is built only for the buyer, and only from the buyer's own key", async () => {
      expectProblem(await buy(exporter), 403, "forbidden");
      // Another address than the offered key's: the wallet that pays must be the buyer.
      expectProblem(
        await buy(importer, { changeAddress: enterpriseKeyAddress(STRANGER_KEY.keyHash) }),
        400,
        "validation-error",
      );
      expectProblem(await buy(importer, { changeAddress: "addr1qmainnet" }), 400, "validation-error");
      // The wallet's outputs are never taken from the caller.
      expectProblem(
        await buy(importer, { changeAddress: walletAddress, utxos: [] }),
        400,
        "validation-error",
      );
      expectProblem(
        await buy(importer, { changeAddress: walletAddress, collateral: {} }),
        400,
        "validation-error",
      );
      expect(
        (await world.seeded.database.admin.query("select 1 from transactions where purpose = 'buy'"))
          .rowCount,
      ).toBe(0);
    });

    it("says how much is missing when the wallet cannot pay", async () => {
      // The wallet's tUSD-D is somewhere else for a moment.
      const kept = world.chain.utxos;
      world.chain.utxos = kept.filter((utxo) => !utxo.output.amount.some((held) => held.unit === TUSD));
      try {
        const problem = expectProblem(await buy(importer), 422, "insufficient-funds");
        expect(problem.detail).toContain(PRICE.toString());
      } finally {
        world.chain.utxos = kept;
      }
    });

    it("pays the lender's one-time key and the exporter from the importer's wallet alone, and moves the title", async () => {
      const response = await buy(importer, { changeAddress: walletAddress, usedAddresses: [walletAddress] });
      expect(response.statusCode, response.body).toBe(201);
      built = response.json<typeof built>();

      // What the wallet is shown is exactly what the platform stored.
      const row = await stored(built.transactionId);
      expect(built.unsignedTx).toBe(row?.cbor_unsigned);
      expect(bodyHashOf(built.unsignedTx)).toBe(built.txHash);
      expect(row).toMatchObject({ status: "built", tx_hash: built.txHash, sponsor_inputs: [] });
      expect(new Date(built.validTo).getTime() - NOW.getTime()).toBeLessThanOrEqual(10 * 60_000);

      const view = readTransaction(built.unsignedTx);
      // The buyer is the only signer, and every input and the collateral are the wallet's own.
      expect(view.requiredSigners).toEqual([WALLET_KEY.keyHash]);
      const walletRefs = new Set(
        world.chain.utxos
          .filter((utxo) => utxo.output.address === walletAddress)
          .map((utxo) => `${utxo.input.txHash}#${utxo.input.outputIndex}`),
      );
      const titleRef = world.chain.utxos.find((utxo) =>
        utxo.output.amount.some((held) => held.unit === `${contracts.title.policyId}${titleId}`),
      )?.input;
      for (const input of view.inputs)
        expect(
          walletRefs.has(`${input.txHash}#${input.outputIndex}`) ||
            (input.txHash === titleRef?.txHash && input.outputIndex === titleRef.outputIndex),
        ).toBe(true);
      for (const input of view.collateral)
        expect(walletRefs.has(`${input.txHash}#${input.outputIndex}`)).toBe(true);
      // 35,000 to the lender's one-time key, 15,000 to the exporter's key, the title to the buyer.
      const paid = (keyHash: string) =>
        view.outputs
          .filter((output) => output.address === enterpriseKeyAddress(keyHash))
          .reduce((sum, output) => sum + (output.assets[TUSD] ?? 0n), 0n);
      expect(paid(LENDER_KEY.keyHash)).toBe(LENDER_SHARE);
      expect(paid(world.holderKey)).toBe(PRICE - LENDER_SHARE);
      const titleOutput = view.outputs.find((output) =>
        Object.keys(output.assets).some((unit) => unit.endsWith(titleId)),
      );
      expect(decodeTitleDatum(fromCbor(titleOutput?.inlineDatum ?? ""))).toMatchObject({
        holder: WALLET_KEY.keyHash,
        status: { kind: "Active" },
      });

      // The importer follows it; nobody else can see it.
      const seen = await get({ cookie: importer.cookie }, `/v1/transactions/${built.transactionId}`);
      expect(seen.json()).toMatchObject({
        purpose: "buy",
        status: "built",
        requiredSigners: [{ role: "buyer", signed: false }],
      });
      expectProblem(await get(bankA(), `/v1/transactions/${built.transactionId}`), 404, "not-found");
    });

    it("refuses a witness over a changed transaction, or by another key, and keeps the stored bytes", async () => {
      const before = await stored(built.transactionId);
      const witness = (who: Record<string, string>, payload: object) =>
        post(who, `/v1/transactions/${built.transactionId}/witnesses`, payload);
      // The wallet signed something else: the same transaction with one byte of its body changed.
      const parts = splitTransaction(built.unsignedTx);
      const body = Buffer.from(parts.body);
      body[body.length - 1] = (body[body.length - 1] ?? 0) ^ 1;
      const changed = Buffer.concat([
        Uint8Array.of(0x84),
        body,
        parts.witnessSet,
        parts.isValid,
        parts.auxiliaryData,
      ]).toString("hex");
      expect(bodyHashOf(changed)).not.toBe(built.txHash);
      expectProblem(
        await witness(importer.headers, {
          witnessSet: witnessSet([WALLET_KEY.witness(bodyHashOf(changed))]),
        }),
        422,
        "invalid-witness",
      );
      // A key that is not the buyer's, with a good signature over the right transaction.
      expectProblem(
        await witness(importer.headers, { witnessSet: witnessSet([STRANGER_KEY.witness(built.txHash)]) }),
        422,
        "invalid-witness",
      );
      // The right witness from the wrong organisation: to it the transaction does not exist.
      expectProblem(
        await witness(exporter.headers, { witnessSet: witnessSet([WALLET_KEY.witness(built.txHash)]) }),
        404,
        "not-found",
      );
      // A whole signed transaction is not a witness set.
      expectProblem(
        await witness(importer.headers, { witnessSet: built.unsignedTx }),
        422,
        "invalid-witness",
      );
      expect(await stored(built.transactionId)).toEqual(before);
    });

    it("takes the wallet's witness, and the node gets the stored body with that one witness", async () => {
      const sponsorSigned = world.sponsor.signed;
      const response = await post(importer.headers, `/v1/transactions/${built.transactionId}/witnesses`, {
        witnessSet: witnessSet([WALLET_KEY.witness(built.txHash)], true),
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        status: "signed",
        requiredSigners: [{ role: "buyer", signed: true }],
      });
      // Neither custody nor the fee sponsor had any part in it.
      expect(world.sponsor.signed).toBe(sponsorSigned);

      const [sent] = await submitAll();
      expect(Buffer.from(splitTransaction(sent ?? "").body).toString("hex")).toBe(
        Buffer.from(splitTransaction(built.unsignedTx).body).toString("hex"),
      );
      expect(witnessesOf(sent ?? "").map((item) => item.publicKey)).toEqual([WALLET_KEY.publicKey]);
      // On the chain in memory: the title is the importer's, Active, with no pledge.
      expect(titleOnChain()).toMatchObject({ holder: WALLET_KEY.keyHash, status: { kind: "Active" } });
      await indexed("sold", built.txHash, "active", 4);
      await world.seeded.database.admin.query("update titles set holder_key_hash = $2 where title_id = $1", [
        titleId,
        WALLET_KEY.keyHash,
      ]);

      const listing = (await get({ cookie: exporter.cookie }, `/v1/listings/${listingId}`)).json<{
        status: string;
      }>();
      expect(listing.status).toBe("sold");
      // The importer now holds it with its own wallet, and is a party to it.
      const held = (await get({ cookie: importer.cookie }, `/v1/titles?holder=${WALLET_KEY.keyHash}`)).json<{
        items: { id: string }[];
      }>();
      expect(held.items.map((item) => item.id)).toEqual([titleId]);
    });
  });

  it(
    "an unpledged title is listed at once, with nothing for a lender, signed by custody and the sponsor",
    async () => {
      const body = multipartBody(
        { ...ISSUE_DATA, blNumber: "DEMO 000777", holderOrganisationId: world.org["demo-tea-exports"] },
        TEST_PDF,
      );
      const issued = await call(world.app, {
        method: "POST",
        url: "/v1/titles",
        headers: { ...carrier.headers, "content-type": body.contentType, ...idempotency() },
        payload: body.payload,
      });
      const second = issued.json<{ titleId: string }>().titleId;
      await submitAll();
      const response = await post(exporter.headers, `/v1/titles/${second}/listings`, listingBody());
      expect(response.statusCode, response.body).toBe(201);
      const started = response.json<{ listingId: string; status: string; transactionId: string }>();
      expect(started.status).toBe("pending");
      const row = await stored(started.transactionId);
      expect(row?.status).toBe("signed");
      const view = readTransaction(row?.cbor_unsigned ?? "");
      const output = view.outputs.find((item) =>
        Object.keys(item.assets).some((unit) => unit.endsWith(second)),
      );
      expect(decodeTitleDatum(fromCbor(output?.inlineDatum ?? ""))).toMatchObject({
        status: {
          kind: "Listed",
          pledge: null,
          terms: { settlement: { kind: "AtomicSwap", price: PRICE, lenderAmount: 0n } },
        },
      });
      // Listing it again while that List is on its way is refused once it has landed.
      await submitAll();
      expectProblem(
        await post(exporter.headers, `/v1/titles/${second}/listings`, listingBody()),
        422,
        "title-state",
      );
    },
    LIFE_CYCLE_LIMIT_MS,
  );

  it("keeps no Mode A amount, and names no lender in any event", async () => {
    // Acceptance criterion 5, as SQL: no listing of a pledged title holds Mode A terms, and none can.
    const admin = world.seeded.database.admin;
    const offending = await admin.query("select id from listings where pledged and mode_a_terms is not null");
    expect(offending.rowCount).toBe(0);
    const refused = await admin
      .query(
        `insert into listings (title_id, mode, buyer_key_hash, expires_at, buyer_bank_key_hash, terms_hash, status, pledged, mode_a_terms)
         values ($1, 'bank_confirmed', $2, 1, $2, $3, 'listed', true, '{"price": 5}')`,
        [titleId, WALLET_KEY.keyHash, "74".repeat(32)],
      )
      .then(
        () => "stored",
        (error: unknown) => (error as { code?: string }).code,
      );
    expect(refused).toBe("23514");
    // A bank-confirmed listing has no price column to fill, pledged or not.
    const priced = await admin
      .query(
        `insert into listings (title_id, mode, buyer_key_hash, expires_at, buyer_bank_key_hash, terms_hash, status, price)
         values ($1, 'bank_confirmed', $2, 1, $2, $3, 'listed', 5)`,
        [titleId, WALLET_KEY.keyHash, "74".repeat(32)],
      )
      .then(
        () => "stored",
        (error: unknown) => (error as { code?: string }).code,
      );
    expect(priced).toBe("23514");

    // No event tells anyone but Bank A that Bank A is involved, and no event carries an amount.
    const events = await admin.query<{ audience_org_id: string; type: string; data: unknown }>(
      "select audience_org_id, type, data from events",
    );
    for (const event of events.rows) {
      expect(JSON.stringify(event.data)).not.toMatch(/Bank A|amount/i);
      if (event.audience_org_id !== world.org["bank-a"])
        expect(JSON.stringify(event)).not.toContain(world.org["bank-a"]);
    }
  });
});
