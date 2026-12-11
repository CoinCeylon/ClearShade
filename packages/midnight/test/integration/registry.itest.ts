import { randomBytes } from "node:crypto";

import { MAX_CLAIM_LIFE } from "@clearshade/financing-registry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  checkMidnight,
  ClaimExists,
  createClaimsReader,
  indexerLedgerSource,
  midnightConfigFromEnv,
  NotAMember,
  type ClaimsReader,
} from "../../src/index.js";
import { midnightTransport, temporaryPrivateStateStore } from "../../src/midnight.js";
import {
  claimOwnedBy,
  deployRegistry,
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
  type RegistryDeps,
} from "../../src/registry-entry.js";
import { openLocalWallet } from "./local-wallet.js";

/*
 * pnpm --filter @clearshade/midnight test:integration
 *
 * The registry client and the claims reader against the local `undeployed` network. Needs
 * `pnpm infra:up` (node, indexer, proof server) and the prover keys
 * (`pnpm --filter @clearshade/financing-registry compact`). Every secret is random, made for
 * this run and kept in memory; the private-state store is a temporary directory.
 *
 * `renew_extends_expiry_on_chain` joins this file with #27, which adds renewClaim.
 */

const random32 = () => Uint8Array.from(randomBytes(32));
const WEEK = 7n * 24n * 3_600n;

describe("financing registry on the local network", () => {
  const config = midnightConfigFromEnv("undeployed", process.env);
  const adminSecret = random32();
  const bankASecret = random32();
  const bankBSecret = random32();
  const key = random32();
  const claimSecretA = random32();

  let wallet: Awaited<ReturnType<typeof openLocalWallet>>;
  let store: ReturnType<typeof temporaryPrivateStateStore>;
  let deps: RegistryDeps;
  let reader: ClaimsReader;
  let admin: FinancingRegistryClient;
  let bankA: FinancingRegistryClient;
  let bankB: FinancingRegistryClient;

  beforeAll(async () => {
    const health = await checkMidnight(config);
    if (!health.ok)
      throw new Error(`the local Midnight services are not up (pnpm infra:up): ${JSON.stringify(health)}`);
    wallet = await openLocalWallet(config);
    store = temporaryPrivateStateStore();
    deps = {
      transport: midnightTransport(wallet, config, store.store),
      source: indexerLedgerSource(config),
      config,
    };
  });

  afterAll(async () => {
    await wallet?.stop().catch(() => undefined);
    store?.remove();
  });

  it("deploy_register_read_release_roundtrip", async () => {
    const deployed = await deployRegistry(deps, { maxClaimLife: MAX_CLAIM_LIFE, adminSecret });
    admin = deployed.client;
    const { deployTx } = deployed;
    expect(deployTx.blockHeight).toBeGreaterThan(0n);
    reader = createClaimsReader(deps.source, admin.address);
    expect(await reader.readRegistry()).toMatchObject({ maxClaimLife: MAX_CLAIM_LIFE, memberCount: 0n });

    expect((await admin.addMember(memberLeafOf(bankASecret))).index).toBe(0n);
    expect((await admin.addMember(memberLeafOf(bankBSecret))).index).toBe(1n);

    bankA = await joinRegistry(deps, admin.address, { memberSecret: bankASecret });
    bankB = await joinRegistry(deps, admin.address, { memberSecret: bankBSecret });

    const registeredAt = await reader.latestBlockTime();
    const tx = await bankA.registerClaim({
      key,
      registeredAt,
      expiresAt: registeredAt + WEEK,
      claimSecret: claimSecretA,
    });
    expect(tx.txId).not.toBe("");

    const check = await reader.checkShipment(key);
    expect(check.financed).toBe(true);
    expect(check.claim).toMatchObject({ registeredAt, expiresAt: registeredAt + WEEK });
    expect(claimOwnedBy(check.claim!, claimSecretA)).toBe(true);
  });

  it("second_register_raises_claim_exists", async () => {
    const registeredAt = await reader.latestBlockTime();
    const attempt = bankB.registerClaim({
      key,
      registeredAt,
      expiresAt: registeredAt + WEEK,
      claimSecret: random32(),
    });
    await expect(attempt).rejects.toBeInstanceOf(ClaimExists);
    await expect(attempt).rejects.toMatchObject({ ownedByCaller: false });
  });

  it("read_claim_without_wallet", async () => {
    // A reader of its own: an HTTP query to the indexer and nothing else.
    const walletless = createClaimsReader(indexerLedgerSource(config), bankA.address);
    expect((await walletless.readClaim(key))?.expiresAt).toBeGreaterThan(await walletless.latestBlockTime());
    expect(await walletless.readClaim(random32())).toBeNull();
  });

  it("renews the claim, and the reader then shows the new expiry", async () => {
    const before = await reader.readClaim(key);
    if (before === null) throw new Error("the claim of the first step is not on the ledger");
    const newExpiresAt = before.expiresAt + WEEK;
    await bankA.renewClaim({ key, newExpiresAt, claimSecret: claimSecretA });
    // The indexer can be a block behind a transaction that is final.
    for (let read = 0; read < 30 && (await reader.readClaim(key))?.expiresAt !== newExpiresAt; read += 1)
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await reader.readClaim(key)).toEqual({ ...before, expiresAt: newExpiresAt });
  });

  it("releases the claim, and the reader then shows the key free", async () => {
    await bankA.releaseClaim({ key, claimSecret: claimSecretA });
    // The indexer can be a block behind a transaction that is final.
    for (let read = 0; read < 30 && (await reader.readClaim(key)) !== null; read += 1)
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(await reader.readClaim(key)).toBeNull();
    expect((await checkMidnight(config, { walletSynced: wallet.synced })).ok).toBe(true);
  });

  it("removes bank B, whose next registration is refused", async () => {
    await admin.removeMember({ index: 1n, leaf: memberLeafOf(bankBSecret) });
    expect(await reader.memberIndex(memberLeafOf(bankBSecret))).toBeNull();
    expect(await reader.memberIndex(memberLeafOf(bankASecret))).toBe(0n);
    const registeredAt = await reader.latestBlockTime();
    await expect(
      bankB.registerClaim({ key, registeredAt, expiresAt: registeredAt + WEEK, claimSecret: random32() }),
    ).rejects.toBeInstanceOf(NotAMember);
  });
});
