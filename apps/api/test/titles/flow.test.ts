import { readTransaction } from "@clearshade/cardano";
import { decodeTitleDatum, fromCbor } from "@clearshade/cardano/codecs";
import { normaliseBlNumber } from "@clearshade/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  LIFE_CYCLE_LIMIT_MS,
  SET_UP_LIMIT_MS,
  warmUpBuilders,
} from "../../../../packages/cardano/test/chain-fixture.js";
import { signedTransactionIds, submitTransaction } from "../../src/transactions/service.js";
import { bodyHashOf, splitTransaction, verifyWitness, witnessesOf } from "../../src/transactions/tx-bytes.js";
import { auditRows, bearer, call, EMAIL, signIn, type SignedIn } from "../auth/harness.js";
import { dumpEverything, findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import {
  ISSUE_DATA,
  LENDER_KEY,
  multipartBody,
  NOW,
  POOL,
  SPONSOR_KEY,
  STRANGER_KEY,
  TEST_PDF,
  titleWorld,
  witnessSet,
  type World,
} from "./harness.js";

const found = await findTestDatabase();
const WEEK = 7 * 24 * 60 * 60 * 1000;
const REPORT_HASH = "4e".repeat(32);

type Pending = {
  id: string;
  status: string;
  cbor?: string;
  txHash?: string;
  purpose: string;
  requiredSigners: { role: string; signed: boolean }[];
  validTo?: string;
  error?: { title: string; detail?: string; nodeMessage?: string };
};

/*
 * The whole path of #32 over HTTP: the real builders on a chain in memory, the real custody and its
 * policy, a fee sponsor and a lender that really sign (fixed test keys), and a node that is a
 * function of this file. Each test continues from the chain the one before it left.
 */
describe.skipIf(!found.ok)("titles: issue, transfer, pledge", () => {
  let world: World;
  let carrier: SignedIn;
  let exporter: SignedIn;
  let importer: SignedIn;
  let key = 0;
  let titleId = "";

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    carrier = await signIn(world.app, EMAIL.carrier);
    exporter = await signIn(world.app, EMAIL.exporter);
    importer = await signIn(world.app, EMAIL.importer);
    await warmUpBuilders();
  }, SET_UP_LIMIT_MS);
  afterAll(async () => {
    await world?.close();
  });

  const idempotency = () => ({ "idempotency-key": `test-key-${(key += 1)}-${"x".repeat(8)}` });
  const bankA = () => bearer(world.seeded.keys["bank-a/bank-node"]);
  const bankB = () => bearer(world.seeded.keys["bank-b/bank-node"]);
  const data = (changes: Record<string, unknown> = {}) => ({
    ...ISSUE_DATA,
    holderOrganisationId: world.org["demo-tea-exports"],
    ...changes,
  });
  const issue = (
    who: SignedIn,
    body: ReturnType<typeof multipartBody>,
    headers: Record<string, string> = idempotency(),
  ) =>
    call(world.app, {
      method: "POST",
      url: "/v1/titles",
      headers: { ...who.headers, "content-type": body.contentType, ...headers },
      payload: body.payload,
    });
  const transaction = async (id: string, headers: Record<string, string>) => {
    const response = await call(world.app, { method: "GET", url: `/v1/transactions/${id}`, headers });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<Pending>();
  };
  const stored = async (id: string) =>
    (
      await world.seeded.database.admin.query<{
        status: string;
        cbor_unsigned: string;
        tx_hash: string;
        witnesses: Record<string, { publicKey: string; signature: string }>;
        sponsor_inputs: string[];
        history: { from: string; to: string; event: string }[];
        error: string | null;
      }>(
        "select status, cbor_unsigned, tx_hash, witnesses, sponsor_inputs, history, error from transactions where id = $1",
        [id],
      )
    ).rows[0];
  /** The worker's `tx-submit`: every signed transaction goes to the node, which here takes it and lets it land. */
  const submitAll = async (
    node: (cbor: string) => Promise<string> = (cbor) => Promise.resolve(bodyHashOf(cbor)),
  ) => {
    const outcomes: string[] = [];
    for (const id of await signedTransactionIds(world.seeded.db)) {
      outcomes.push(
        await submitTransaction(
          {
            db: world.seeded.db,
            submitTx: async (cbor) => {
              const hash = await node(cbor);
              world.submitted.push(cbor);
              world.land(cbor);
              return hash;
            },
            tipSlot: () => world.chain.tipSlot(),
            isOutage: (error) => error instanceof Error && error.message === "network down",
            now: () => NOW,
          },
          id,
        ),
      );
    }
    return outcomes;
  };

  describe("issue", () => {
    it("only a carrier may issue, and only with a PDF and a well-formed bill", async () => {
      expectProblem(await issue(exporter, multipartBody(data(), TEST_PDF)), 403, "forbidden");
      expectProblem(
        await call(world.app, {
          method: "POST",
          url: "/v1/titles",
          headers: { origin: carrier.headers.origin ?? "", ...idempotency() },
        }),
        401,
        "unauthenticated",
      );
      expectProblem(
        await issue(carrier, multipartBody(data(), Buffer.from("not a pdf at all"))),
        415,
        "unsupported-media-type",
      );
      expectProblem(await issue(carrier, multipartBody(data(), null)), 415, "unsupported-media-type");
      expectProblem(
        await issue(carrier, multipartBody(data({ blNumber: "" }), TEST_PDF)),
        400,
        "validation-error",
      );
      expectProblem(
        await issue(carrier, multipartBody(data({ amount: 5 }), TEST_PDF)),
        400,
        "validation-error",
      );
      expectProblem(await issue(carrier, multipartBody("{not json", TEST_PDF)), 400, "validation-error");
      expectProblem(
        await issue(carrier, multipartBody(data({ holderOrganisationId: world.org["bank-a"] }), TEST_PDF)),
        400,
        "validation-error",
      );
      // Nothing was built or reserved by any of them.
      const rows = await world.seeded.database.admin.query("select 1 from transactions");
      expect(rows.rowCount).toBe(0);
      expect(world.sponsor.signed).toBe(0);
    });

    it("builds the Issue with the real builder, custody and the sponsor sign it, and the title ID is the asset minted", async () => {
      const headers = idempotency();
      const response = await issue(carrier, multipartBody(data(), TEST_PDF), headers);
      expect(response.statusCode, response.body).toBe(202);
      const issued = response.json<{ titleId: string; transactionId: string; txHash: string }>();
      titleId = issued.titleId;

      const row = await stored(issued.transactionId);
      expect(row).toMatchObject({ status: "signed", tx_hash: issued.txHash, error: null });
      expect(row?.history.map((step) => `${step.from}>${step.to}`)).toEqual(["built>signed"]);
      // The transaction mints exactly this title into the title script's address, and only the sponsor pays.
      const view = readTransaction(row?.cbor_unsigned ?? "");
      expect(view.txHash).toBe(issued.txHash);
      expect(Object.keys(view.mint)).toHaveLength(1);
      expect(Object.keys(view.mint)[0]?.slice(56)).toBe(titleId);
      expect(Object.values(view.mint)).toEqual([1n]);
      const minted = view.outputs.find((output) =>
        Object.keys(output.assets).some((unit) => unit.endsWith(titleId)),
      );
      expect(minted?.address).toBe(world.actions.transactions.titleAddress);
      for (const input of view.inputs)
        expect(row?.sponsor_inputs).toContain(`${input.txHash}#${input.outputIndex}`);
      for (const input of view.collateral)
        expect(row?.sponsor_inputs).toContain(`${input.txHash}#${input.outputIndex}`);
      // Valid for ten minutes from the chain's tip: 600 slots.
      expect((view.validToSlot ?? 0) - (await world.chain.tipSlot())).toBe(600);
      // Two witnesses, each a real signature over the transaction's ID: the carrier's custody key, then the sponsor.
      expect(Object.keys(row?.witnesses ?? {}).sort()).toEqual(
        [world.carrierKey, SPONSOR_KEY.keyHash].sort(),
      );
      for (const witness of Object.values(row?.witnesses ?? {}))
        expect(verifyWitness(witness, issued.txHash)).toBe(true);

      // The platform's row: issuing, with the commitments' salts, which are 32 bytes each and differ.
      const title = (
        await world.seeded.database.admin.query<Record<string, string>>(
          "select * from titles where title_id = $1",
          [titleId],
        )
      ).rows[0];
      expect(title).toMatchObject({
        status: "issuing",
        carrier_code: "DEMO",
        bl_number: "DEMO 000321",
        bl_number_normalised: normaliseBlNumber("DEMO 000321"),
      });
      expect(title?.bl_salt).toMatch(/^[0-9a-f]{64}$/);
      expect(title?.doc_salt).toMatch(/^[0-9a-f]{64}$/);
      expect(title?.bl_salt).not.toBe(title?.doc_salt);
      // The datum on chain carries the commitments of exactly those salts.
      const { blCommitment, docCommitment, hex, sha256 } = await import("@clearshade/shared");
      const datum = decodeTitleDatum(fromCbor(minted?.inlineDatum ?? ""));
      expect(datum.blCommitment).toBe(
        hex(blCommitment(Buffer.from(title?.bl_salt ?? "", "hex"), "DEMO 000321")),
      );
      expect(datum.docCommitment).toBe(
        hex(docCommitment(Buffer.from(title?.doc_salt ?? "", "hex"), sha256(TEST_PDF))),
      );
      expect(datum).toMatchObject({
        carrier: world.carrierKey,
        holder: world.holderKey,
        status: { kind: "Active" },
      });
      // The bill is stored sealed: its hash is on record, its bytes are not in the database.
      const everything = await dumpEverything(world.seeded.database.admin);
      expect(everything).toContain(hex(sha256(TEST_PDF)));
      expect(everything).not.toContain("a bill of lading that exists only in this test");

      // The same Idempotency-Key again: the same answer, and nothing built a second time.
      const again = await issue(carrier, multipartBody(data(), TEST_PDF), headers);
      expect(again.statusCode).toBe(202);
      expect(again.json()).toEqual(issued);
      expect((await world.seeded.database.admin.query("select 1 from transactions")).rowCount).toBe(1);

      // The carrier follows it; another organisation is told there is no such transaction.
      const seen = await transaction(issued.transactionId, { cookie: carrier.cookie });
      expect(seen).toMatchObject({
        id: issued.transactionId,
        purpose: "issue",
        status: "signed",
        txHash: issued.txHash,
      });
      expect(seen.requiredSigners).toEqual([
        { role: "carrier", signed: true },
        { role: "feeSponsor", signed: true },
      ]);
      expect(seen.cbor).toBeUndefined();
      expectProblem(
        await call(world.app, {
          method: "GET",
          url: `/v1/transactions/${issued.transactionId}`,
          headers: bankA(),
        }),
        404,
        "not-found",
      );

      // The worker submits it: what goes to the node is the stored body, byte for byte, with both witnesses.
      expect(await submitAll()).toEqual(["submitted"]);
      const sent = world.submitted.at(-1) ?? "";
      expect(Buffer.from(splitTransaction(sent).body).toString("hex")).toBe(
        Buffer.from(splitTransaction(row?.cbor_unsigned ?? "").body).toString("hex"),
      );
      expect(bodyHashOf(sent)).toBe(issued.txHash);
      expect(witnessesOf(sent).map((witness) => witness.publicKey)).toHaveLength(2);
      expect(witnessesOf(sent).at(-1)?.publicKey).toBe(SPONSOR_KEY.publicKey);
      // Mesh reads the signed transaction back as the same transaction with two key witnesses.
      expect(readTransaction(sent)).toMatchObject({ txHash: issued.txHash, witnessCount: 2 });
      expect(await stored(issued.transactionId)).toMatchObject({ status: "submitted" });
      expect((await auditRows(world.seeded)).map((entry) => entry.action)).toEqual(
        expect.arrayContaining(["custody.signed", "sponsor.signed", "title.issue"]),
      );
    });

    it("refuses a second title for the same bill, and a carrier whose key is not in the registry", async () => {
      expectProblem(
        await issue(carrier, multipartBody(data({ blNumber: "demo-321" }), TEST_PDF)),
        409,
        "conflict",
      );
      // The registry on chain no longer lists the carrier's key.
      const kept = world.chain.utxos;
      const { contracts, registryUtxo } = await import("../../../../packages/cardano/test/chain-fixture.js");
      const { registryDatum } = await import("../../../../packages/cardano/test/fixtures.js");
      world.chain.utxos = [
        ...kept.filter((utxo) => utxo.output.address !== contracts.registry.address),
        registryUtxo(registryDatum),
      ];
      try {
        expectProblem(
          await issue(carrier, multipartBody(data({ blNumber: "DEMO 000999" }), TEST_PDF)),
          403,
          "carrier-not-in-registry",
        );
      } finally {
        world.chain.utxos = kept;
      }
    });
  });

  describe("reading a title", () => {
    it("gives the carrier and the holder the title with its salts, a stranger 404, and lists it for its parties only", async () => {
      // The indexer (#33) would have seen the mint: here the row is set as it sets it.
      await world.seeded.database.admin.query("update titles set status = 'active' where title_id = $1", [
        titleId,
      ]);
      for (const who of [carrier, exporter]) {
        const response = await call(world.app, {
          method: "GET",
          url: `/v1/titles/${titleId}`,
          headers: { cookie: who.cookie },
        });
        expect(response.statusCode, response.body).toBe(200);
        const title = response.json<Record<string, unknown>>();
        expect(title).toMatchObject({
          id: titleId,
          status: "active",
          pledged: false,
          blNumber: "DEMO 000321",
          carrierCode: "DEMO",
          vessel: { name: "MV Demo Trader" },
          holder: { organisationId: world.org["demo-tea-exports"], keyHash: world.holderKey },
          bl: { portOfLoading: "LKCMB", containers: ["MSKU1234565"] },
        });
        expect(title.blSalt).toMatch(/^[0-9a-f]{64}$/);
        expect(title.docSalt).toMatch(/^[0-9a-f]{64}$/);
      }
      for (const headers of [{ cookie: importer.cookie }, bankA(), bankB()])
        expectProblem(
          await call(world.app, { method: "GET", url: `/v1/titles/${titleId}`, headers }),
          404,
          "not-found",
        );

      const list = async (headers: Record<string, string>, query = "") =>
        (await call(world.app, { method: "GET", url: `/v1/titles${query}`, headers })).json<{
          items: { id: string }[];
          nextCursor: string | null;
        }>();
      expect((await list({ cookie: carrier.cookie })).items.map((item) => item.id)).toEqual([titleId]);
      expect(
        (await list({ cookie: exporter.cookie }, "?status=active")).items.map((item) => item.id),
      ).toEqual([titleId]);
      expect((await list({ cookie: exporter.cookie }, "?status=pledged")).items).toEqual([]);
      expect((await list({ cookie: importer.cookie })).items).toEqual([]);
      expect((await list(bankA())).items).toEqual([]);
    });
  });

  describe("pledge", () => {
    const enforceableAfter = Math.ceil((NOW.getTime() + WEEK) / WEEK) * WEEK;
    const body = (changes: Record<string, unknown> = {}) => ({
      lender: LENDER_KEY.keyHash,
      claimCommitment: "c1".repeat(32),
      reportHash: REPORT_HASH,
      enforceableAfter,
      ...changes,
    });
    const request = (headers: Record<string, string>, payload: object = body()) =>
      call(world.app, {
        method: "POST",
        url: `/v1/titles/${titleId}/pledge-transactions`,
        headers: { ...headers, ...idempotency() },
        payload,
      });
    const witness = (id: string, headers: Record<string, string>, payload: object) =>
      call(world.app, {
        method: "POST",
        url: `/v1/transactions/${id}/witnesses`,
        headers: { ...headers, ...idempotency() },
        payload,
      });
    let pending: Pending;

    it("refuses a bank with no open financing request for the title, and records the attempt", async () => {
      expectProblem(await request(bankA()), 403, "forbidden");
      // The exporter asks Bank A. Bank B still has no request.
      const check = await world.seeded.database.admin.query<{ id: string }>(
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
      await world.seeded.database.admin.query(
        "insert into financing_requests (title_id, exporter_org_id, bank_org_id, check_id, status) values ($1, $2, $3, $4, 'open')",
        [titleId, world.org["demo-tea-exports"], world.org["bank-a"], check.rows[0]?.id],
      );
      const before = (await auditRows(world.seeded)).length;
      expectProblem(await request(bankB()), 403, "forbidden");
      const rows = (await auditRows(world.seeded)).slice(before);
      expect(rows).toMatchObject([
        {
          action: "pledge-transaction.request",
          outcome: "denied",
          actor_type: "api_key",
          organisation_id: world.org["bank-b"],
          target_id: titleId,
        },
      ]);
      // A person, or a carrier's key, cannot ask at all.
      expectProblem(await request(exporter.headers), 403, "forbidden");
    });

    it("refuses a wrong report hash, a date that is not a whole week, and a lender that is the holder", async () => {
      expectProblem(await request(bankA(), body({ reportHash: "4f".repeat(32) })), 400, "validation-error");
      expectProblem(
        await request(bankA(), body({ enforceableAfter: enforceableAfter + 1 })),
        400,
        "validation-error",
      );
      expectProblem(
        await request(bankA(), body({ enforceableAfter: enforceableAfter - 2 * WEEK })),
        400,
        "validation-error",
      );
      expectProblem(
        await request(bankA(), body({ enforceableAfter: enforceableAfter + 53 * WEEK })),
        400,
        "validation-error",
      );
      expectProblem(await request(bankA(), body({ lender: world.holderKey })), 422, "title-state");
      expectProblem(await request(bankA(), body({ amount: 100 })), 400, "validation-error");
      const open = await world.seeded.database.admin.query(
        "select 1 from transactions where status = 'built'",
      );
      expect(open.rowCount).toBe(0);
    });

    it("gives the bank's node the unsigned Pledge, valid for ten minutes, with the holder and the lender to sign", async () => {
      const response = await request(bankA());
      expect(response.statusCode, response.body).toBe(201);
      pending = response.json<Pending>();
      expect(pending).toMatchObject({ purpose: "pledge", status: "built" });
      expect(pending.requiredSigners).toEqual([
        { role: "holder", signed: false },
        { role: "lender", signed: false },
        { role: "feeSponsor", signed: false },
      ]);
      const view = readTransaction(pending.cbor ?? "");
      expect(view.txHash).toBe(pending.txHash);
      expect((view.validToSlot ?? 0) - (await world.chain.tipSlot())).toBeLessThanOrEqual(600);
      expect(new Date(pending.validTo ?? "").getTime() - NOW.getTime()).toBeLessThanOrEqual(10 * 60_000);
      expect([...view.requiredSigners].sort()).toEqual([world.holderKey, LENDER_KEY.keyHash].sort());
      // The answer names no organisation, and nothing in it is an amount.
      expect(JSON.stringify(pending)).not.toContain(world.org["bank-a"]);
      // Nobody has signed yet: custody and the sponsor wait for the lender.
      expect(Object.keys((await stored(pending.id))?.witnesses ?? {})).toEqual([]);
      // Bank B does not see Bank A's transaction.
      expectProblem(
        await call(world.app, { method: "GET", url: `/v1/transactions/${pending.id}`, headers: bankB() }),
        404,
        "not-found",
      );
    });

    it("rejects a bad signature, an unknown key, a custody key and the sponsor's key sent from outside, and changes nothing", async () => {
      const txHash = pending.txHash ?? "";
      const before = await stored(pending.id);
      const good = LENDER_KEY.witness(txHash);
      const tampered = {
        ...good,
        signature: `${good.signature.slice(0, -2)}${good.signature.endsWith("00") ? "01" : "00"}`,
      };
      const otherBody = LENDER_KEY.witness("ab".repeat(32));
      const bad: object[] = [
        { witness: witnessSet([tampered]) },
        { witness: witnessSet([otherBody]) },
        { witness: witnessSet([STRANGER_KEY.witness(txHash)]) },
        // The fee sponsor's own key, with a perfectly good signature: not accepted from outside.
        { witness: witnessSet([SPONSOR_KEY.witness(txHash)]) },
        // A good witness with a bad one beside it: the whole set is refused.
        { witness: witnessSet([good, STRANGER_KEY.witness(txHash)]) },
        // Not key witnesses: a witness set that tries to add a redeemer.
        { witness: "a1058100" },
        { witness: "00" },
      ];
      for (const payload of bad)
        expectProblem(await witness(pending.id, bankA(), payload), 422, "invalid-witness");
      // A custody key's witness cannot be made outside: its key hash with any signature is refused like an unknown key.
      const forged = { publicKey: STRANGER_KEY.publicKey, signature: good.signature };
      expectProblem(
        await witness(pending.id, bankA(), { witness: witnessSet([forged]) }),
        422,
        "invalid-witness",
      );
      // Another bank cannot send the lender's witness, even a good one: to it there is no such transaction.
      expectProblem(await witness(pending.id, bankB(), { witness: witnessSet([good]) }), 404, "not-found");
      expectProblem(
        await witness(pending.id, { ...exporter.headers }, { witness: witnessSet([good]) }),
        404,
        "not-found",
      );
      expect(await stored(pending.id)).toEqual(before);
      expect(world.sponsor.signed).toBe(1);
    });

    it("takes the lender's witness, then custody signs for the holder and the sponsor signs last", async () => {
      const txHash = pending.txHash ?? "";
      const sponsorSigned = world.sponsor.signed;
      const response = await witness(pending.id, bankA(), {
        witness: witnessSet([LENDER_KEY.witness(txHash)], true),
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<Pending>()).toMatchObject({
        id: pending.id,
        status: "signed",
        requiredSigners: [
          { role: "holder", signed: true },
          { role: "lender", signed: true },
          { role: "feeSponsor", signed: true },
        ],
      });
      expect(world.sponsor.signed).toBe(sponsorSigned + 1);
      const row = await stored(pending.id);
      expect(row?.cbor_unsigned).toBe(pending.cbor);
      expect(Object.keys(row?.witnesses ?? {}).sort()).toEqual(
        [world.holderKey, LENDER_KEY.keyHash, SPONSOR_KEY.keyHash].sort(),
      );
      for (const signature of Object.values(row?.witnesses ?? {}))
        expect(verifyWitness(signature, txHash)).toBe(true);

      // The same witness again, under the wallet's name for it: the current state, and nothing signed twice.
      const again = await witness(pending.id, bankA(), {
        witnessSet: witnessSet([LENDER_KEY.witness(txHash)]),
      });
      expect(again.statusCode).toBe(200);
      expect(again.json<Pending>().status).toBe("signed");
      expect(world.sponsor.signed).toBe(sponsorSigned + 1);
      // Another witness now is too late: the transaction no longer takes any.
      expectProblem(
        await witness(pending.id, bankA(), { witness: witnessSet([STRANGER_KEY.witness(txHash)]) }),
        409,
        "transaction-not-signable",
      );

      // Submitted: the stored body with three witnesses, the sponsor's last.
      expect(await submitAll()).toEqual(["submitted"]);
      const sent = world.submitted.at(-1) ?? "";
      expect(bodyHashOf(sent)).toBe(txHash);
      expect(
        witnessesOf(sent)
          .map((item) => item.publicKey)
          .at(-1),
      ).toBe(SPONSOR_KEY.publicKey);
      expect(readTransaction(sent)).toMatchObject({ txHash, witnessCount: 3 });
      expect((await transaction(pending.id, bankA())).status).toBe("submitted");
      // On the chain in memory the title is now pledged to the one-time key.
      const { contracts } = await import("../../../../packages/cardano/test/chain-fixture.js");
      const utxo = world.chain.utxos.find((item) =>
        item.output.amount.some((held) => held.unit === `${contracts.title.policyId}${titleId}`),
      );
      expect(decodeTitleDatum(fromCbor(utxo?.output.plutusData ?? ""))).toMatchObject({
        status: { kind: "Pledged", pledge: { lender: LENDER_KEY.keyHash } },
      });
    });

    it("a pledged title cannot be transferred: the holder is told why, and nothing is signed", async () => {
      const signed = world.sponsor.signed;
      const response = await call(world.app, {
        method: "POST",
        url: `/v1/titles/${titleId}/transfer`,
        headers: { ...exporter.headers, ...idempotency() },
        payload: { newHolderOrganisationId: world.org["demo-imports-hamburg"] },
      });
      const problem = expectProblem(response, 422, "title-state");
      expect(problem.detail).toMatch(/Pledged/);
      expect(world.sponsor.signed).toBe(signed);
    });
  });

  describe("transfer", () => {
    let second = "";

    it("the holder endorses an Active title to another organisation; nobody else can", async () => {
      // A second title, issued and landed, for the transfer.
      const issued = await issue(carrier, multipartBody(data({ blNumber: "DEMO 000322" }), TEST_PDF));
      expect(issued.statusCode, issued.body).toBe(202);
      second = issued.json<{ titleId: string }>().titleId;
      expect(await submitAll()).toEqual(["submitted"]);

      const transfer = (who: SignedIn, payload: object) =>
        call(world.app, {
          method: "POST",
          url: `/v1/titles/${second}/transfer`,
          headers: { ...who.headers, ...idempotency() },
          payload,
        });
      expectProblem(
        await transfer(importer, { newHolderOrganisationId: world.org["demo-imports-hamburg"] }),
        404,
        "not-found",
      );
      expectProblem(
        await transfer(carrier, { newHolderOrganisationId: world.org["demo-imports-hamburg"] }),
        403,
        "forbidden",
      );
      expectProblem(
        await transfer(exporter, { newHolderOrganisationId: world.org["bank-a"] }),
        400,
        "validation-error",
      );
      expectProblem(await transfer(exporter, { newHolder: "zz" }), 400, "validation-error");
      expectProblem(await transfer(exporter, { newHolder: world.holderKey }), 422, "title-state");

      const response = await transfer(exporter, {
        newHolderOrganisationId: world.org["demo-imports-hamburg"],
      });
      expect(response.statusCode, response.body).toBe(202);
      const started = response.json<{ transactionId: string; txHash: string }>();
      expect(await stored(started.transactionId)).toMatchObject({
        status: "signed",
        tx_hash: started.txHash,
      });
      expect(await submitAll()).toEqual(["submitted"]);
      const { contracts } = await import("../../../../packages/cardano/test/chain-fixture.js");
      const utxo = world.chain.utxos.find((item) =>
        item.output.amount.some((held) => held.unit === `${contracts.title.policyId}${second}`),
      );
      const importerKey = await world.custody.keyHash(world.org["demo-imports-hamburg"] ?? "", "holder");
      expect(decodeTitleDatum(fromCbor(utxo?.output.plutusData ?? ""))).toMatchObject({
        holder: importerKey,
        status: { kind: "Active" },
      });
    });
  });

  describe("the node and the pool", () => {
    it("a node's refusal is final and kept in its own words; an outage leaves the transaction for the next run", async () => {
      const issued = await issue(carrier, multipartBody(data({ blNumber: "DEMO 000323" }), TEST_PDF));
      const { transactionId } = issued.json<{ transactionId: string }>();
      expect(await submitAll(() => Promise.reject(new Error("network down")))).toEqual(["retry"]);
      expect(await stored(transactionId)).toMatchObject({ status: "signed" });
      expect(await submitAll(() => Promise.reject(new Error("BadInputsUTxO: the input is spent")))).toEqual([
        "failed",
      ]);
      expect(await stored(transactionId)).toMatchObject({
        status: "failed",
        error: "BadInputsUTxO: the input is spent",
      });
      // Never sent again.
      expect(await submitAll()).toEqual([]);
      const seen = await transaction(transactionId, { cookie: carrier.cookie });
      expect(seen.error).toEqual({
        title: "The transaction failed",
        nodeMessage: "BadInputsUTxO: the input is spent",
      });
    });

    it(
      "ten Issue requests at once all succeed, and no two use the same sponsor output",
      async () => {
        const responses = await Promise.all(
          Array.from({ length: 10 }, (_unused, index) =>
            issue(
              carrier,
              multipartBody(data({ blNumber: `DEMO P${"ABCDEFGHJK"[index] ?? "Z"}77` }), TEST_PDF),
            ),
          ),
        );
        expect(responses.map((response) => response.statusCode)).toEqual(
          Array.from({ length: 10 }, () => 202),
        );
        const ids = responses.map((response) => response.json<{ transactionId: string }>().transactionId);
        const rows = await world.seeded.database.admin.query<{
          sponsor_inputs: string[];
          status: string;
          error: string | null;
        }>("select sponsor_inputs, status, error from transactions where id = any($1::uuid[])", [ids]);
        expect(rows.rows).toHaveLength(10);
        expect(rows.rows.map((row) => `${row.status}${row.error === null ? "" : `: ${row.error}`}`)).toEqual(
          Array.from({ length: 10 }, () => "signed"),
        );
        const used = rows.rows.flatMap((row) => row.sponsor_inputs);
        expect(used).toHaveLength(20);
        expect(new Set(used).size).toBe(20);
        expect(new Set(responses.map((response) => response.json<{ titleId: string }>().titleId)).size).toBe(
          10,
        );
        // Builds and evaluates ten transactions or more: the builders' own limit for such a test.
      },
      LIFE_CYCLE_LIMIT_MS,
    );

    it(
      "answers 503 when no sponsor output is free, and reserves nothing",
      async () => {
        // Ten of the pool's outputs are reserved by the ten transactions above, which are not submitted yet.
        const free = POOL.fee - 10;
        const more = await Promise.all(
          Array.from({ length: free + 1 }, (_unused, index) =>
            issue(
              carrier,
              multipartBody(data({ blNumber: `DEMO Q${"ABCDEFGHJK"[index] ?? "Z"}88` }), TEST_PDF),
            ),
          ),
        );
        const statuses = more.map((response) => response.statusCode).sort();
        expect(statuses.filter((status) => status === 202).length).toBeLessThanOrEqual(free);
        const refused = more.find((response) => response.statusCode !== 202);
        expect(refused).toBeDefined();
        if (refused !== undefined) expectProblem(refused, 503, "sponsor-pool-exhausted");
        // Builds and evaluates ten transactions or more: the builders' own limit for such a test.
      },
      LIFE_CYCLE_LIMIT_MS,
    );
  });

  it("puts no salt, bill number or PDF byte in a log line, an event or an audit row", async () => {
    const title = (
      await world.seeded.database.admin.query<{ bl_salt: string; doc_salt: string }>(
        "select bl_salt, doc_salt from titles where title_id = $1",
        [titleId],
      )
    ).rows[0];
    const logs = world.logs.text;
    const events = JSON.stringify((await world.seeded.database.admin.query("select * from events")).rows);
    const audit = JSON.stringify(await auditRows(world.seeded));
    for (const text of [logs, events, audit]) {
      expect(text).not.toContain(title?.bl_salt);
      expect(text).not.toContain(title?.doc_salt);
      expect(text).not.toContain("DEMO 000321");
      expect(text).not.toContain("a bill of lading that exists only in this test");
    }
    // The feed tells the organisation that asked for a transaction what became of it, and nothing more.
    expect(events).toContain("transaction.submitted");
  });
});
