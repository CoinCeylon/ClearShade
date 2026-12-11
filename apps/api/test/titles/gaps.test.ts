import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bearer, call, EMAIL, signIn, type SignedIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { titleWorld, type World } from "./harness.js";

const found = await findTestDatabase();
const HELD = "c1".repeat(32);
const WALLET_HELD = "c2".repeat(32);
const UNREADABLE = "c3".repeat(32);
const ISSUING = "c4".repeat(32);
/** A test value: the key hash of a wallet that exists only in this test. */
const WALLET_KEY = "7e".repeat(28);
const WALLET_ADDRESS = `addr_test1v${"q".repeat(53)}`;

/*
 * What the web app asked for and got no answer to (#43, step 1): the organisations for its pickers,
 * the titles a key holds, and a title the indexer could not read.
 */
describe.skipIf(!found.ok)("the web app's gaps", () => {
  let world: World;
  let carrier: SignedIn;
  let exporter: SignedIn;
  let importer: SignedIn;

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    carrier = await signIn(world.app, EMAIL.carrier);
    exporter = await signIn(world.app, EMAIL.exporter);
    importer = await signIn(world.app, EMAIL.importer);
    const admin = world.seeded.database.admin;
    const title = (id: string, holder: string, status: string, bill: string) =>
      admin.query(
        `insert into titles (title_id, carrier_org_id, carrier_key_hash, holder_key_hash, status, bl_number, carrier_code, bl_number_normalised, bl_details, bl_salt, doc_salt, doc_sha256)
         values ($1, $2, $3, $4, $5::title_status, $6, 'DEMO', $6, '{}', $7, $7, $7)`,
        [id, world.org["demo-ocean-line"], world.carrierKey, holder, status, bill, "5a".repeat(32)],
      );
    await title(HELD, world.holderKey, "active", "DEMA");
    await title(WALLET_HELD, WALLET_KEY, "active", "DEMB");
    await title(UNREADABLE, world.holderKey, "invalid_datum", "DEMC");
    await title(ISSUING, world.holderKey, "issuing", "DEMD");
    // The importer linked its own wallet (the link itself has tests of its own).
    await admin.query(
      "insert into organisation_wallets (organisation_id, key_hash, address, linked_by_user) values ($1, $2, $3, $4)",
      [world.org["demo-imports-hamburg"], WALLET_KEY, WALLET_ADDRESS, world.user[EMAIL.importer]],
    );
  }, 60_000);
  afterAll(async () => {
    await world?.close();
  });

  const get = (url: string, headers: Record<string, string>) =>
    call(world.app, { method: "GET", url, headers });

  describe("GET /v1/organisations", () => {
    it("lists the organisations that can hold a title, by ID and name only", async () => {
      const all = await get("/v1/organisations", { cookie: carrier.cookie });
      expect(all.statusCode, all.body).toBe(200);
      const names = all.json<{ id: string; name: string }[]>();
      expect(names.map((entry) => entry.name)).toEqual([
        "Demo Imports (Hamburg)",
        "Demo Tea Exports (Colombo)",
      ]);
      for (const entry of names) expect(Object.keys(entry).sort()).toEqual(["id", "name"]);
      // No bank, no carrier, no consortium: they do not hold titles.
      expect(JSON.stringify(names)).not.toMatch(/Bank|Ocean|Consortium/);

      const exporters = (await get("/v1/organisations?role=exporter", { cookie: exporter.cookie })).json<
        { id: string }[]
      >();
      expect(exporters.map((entry) => entry.id)).toEqual([world.org["demo-tea-exports"]]);
      const importers = (await get("/v1/organisations?role=importer", { cookie: importer.cookie })).json<
        { id: string }[]
      >();
      expect(importers.map((entry) => entry.id)).toEqual([world.org["demo-imports-hamburg"]]);
    });

    it("is for signed-in carriers, exporters and importers: not a bank's node, not the public", async () => {
      expectProblem(await get("/v1/organisations", {}), 401, "unauthenticated");
      expectProblem(
        await get("/v1/organisations", bearer(world.seeded.keys["bank-a/bank-node"])),
        403,
        "forbidden",
      );
      expectProblem(
        await get("/v1/organisations?role=bank", { cookie: carrier.cookie }),
        400,
        "validation-error",
      );
      expectProblem(
        await get("/v1/organisations?kind=bank", { cookie: carrier.cookie }),
        400,
        "validation-error",
      );
    });
  });

  describe("GET /v1/titles?holder=", () => {
    const held = async (who: SignedIn, keyHash: string) => {
      const response = await get(`/v1/titles?holder=${keyHash}`, { cookie: who.cookie });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{
        items: { id: string; acquiredAt?: string; holder: { organisationId: string } }[];
      }>().items;
    };

    it("gives the caller's organisation the titles its key holds: a custody key, or the wallet it linked", async () => {
      // Not the one being issued, and not the one that cannot be read.
      expect((await held(exporter, world.holderKey)).map((item) => item.id)).toEqual([HELD]);
      const wallet = await held(importer, WALLET_KEY);
      expect(wallet.map((item) => item.id)).toEqual([WALLET_HELD]);
      expect(wallet[0]?.holder.organisationId).toBe(world.org["demo-imports-hamburg"]);
      expect(new Date(wallet[0]?.acquiredAt ?? "").getTime()).toBeGreaterThan(0);
    });

    it("gives nothing for a key that is not the caller's organisation's, whoever asks", async () => {
      expect(await held(importer, world.holderKey)).toEqual([]);
      expect(await held(exporter, WALLET_KEY)).toEqual([]);
      // The carrier issued them all, and still holds none of them.
      expect(await held(carrier, world.holderKey)).toEqual([]);
      expect(await held(carrier, WALLET_KEY)).toEqual([]);
      expectProblem(await get("/v1/titles?holder=zz", { cookie: exporter.cookie }), 400, "validation-error");
    });

    it("makes the importer a party to a title its wallet holds, like any holder", async () => {
      const response = await get(`/v1/titles/${WALLET_HELD}`, { cookie: importer.cookie });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json<{ blSalt?: string }>().blSalt).toMatch(/^[0-9a-f]{64}$/);
      expectProblem(await get(`/v1/titles/${HELD}`, { cookie: importer.cookie }), 404, "not-found");
    });
  });

  describe("a title the indexer could not read", () => {
    it("is in no list, and its own address says that nothing can be done with it", async () => {
      for (const who of [carrier, exporter]) {
        const list = (await get("/v1/titles", { cookie: who.cookie })).json<{
          items: { id: string; status: string }[];
        }>();
        expect(list.items.map((item) => item.id)).not.toContain(UNREADABLE);
        // Every status in the answer is one the portals know.
        for (const item of list.items)
          expect(["issuing", "active", "pledged", "listed", "surrender_requested", "retired"]).toContain(
            item.status,
          );
        const problem = expectProblem(
          await get(`/v1/titles/${UNREADABLE}`, { cookie: who.cookie }),
          422,
          "title-state",
        );
        expect(problem.detail).toMatch(/cannot be read/);
      }
      // To someone who is no party to it, it does not exist, like any other title.
      expectProblem(await get(`/v1/titles/${UNREADABLE}`, { cookie: importer.cookie }), 404, "not-found");
    });
  });
});
