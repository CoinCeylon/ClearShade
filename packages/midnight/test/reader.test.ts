import { MAX_CLAIM_LIFE, pureCircuits, toHex } from "@clearshade/financing-registry";
import { FinancingRegistrySimulator } from "@clearshade/financing-registry/simulator";
import { describe, expect, it } from "vitest";

import {
  blockTimeFromIndexer,
  ClaimExists,
  createClaimsReader,
  isActive,
  MidnightError,
  type ClaimView,
} from "../src/index.js";
import { snapshotOf } from "../src/reader.js";
import { memberLeafOf } from "../src/registry-entry.js";
import { SIMULATED_START } from "../src/testing.js";
import {
  BANK_A,
  BANK_B,
  CLAIM_SECRET_A,
  CLAIM_SECRET_B,
  deployed,
  filled,
  KEY,
  OTHER_KEY,
  OUTSIDER,
  rejection,
  WEEK,
} from "./fixtures.js";

const claimAt = (expiresAt: bigint): ClaimView => ({
  ownerCommitment: filled(1),
  auditCommitment: filled(2),
  registeredAt: expiresAt - WEEK,
  expiresAt,
});

describe("isActive_matches_circuit_expiry_rule", () => {
  it("counts a claim until the second before expiresAt, and no longer at expiresAt", () => {
    const claim = claimAt(1_000n);
    expect(isActive(claim, 0n)).toBe(true);
    expect(isActive(claim, 999n)).toBe(true);
    // Equal to expiresAt counts as expired: the circuit's blockTimeGte(expires_at).
    expect(isActive(claim, 1_000n)).toBe(false);
    expect(isActive(claim, 1_001n)).toBe(false);
  });

  it("agrees with the contract at both sides of the boundary", async () => {
    const { registry, bankA, bankB } = await deployed();
    const reader = createClaimsReader(registry.source, bankA.address);
    const registeredAt = registry.clock.seconds;
    const expiresAt = registeredAt + WEEK;
    await bankA.registerClaim({ key: KEY, registeredAt, expiresAt, claimSecret: CLAIM_SECRET_A });

    // One second before the expiry: the reader says financed, and the contract refuses bank B.
    registry.clock.seconds = expiresAt - 1n;
    expect((await reader.checkShipment(KEY)).financed).toBe(true);
    await expect(
      bankB.registerClaim({
        key: KEY,
        registeredAt: expiresAt - 1n,
        expiresAt: expiresAt + WEEK,
        claimSecret: CLAIM_SECRET_B,
      }),
    ).rejects.toBeInstanceOf(ClaimExists);

    // At the expiry: the reader says free although the claim is still stored, and the contract
    // lets bank B register.
    registry.clock.seconds = expiresAt;
    const check = await reader.checkShipment(KEY);
    expect(check).toMatchObject({ financed: false, blockTime: expiresAt });
    expect(check.claim?.expiresAt).toBe(expiresAt);
    await bankB.registerClaim({
      key: KEY,
      registeredAt: expiresAt,
      expiresAt: expiresAt + WEEK,
      claimSecret: CLAIM_SECRET_B,
    });
  });
});

describe("the indexer's block timestamp", () => {
  it("is taken as milliseconds from 10^11 up and as seconds below", () => {
    expect(blockTimeFromIndexer(1_796_903_942_587)).toBe(1_796_903_942n);
    expect(blockTimeFromIndexer(1_796_903_942)).toBe(1_796_903_942n);
    expect(blockTimeFromIndexer(100_000_000_000)).toBe(100_000_000n);
    expect(blockTimeFromIndexer(99_999_999_999)).toBe(99_999_999_999n);
  });

  it("refuses what is not a time", () => {
    for (const bad of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60])
      expect(() => blockTimeFromIndexer(bad)).toThrow(MidnightError);
  });
});

