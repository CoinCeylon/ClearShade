import { enterpriseKeyAddress } from "@clearshade/cardano";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { addressToHex } from "../../src/custody/index.js";
import { linkMessage } from "../../src/wallets/link.js";
import { auditRows, bearer, call, EMAIL, signIn, type SignedIn } from "../auth/harness.js";
import { findTestDatabase } from "../db/harness.js";
import { expectProblem } from "../helpers.js";
import { STRANGER_KEY, titleWorld, WALLET_KEY, walletProof, type World } from "./harness.js";

const found = await findTestDatabase();

/*
 * Linking an organisation's own wallet. The wallet is a test key (seed: 32 bytes of 0x06); the
 * proof is a real CIP-8 signature made with it, as a CIP-30 wallet's `signData` makes one.
 */
describe.skipIf(!found.ok)("linking a wallet", () => {
  let world: World;
  let importer: SignedIn;
  let exporter: SignedIn;
  const address = enterpriseKeyAddress(WALLET_KEY.keyHash);

  beforeAll(async () => {
    if (!found.ok) return;
    world = await titleWorld(found.url);
    importer = await signIn(world.app, EMAIL.importer);
    exporter = await signIn(world.app, EMAIL.exporter);
  }, 60_000);
  afterAll(async () => {
    await world?.close();
  });

  const post = (who: SignedIn, url: string, payload: object) =>
    call(world.app, { method: "POST", url, headers: who.headers, payload });
  const challenge = async (who: SignedIn, forAddress = address) => {
    const response = await post(who, "/v1/me/wallet/challenge", { address: forAddress });
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ nonce: string; expiresAt: string }>();
  };
  const linked = async (who: SignedIn) =>
    (await call(world.app, { method: "GET", url: "/v1/me/wallet", headers: { cookie: who.cookie } })).json<{
      wallet: { keyHash: string; address: string } | null;
    }>().wallet;
  const organisationOf = (who: SignedIn) => who.session.organisation.id;
  const proofFor = (who: SignedIn, nonce: string, change = {}) =>
    walletProof(WALLET_KEY, addressToHex(address), linkMessage(organisationOf(who), address, nonce), change);

  it("gives a nonce, checks the wallet's signature over the link line, and keeps the key hash and the address only", async () => {
    expect(await linked(importer)).toBeNull();
    const { nonce, expiresAt } = await challenge(importer);
    expect(nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now() - 365 * 24 * 3600 * 1000);
    // The same wallet and organisation get the same nonce while it lasts; another organisation gets another.
    expect((await challenge(importer)).nonce).toBe(nonce);
    expect((await challenge(exporter)).nonce).not.toBe(nonce);

    const response = await post(importer, "/v1/me/wallet", { address, nonce, ...proofFor(importer, nonce) });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ keyHash: WALLET_KEY.keyHash, address });
    expect(await linked(importer)).toMatchObject({ keyHash: WALLET_KEY.keyHash, address });
    const row = await world.seeded.database.admin.query("select * from organisation_wallets");
    expect(Object.keys(row.rows[0] as object).sort()).toEqual([
      "address",
      "key_hash",
      "linked_at",
      "linked_by_user",
      "organisation_id",
    ]);
    expect((await auditRows(world.seeded)).at(-1)).toMatchObject({
      action: "wallet.link",
      outcome: "success",
    });
  });

  it("refuses a proof that is not this wallet signing this line for this organisation, and links nothing", async () => {
    const { nonce } = await challenge(exporter);
    const good = proofFor(exporter, nonce);
    const attempts: [string, object][] = [
      // Another text signed, with a perfectly good signature.
      [
        "another text",
        {
          address,
          nonce,
          ...proofFor(exporter, nonce, { payload: "ClearShade: pay everything to someone" }),
        },
      ],
      // The line of another organisation: a proof made for the importer does not link the exporter.
      ["another organisation", { address, nonce, ...proofFor(importer, nonce) }],
      // A nonce this server did not issue.
      [
        "a made-up nonce",
        {
          address,
          nonce: "0".repeat(32),
          ...walletProof(
            WALLET_KEY,
            addressToHex(address),
            linkMessage(organisationOf(exporter), address, "0".repeat(32)),
          ),
        },
      ],
      // Signed by another key than the address's.
      [
        "another key",
        {
          address,
          nonce,
          ...walletProof(
            STRANGER_KEY,
            addressToHex(address),
            linkMessage(organisationOf(exporter), address, nonce),
          ),
        },
      ],
      // The signed headers name another address.
      [
        "another address",
        {
          address,
          nonce,
          ...proofFor(exporter, nonce, {
            headerAddressHex: addressToHex(enterpriseKeyAddress(STRANGER_KEY.keyHash)),
          }),
        },
      ],
      // A hashed payload: the wallet did not show the user this line.
      ["hashed", { address, nonce, ...proofFor(exporter, nonce, { hashed: true }) }],
      // A signature with one bit changed, and bytes that are no signature at all.
      [
        "tampered",
        {
          address,
          nonce,
          signature: `${good.signature.slice(0, -2)}${good.signature.endsWith("00") ? "01" : "00"}`,
          key: good.key,
        },
      ],
      ["not cose", { address, nonce, signature: "00", key: good.key }],
      ["not a key", { address, nonce, signature: good.signature, key: "a0" }],
    ];
    for (const [name, payload] of attempts) {
      const response = await post(exporter, "/v1/me/wallet", payload);
      expect(response.statusCode, name).toBe(422);
      expectProblem(response, 422, "invalid-witness");
    }
    expect(await linked(exporter)).toBeNull();
  });

  it("links a key to one organisation only, never a custody key, and never for a bank's node or the public", async () => {
    // The importer linked this wallet above: the exporter cannot link the same key, even with a good proof.
    const { nonce } = await challenge(exporter);
    expectProblem(
      await post(exporter, "/v1/me/wallet", { address, nonce, ...proofFor(exporter, nonce) }),
      409,
      "conflict",
    );
    expect(await linked(exporter)).toBeNull();

    // A script's address has no key to prove.
    expectProblem(
      await post(importer, "/v1/me/wallet/challenge", { address: world.actions.transactions.titleAddress }),
      400,
      "validation-error",
    );
    expectProblem(await call(world.app, { method: "GET", url: "/v1/me/wallet" }), 401, "unauthenticated");
    expectProblem(
      await call(world.app, {
        method: "GET",
        url: "/v1/me/wallet",
        headers: bearer(world.seeded.keys["bank-a/bank-node"]),
      }),
      403,
      "forbidden",
    );
    const carrier = await signIn(world.app, EMAIL.carrier);
    expectProblem(await post(carrier, "/v1/me/wallet/challenge", { address }), 403, "forbidden");
  });
});