describe("a registry snapshot", () => {
  it("shows a claim as its four public fields, and no claim as null", async () => {
    const { registry, bankA } = await deployed();
    const registeredAt = registry.clock.seconds;
    await bankA.registerClaim({
      key: KEY,
      registeredAt,
      expiresAt: registeredAt + WEEK,
      claimSecret: CLAIM_SECRET_A,
    });

    const snapshot = await registry.source.snapshot(bankA.address);
    const claim = snapshot?.claim(KEY);
    expect(Object.keys(claim ?? {}).sort()).toEqual([
      "auditCommitment",
      "expiresAt",
      "ownerCommitment",
      "registeredAt",
    ]);
    expect(toHex(claim?.ownerCommitment ?? filled(0))).toBe(
      toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_A)),
    );
    expect(toHex(claim?.auditCommitment ?? filled(0))).toBe(
      toHex(pureCircuits.auditCommitment(pureCircuits.auditTag(BANK_A), KEY)),
    );
    expect(claim).toMatchObject({ registeredAt, expiresAt: registeredAt + WEEK });
    expect(snapshot?.claim(OTHER_KEY)).toBeNull();
    expect(snapshot?.claimCount).toBe(1n);
  });

  it("shows the admin commitment, the cap and the member count", async () => {
    const { registry, address } = await deployed();
    const snapshot = await registry.source.snapshot(address);
    expect(toHex(snapshot?.adminCommitment ?? filled(0))).toBe(toHex(pureCircuits.adminKey(filled(0xad))));
    expect(snapshot?.maxClaimLife).toBe(MAX_CLAIM_LIFE);
    expect(snapshot?.memberCount).toBe(2n);
  });

  it("says where a leaf sits in the member tree, for every place of a small tree", async () => {
    const simulator = await FinancingRegistrySimulator.deploy({
      admin: { adminSecret: filled(0xad), claimSecrets: {} },
      blockTime: SIMULATED_START,
    });
    const leaves = Array.from({ length: 11 }, (_, index) => filled(0x30 + index));
    for (const leaf of leaves) await simulator.addMember(leaf);
    const snapshot = snapshotOf(simulator.ledger());
    expect(leaves.map((leaf) => snapshot.memberIndex(leaf))).toEqual(
      Array.from({ length: 11 }, (_, index) => BigInt(index)),
    );
    expect(snapshot.memberIndex(filled(0x99))).toBeNull();
    expect(snapshot.memberCount).toBe(11n);
  });

  it("gives out no Merkle path and none of the decoded ledger's own methods", async () => {
    const { registry, address } = await deployed();
    const snapshot = await registry.source.snapshot(address);
    expect(Object.keys(snapshot ?? {}).sort()).toEqual([
      "adminCommitment",
      "claim",
      "claimCount",
      "maxClaimLife",
      "memberCount",
      "memberIndex",
    ]);
    // An index is a number, never the path it was read from.
    expect(typeof snapshot?.memberIndex(memberLeafOf(BANK_B))).toBe("bigint");
  });

  it("refuses a key or a leaf that is not 32 bytes", async () => {
    const { registry, address } = await deployed();
    const snapshot = await registry.source.snapshot(address);
    expect(() => snapshot?.claim(new Uint8Array(31))).toThrow(/a shipment key must be exactly 32 bytes/);
    expect(() => snapshot?.memberIndex(new Uint8Array(33))).toThrow(/a member leaf must be exactly 32 bytes/);
  });

  it("hands out copies: changing a returned value changes nothing", async () => {
    const { registry, address } = await deployed();
    const first = await registry.source.snapshot(address);
    first?.adminCommitment.fill(0);
    const second = await registry.source.snapshot(address);
    expect(toHex(second?.adminCommitment ?? filled(0))).toBe(toHex(pureCircuits.adminKey(filled(0xad))));
  });
});

describe("the claims reader", () => {
  it("reads a claim, an absent claim, the block time and the registry", async () => {
    const { registry, bankA, address } = await deployed();
    const reader = createClaimsReader(registry.source, address);
    expect(reader.address).toBe(address);
    expect(await reader.readClaim(KEY)).toBeNull();
    expect(await reader.checkShipment(KEY)).toEqual({
      financed: false,
      claim: null,
      blockTime: registry.clock.seconds,
    });

    const registeredAt = await reader.latestBlockTime();
    expect(registeredAt).toBe(registry.clock.seconds);
    await bankA.registerClaim({
      key: KEY,
      registeredAt,
      expiresAt: registeredAt + WEEK,
      claimSecret: CLAIM_SECRET_A,
    });

    expect((await reader.readClaim(KEY))?.expiresAt).toBe(registeredAt + WEEK);
    expect((await reader.checkShipment(KEY)).financed).toBe(true);
    expect(await reader.readRegistry()).toMatchObject({
      maxClaimLife: MAX_CLAIM_LIFE,
      memberCount: 2n,
      claimCount: 1n,
    });
    expect(await reader.memberIndex(memberLeafOf(BANK_B))).toBe(1n);
    expect(await reader.memberIndex(memberLeafOf(OUTSIDER))).toBeNull();
  });

  it("never reads 'no contract at this address' as 'no claim'", async () => {
    const { registry } = await deployed();
    const reader = createClaimsReader(registry.source, "sim-contract-99");
    for (const read of [
      reader.readClaim(KEY),
      reader.checkShipment(KEY),
      reader.readRegistry(),
      reader.memberIndex(KEY),
    ]) {
      const error = await rejection(read);
      expect(error).toBeInstanceOf(MidnightError);
      expect(error.message).toBe("there is no financing registry at sim-contract-99");
    }
  });
});
