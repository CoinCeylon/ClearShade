import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { ContractState } from "@midnightntwrk/midnight-js-protocol/v9/compact-runtime";

import {
  ledger,
  pureCircuits,
  type Claim,
  type Ledger,
} from "../../managed/financing_registry/contract/index.js";
import { BLOCK_TIME_UNIT, MAX_CLAIM_LIFE, MAX_MEMBERS, ONE_HOUR, toBlockTime } from "../constants.js";
import {
  createRegistryPrivateState,
  toHex,
  WITNESS_ERRORS,
  withClaimSecret,
  type RegistryPrivateState,
} from "../witnesses.js";
import { canonical, collectBytes, fieldBytes, needle, reveals } from "./public-bytes.js";
import { ADMIN, FinancingRegistrySimulator } from "./simulator.js";

/*
 * Simulator tests for financing_registry (DESIGN §6.6, issue #12). Every secret here is a
 * fixed, obviously fake test vector: 32 copies of one byte.
 */

const filled = (byte: number) => new Uint8Array(32).fill(byte);

const ADMIN_SECRET = filled(0xad);
const BANK_A_SECRET = filled(0xa1);
const BANK_B_SECRET = filled(0xb2);
const OUTSIDER_SECRET = filled(0x0e);
const KEY = filled(0x77);
const OTHER_KEY = filled(0x78);
const CLAIM_SECRET_A = filled(0xc1);
const CLAIM_SECRET_B = filled(0xc2);

const WEEK = 7n * 24n * ONE_HOUR;
/** A fixed block time, in seconds: 15 January 2027. */
const T0 = 1_800_000_000n;

const tagOf = (memberSecret: Uint8Array) => pureCircuits.auditTag(memberSecret);
const leafOf = (memberSecret: Uint8Array) => pureCircuits.memberLeaf(tagOf(memberSecret));

const LEAF_A = leafOf(BANK_A_SECRET);
const LEAF_B = leafOf(BANK_B_SECRET);

type Party = "bank-a" | "bank-b" | "outsider" | "stranger";

/**
 * A registry at block time T0 with bank A and bank B as members. The outsider has a member
 * secret whose leaf was never added; the stranger has no secret at all.
 */
async function deployWithMembers(life?: bigint): Promise<FinancingRegistrySimulator> {
  const simulator = await FinancingRegistrySimulator.deploy({
    admin: createRegistryPrivateState({ adminSecret: ADMIN_SECRET }),
    parties: {
      "bank-a": createRegistryPrivateState({ memberSecret: BANK_A_SECRET }),
      "bank-b": createRegistryPrivateState({ memberSecret: BANK_B_SECRET }),
      outsider: createRegistryPrivateState({ memberSecret: OUTSIDER_SECRET }),
      stranger: createRegistryPrivateState(),
    } satisfies Record<Party, RegistryPrivateState>,
    blockTime: T0,
    ...(life === undefined ? {} : { life }),
  });
  await simulator.as(ADMIN).addMember(LEAF_A);
  await simulator.addMember(LEAF_B);
  return simulator;
}

type RegisterOptions = {
  key?: Uint8Array;
  registeredAt?: bigint;
  expiresAt?: bigint;
  claimSecret?: Uint8Array;
};

/** Files the claim secret in the party's private state, as a bank node does, then registers. */
function register(
  simulator: FinancingRegistrySimulator,
  party: Party,
  now: bigint,
  { key = KEY, registeredAt = now, expiresAt = now + WEEK, claimSecret }: RegisterOptions = {},
): Promise<Ledger> {
  const secret = claimSecret ?? (party === "bank-b" ? CLAIM_SECRET_B : CLAIM_SECRET_A);
  simulator.as(party).setBlockTime(now);
  simulator.setPrivateState(withClaimSecret(simulator.privateState(), key, secret));
  return simulator.registerClaim(key, registeredAt, expiresAt);
}

/** The claims of a ledger as plain data, to compare a ledger before and after a refused call. */
const claimsOf = (ledger: Ledger): [string, Claim][] =>
  [...ledger.claims].map(([key, claim]): [string, Claim] => [toHex(key), claim]);

const claimFor = (simulator: FinancingRegistrySimulator, key = KEY): Claim => {
  const ledger = simulator.ledger();
  expect(ledger.claims.member(key)).toBe(true);
  return ledger.claims.lookup(key);
};

describe("financing_registry", () => {
  // The first test of the contract: every expiry below depends on the unit of block time
  // (DESIGN §17).
  describe("block_time_unit_is_confirmed", () => {
    it("the runtime's block time is whole seconds, and toBlockTime converts Date.now() into it", async () => {
      const simulator = await FinancingRegistrySimulator.deploy({
        admin: createRegistryPrivateState({ adminSecret: ADMIN_SECRET }),
      });
      // No block time is set: the circuit sees what the runtime itself puts in the block context.
      const before = Date.now();
      await simulator.addMember(LEAF_A);
      const after = Date.now();
      const runtimeBlockTime = simulator.lastCall?.blockTime;

      expect(runtimeBlockTime).toBeDefined();
      expect(runtimeBlockTime).toBeGreaterThanOrEqual(toBlockTime(before));
      expect(runtimeBlockTime).toBeLessThanOrEqual(toBlockTime(after));
      // Seconds, not milliseconds: a thousand times smaller than Date.now().
      expect(runtimeBlockTime).toBeLessThan(BigInt(before) / 500n);
      expect(BLOCK_TIME_UNIT).toBe("seconds");
      expect(toBlockTime(1_800_000_000_999)).toBe(1_800_000_000n);
    });

    it("a registered_at in seconds is accepted; the same instant in milliseconds is 'in the future'", async () => {
      const simulator = await FinancingRegistrySimulator.deploy({
        admin: createRegistryPrivateState({ adminSecret: ADMIN_SECRET }),
        parties: { "bank-a": createRegistryPrivateState({ memberSecret: BANK_A_SECRET }) },
      });
      await simulator.addMember(LEAF_A);
      // The runtime's own clock again, as on a network.
      simulator.as("bank-a").setBlockTime(undefined);
      simulator.setPrivateState(withClaimSecret(simulator.privateState(), KEY, CLAIM_SECRET_A));

      const milliseconds = BigInt(Date.now());
      await expect(simulator.registerClaim(KEY, milliseconds, milliseconds + WEEK * 1000n)).rejects.toThrow(
        "failed assert: registered_at is in the future",
      );

      const seconds = toBlockTime(Date.now());
      await simulator.registerClaim(KEY, seconds, seconds + WEEK);
      expect(claimFor(simulator).registered_at).toBe(seconds);
    });

    it("the simulator's block time, the one-hour literal and MAX_CLAIM_LIFE are in that unit", async () => {
      const simulator = await deployWithMembers();
      expect(simulator.lastCall?.blockTime).toBe(T0);
      expect(ONE_HOUR).toBe(3_600n);
      expect(MAX_CLAIM_LIFE).toBe(31_536_000n);
      expect(simulator.ledger().max_claim_life).toBe(MAX_CLAIM_LIFE);

      // The literal in the contract is ONE_HOUR: one second inside the hour passes, the hour itself does not.
      await expect(register(simulator, "bank-a", T0, { registeredAt: T0 - ONE_HOUR })).rejects.toThrow(
        "registered_at is stale",
      );
      await register(simulator, "bank-a", T0, { registeredAt: T0 - ONE_HOUR + 1n });
    });
  });

  describe("constructor and hashes", () => {
    it("stores the admin commitment and the lifetime cap, and starts empty", async () => {
      const simulator = await FinancingRegistrySimulator.deploy({
        admin: createRegistryPrivateState({ adminSecret: ADMIN_SECRET }),
        life: 1234n,
      });
      const ledger = simulator.ledger();
      expect(toHex(ledger.admin_commitment)).toBe(toHex(pureCircuits.adminKey(ADMIN_SECRET)));
      expect(ledger.max_claim_life).toBe(1234n);
      expect(ledger.claims.isEmpty()).toBe(true);
      expect(ledger.members.firstFree()).toBe(0n);
    });

    it("cannot be deployed without an admin secret", async () => {
      await expect(
        FinancingRegistrySimulator.deploy({ admin: createRegistryPrivateState() }),
      ).rejects.toThrow(WITNESS_ERRORS.noAdminSecret);
    });

    it("the exported hashes are the formulas of DESIGN §6.2, recomputed here with SHA-256", () => {
      const tag = (text: string) => {
        const out = new Uint8Array(32);
        out.set(new TextEncoder().encode(text));
        return out;
      };
      const sha256 = (...parts: Uint8Array[]) => {
        const hash = createHash("sha256");
        for (const part of parts) hash.update(part);
        return hash.digest("hex");
      };
      const secret = filled(0x5a);
      const key = filled(0x6b);
      expect(toHex(pureCircuits.adminKey(secret))).toBe(sha256(tag("clearshade:admin"), secret));
      expect(toHex(pureCircuits.auditTag(secret))).toBe(sha256(tag("clearshade:audit"), secret));
      expect(toHex(pureCircuits.memberLeaf(secret))).toBe(sha256(tag("clearshade:member"), secret));
      expect(toHex(pureCircuits.ownerCommitment(secret))).toBe(sha256(tag("clearshade:owner"), secret));
      expect(toHex(pureCircuits.auditCommitment(secret, key))).toBe(
        sha256(tag("clearshade:claim-audit"), secret, key),
      );
    });

    it("every hash has its own domain: one input gives five different values", () => {
      const input = filled(0x5a);
      const values = [
        pureCircuits.adminKey(input),
        pureCircuits.auditTag(input),
        pureCircuits.memberLeaf(input),
        pureCircuits.ownerCommitment(input),
        pureCircuits.auditCommitment(input, input),
      ].map(toHex);
      expect(new Set(values).size).toBe(5);
    });
  });

  describe("member_registers_claim", () => {
    it("stores the claim under the key with both commitments and both times", async () => {
      const simulator = await deployWithMembers();
      const ledger = await register(simulator, "bank-a", T0, {
        registeredAt: T0 - 60n,
        expiresAt: T0 + 5n * WEEK,
      });

      expect(ledger.claims.size()).toBe(1n);
      const claim = ledger.claims.lookup(KEY);
      expect(toHex(claim.owner_commitment)).toBe(toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_A)));
      expect(toHex(claim.audit_commitment)).toBe(
        toHex(pureCircuits.auditCommitment(tagOf(BANK_A_SECRET), KEY)),
      );
      expect(claim.registered_at).toBe(T0 - 60n);
      expect(claim.expires_at).toBe(T0 + 5n * WEEK);
    });

    it("a member at any leaf index can register, and claims on different keys do not interfere", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      // Bank B's leaf is the second one in the tree.
      const ledger = await register(simulator, "bank-b", T0, { key: OTHER_KEY });
      expect(ledger.claims.size()).toBe(2n);
      expect(toHex(ledger.claims.lookup(OTHER_KEY).owner_commitment)).toBe(
        toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_B)),
      );
    });

    it("cannot register without the claim secret for the key", async () => {
      const simulator = await deployWithMembers();
      simulator.as("bank-a").setBlockTime(T0);
      await expect(simulator.registerClaim(KEY, T0, T0 + WEEK)).rejects.toThrow(WITNESS_ERRORS.noClaimSecret);
      expect(simulator.ledger().claims.isEmpty()).toBe(true);
    });
  });

  describe("second_member_refused_on_same_key", () => {
    it("refuses bank B while bank A's claim is live, and leaves the claim as it was", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      const before = claimsOf(simulator.ledger());

      await expect(register(simulator, "bank-b", T0 + 60n)).rejects.toThrow(
        "failed assert: Shipment already has an active claim",
      );
      expect(claimsOf(simulator.ledger())).toEqual(before);
    });
  });

  describe("same_member_refused_on_same_key", () => {
    it("refuses bank A's own second registration, even with a new claim secret", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      const before = claimsOf(simulator.ledger());

      await expect(register(simulator, "bank-a", T0 + 60n, { claimSecret: filled(0xc9) })).rejects.toThrow(
        "failed assert: Shipment already has an active claim",
      );
      expect(claimsOf(simulator.ledger())).toEqual(before);
    });
  });

  describe("non_member_proof_fails", () => {
    it("an outsider has no path: the honest witness stops before any proof", async () => {
      const simulator = await deployWithMembers();
      await expect(register(simulator, "outsider", T0)).rejects.toThrow(WITNESS_ERRORS.notAMember);
      expect(simulator.ledger().claims.isEmpty()).toBe(true);
    });

    it("a party with no member secret cannot register", async () => {
      const simulator = await deployWithMembers();
      await expect(register(simulator, "stranger", T0)).rejects.toThrow(WITNESS_ERRORS.noMemberSecret);
      expect(simulator.ledger().claims.isEmpty()).toBe(true);
    });

    it("an outsider who presents a member's path is refused: the path is not for its own leaf", async () => {
      const simulator = await deployWithMembers();
      // The leaves are public, so anyone can compute a real member's path.
      simulator.useWitnesses({
        memberPath: ({ privateState, ledger }) => {
          const path = ledger.members.findPathForLeaf(LEAF_A);
          if (path === undefined) throw new Error("bank A's leaf is missing from the test tree");
          return [privateState, path];
        },
      });
      await expect(register(simulator, "outsider", T0)).rejects.toThrow(
        "failed assert: Path is not for this member",
      );
      expect(simulator.ledger().claims.isEmpty()).toBe(true);
    });

    it("an outsider who grafts its own leaf onto a member's path is refused: the root is wrong", async () => {
      const simulator = await deployWithMembers();
      simulator.useWitnesses({
        memberPath: ({ privateState, ledger }, leaf) => {
          const path = ledger.members.findPathForLeaf(LEAF_A);
          if (path === undefined) throw new Error("bank A's leaf is missing from the test tree");
          return [privateState, { leaf, path: path.path }];
        },
      });
      await expect(register(simulator, "outsider", T0)).rejects.toThrow("failed assert: Not a member");
      expect(simulator.ledger().claims.isEmpty()).toBe(true);
    });
  });

  describe("only_owner_can_release", () => {
    it("refuses a member that holds a different claim secret for the key", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      const before = claimsOf(simulator.ledger());

      simulator.as("bank-b");
      simulator.setPrivateState(withClaimSecret(simulator.privateState(), KEY, CLAIM_SECRET_B));
      await expect(simulator.releaseClaim(KEY)).rejects.toThrow("failed assert: Not the claim owner");
      expect(claimsOf(simulator.ledger())).toEqual(before);
    });

    it("refuses a party that holds no claim secret for the key", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      await expect(simulator.as("bank-b").releaseClaim(KEY)).rejects.toThrow(WITNESS_ERRORS.noClaimSecret);
      expect(simulator.ledger().claims.member(KEY)).toBe(true);
    });

    it("the owner releases its claim, and the key is free again", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      await register(simulator, "bank-b", T0, { key: OTHER_KEY });

      const ledger = await simulator.as("bank-a").releaseClaim(KEY);
      expect(ledger.claims.member(KEY)).toBe(false);
      // Only that claim went.
      expect(ledger.claims.member(OTHER_KEY)).toBe(true);
      expect(ledger.claims.size()).toBe(1n);

      await register(simulator, "bank-b", T0 + 60n);
      expect(toHex(claimFor(simulator).owner_commitment)).toBe(
        toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_B)),
      );
    });

    it("release needs the claim secret only, not membership", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      // The stranger has no member secret; it is handed the claim secret.
      simulator.as("stranger");
      simulator.setPrivateState(withClaimSecret(simulator.privateState(), KEY, CLAIM_SECRET_A));
      const ledger = await simulator.releaseClaim(KEY);
      expect(ledger.claims.member(KEY)).toBe(false);
    });
  });

  describe("release_of_unknown_key_fails", () => {
    it("refuses a key that has no claim", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      simulator.setPrivateState(withClaimSecret(simulator.privateState(), OTHER_KEY, CLAIM_SECRET_A));
      await expect(simulator.releaseClaim(OTHER_KEY)).rejects.toThrow("failed assert: No claim for this key");
      expect(simulator.ledger().claims.size()).toBe(1n);
    });

    it("refuses a second release of the same claim", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      await simulator.releaseClaim(KEY);
      await expect(simulator.releaseClaim(KEY)).rejects.toThrow("failed assert: No claim for this key");
    });
  });

  describe("expired_claim_can_be_registered_again", () => {
    it("the key is taken until expires_at, and free from that second on", async () => {
      const simulator = await deployWithMembers();
      const expiresAt = T0 + WEEK;
      await register(simulator, "bank-a", T0, { expiresAt });

      // One second before the expiry the claim still counts.
      await expect(register(simulator, "bank-b", expiresAt - 1n)).rejects.toThrow(
        "failed assert: Shipment already has an active claim",
      );

      const ledger = await register(simulator, "bank-b", expiresAt);
      expect(ledger.claims.size()).toBe(1n);
      const claim = ledger.claims.lookup(KEY);
      expect(toHex(claim.owner_commitment)).toBe(toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_B)));
      expect(toHex(claim.audit_commitment)).toBe(
        toHex(pureCircuits.auditCommitment(tagOf(BANK_B_SECRET), KEY)),
      );
      expect(claim.registered_at).toBe(expiresAt);

      // The first owner's secret no longer opens the claim.
      await expect(simulator.as("bank-a").releaseClaim(KEY)).rejects.toThrow(
        "failed assert: Not the claim owner",
      );
    });

    it("the same member can register again after its own claim expired", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0, { expiresAt: T0 + WEEK });
      const ledger = await register(simulator, "bank-a", T0 + WEEK + 5n, { claimSecret: filled(0xc9) });
      expect(toHex(ledger.claims.lookup(KEY).owner_commitment)).toBe(
        toHex(pureCircuits.ownerCommitment(filled(0xc9))),
      );
    });
  });

  describe("expiry_beyond_cap_refused_on_register", () => {
    it("accepts an expiry exactly at registered_at + max_claim_life and refuses one second more", async () => {
      const simulator = await deployWithMembers();
      await expect(
        register(simulator, "bank-a", T0, { expiresAt: T0 + MAX_CLAIM_LIFE + 1n }),
      ).rejects.toThrow("failed assert: Expiry beyond lifetime cap");
      expect(simulator.ledger().claims.isEmpty()).toBe(true);

      await register(simulator, "bank-a", T0, { expiresAt: T0 + MAX_CLAIM_LIFE });
      expect(claimFor(simulator).expires_at).toBe(T0 + MAX_CLAIM_LIFE);
    });

    it("counts the cap from registered_at, not from the block time", async () => {
      const simulator = await deployWithMembers();
      const registeredAt = T0 - 600n;
      await expect(
        register(simulator, "bank-a", T0, { registeredAt, expiresAt: T0 + MAX_CLAIM_LIFE }),
      ).rejects.toThrow("failed assert: Expiry beyond lifetime cap");
      await register(simulator, "bank-a", T0, { registeredAt, expiresAt: registeredAt + MAX_CLAIM_LIFE });
    });

    it("uses the cap the contract was deployed with", async () => {
      const simulator = await deployWithMembers(100n);
      await expect(register(simulator, "bank-a", T0, { expiresAt: T0 + 101n })).rejects.toThrow(
        "failed assert: Expiry beyond lifetime cap",
      );
      await register(simulator, "bank-a", T0, { expiresAt: T0 + 100n });
    });
  });

  describe("expiry_in_the_past_refused", () => {
    it("refuses an expiry before or at the block time, and accepts the next second", async () => {
      const simulator = await deployWithMembers();
      for (const expiresAt of [T0 - WEEK, T0 - 1n, T0]) {
        await expect(register(simulator, "bank-a", T0, { expiresAt })).rejects.toThrow(
          "failed assert: Expiry is not in the future",
        );
      }
      expect(simulator.ledger().claims.isEmpty()).toBe(true);

      await register(simulator, "bank-a", T0, { expiresAt: T0 + 1n });
      expect(claimFor(simulator).expires_at).toBe(T0 + 1n);
    });
  });

  describe("stale_registered_at_refused", () => {
    it("refuses a registered_at one hour or more behind the block time", async () => {
      const simulator = await deployWithMembers();
      for (const registeredAt of [T0 - ONE_HOUR, T0 - ONE_HOUR - 1n, T0 - WEEK, 0n]) {
        await expect(register(simulator, "bank-a", T0, { registeredAt })).rejects.toThrow(
          "failed assert: registered_at is stale",
        );
      }
      expect(simulator.ledger().claims.isEmpty()).toBe(true);

      await register(simulator, "bank-a", T0, { registeredAt: T0 - ONE_HOUR + 1n });
      expect(claimFor(simulator).registered_at).toBe(T0 - ONE_HOUR + 1n);
    });
  });

  describe("future_registered_at_refused", () => {
    it("refuses a registered_at ahead of the block time, and accepts the block time itself", async () => {
      const simulator = await deployWithMembers();
      // The largest Uint<64> is refused by the same check, before any arithmetic on it.
      for (const registeredAt of [T0 + 1n, T0 + ONE_HOUR, 2n ** 64n - 1n]) {
        await expect(
          register(simulator, "bank-a", T0, { registeredAt, expiresAt: T0 + WEEK }),
        ).rejects.toThrow("failed assert: registered_at is in the future");
      }
      expect(simulator.ledger().claims.isEmpty()).toBe(true);

      await register(simulator, "bank-a", T0, { registeredAt: T0 });
      expect(claimFor(simulator).registered_at).toBe(T0);
    });
  });

  describe("audit_commitment_matches_auditor_recomputation", () => {
    it("the auditor's tags single out the registering bank, and only that bank", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      await register(simulator, "bank-b", T0, { key: OTHER_KEY });

      // What the consortium auditor holds: each member's audit tag, given at onboarding.
      const tags = { "bank-a": tagOf(BANK_A_SECRET), "bank-b": tagOf(BANK_B_SECRET) };
      const ledger = simulator.ledger();
      // The auditor checks each tag against the member's leaf before trusting it.
      for (const tag of Object.values(tags))
        expect(ledger.members.findPathForLeaf(pureCircuits.memberLeaf(tag))).toBeDefined();

      const claimant = (key: Uint8Array) =>
        Object.entries(tags)
          .filter(
            ([, tag]) =>
              toHex(pureCircuits.auditCommitment(tag, key)) ===
              toHex(ledger.claims.lookup(key).audit_commitment),
          )
          .map(([party]) => party);
      expect(claimant(KEY)).toEqual(["bank-a"]);
      expect(claimant(OTHER_KEY)).toEqual(["bank-b"]);
    });

    it("an audit commitment is bound to its key: the same bank's two claims do not match each other", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      await register(simulator, "bank-a", T0, { key: OTHER_KEY, claimSecret: filled(0xc9) });
      const ledger = simulator.ledger();
      expect(toHex(ledger.claims.lookup(KEY).audit_commitment)).not.toBe(
        toHex(ledger.claims.lookup(OTHER_KEY).audit_commitment),
      );
      expect(toHex(ledger.claims.lookup(KEY).owner_commitment)).not.toBe(
        toHex(ledger.claims.lookup(OTHER_KEY).owner_commitment),
      );
    });
  });

  describe("register_reveals_no_member_identity", () => {
    const identity = {
      "member secret": BANK_A_SECRET,
      "audit tag": tagOf(BANK_A_SECRET),
      "member leaf": LEAF_A,
      "claim secret": CLAIM_SECRET_A,
    };

    it("no value registerClaim writes to the ledger is the member secret, the audit tag or the leaf", async () => {
      const simulator = await deployWithMembers();
      const ledger = await register(simulator, "bank-a", T0);

      // Everything the indexer shows of this contract except the member tree, whose leaves the
      // admin published when it added them.
      const visible = {
        admin: ledger.admin_commitment,
        life: ledger.max_claim_life,
        claims: [...ledger.claims],
      };
      for (const [name, secret] of Object.entries(identity))
        expect(reveals(visible, secret), `${name} on the ledger`).toBe(false);
      // The scan does find what is there.
      expect(reveals(visible, KEY)).toBe(true);
      expect(reveals(visible, pureCircuits.ownerCommitment(CLAIM_SECRET_A))).toBe(true);
    });

    it("the public part of the transaction holds the key, the times, the root and two commitments, and nothing of the member", async () => {
      const simulator = await deployWithMembers();
      const path = simulator.ledger().members.findPathForLeaf(LEAF_A);
      const root = simulator.ledger().members.root();
      await register(simulator, "bank-a", T0);
      const call = simulator.lastCall;
      if (call === undefined || path === undefined) throw new Error("the registration left no record");

      for (const [name, secret] of Object.entries(identity))
        expect(reveals(call.public, secret), `${name} in the public transcript`).toBe(false);
      // The Merkle path would say which leaf the proof is for: no sibling on it is public.
      // (A sibling that stands for an empty part of the tree is a short constant, the same for
      // every leaf; only the others are searched for. The first is bank B's hashed leaf.)
      expect(path.path).toHaveLength(10);
      const siblings = path.path
        .map(({ sibling }) => fieldBytes(sibling.field))
        .filter((sibling) => sibling.findLastIndex((byte) => byte !== 0) >= 16);
      expect(siblings.length).toBeGreaterThan(0);
      for (const sibling of siblings) expect(reveals(call.public, sibling)).toBe(false);

      // Exactly these 32-byte values are public, and each is expected.
      const expected = [
        KEY,
        fieldBytes(root.field),
        pureCircuits.ownerCommitment(CLAIM_SECRET_A),
        pureCircuits.auditCommitment(tagOf(BANK_A_SECRET), KEY),
      ].map(needle);
      const long = [...new Set(collectBytes(call.public).filter((hex) => hex.length > 32))];
      expect(long.sort()).toEqual([...expected].sort());

      // The same scan does find the secrets where they belong: in the private witness outputs,
      // which go to the local proof server only.
      expect(reveals(call.privateTranscriptOutputs, BANK_A_SECRET)).toBe(true);
      expect(reveals(call.privateTranscriptOutputs, CLAIM_SECRET_A)).toBe(true);
    });

    it("two members' registrations differ in the audit commitment and in nothing else", async () => {
      // The same key, times and claim secret, registered by bank A in one registry and by bank B
      // in an identical one.
      const publicPartOf = async (party: Party, memberSecret: Uint8Array) => {
        const simulator = await deployWithMembers();
        const ledger = await register(simulator, party, T0, { claimSecret: CLAIM_SECRET_A });
        if (simulator.lastCall === undefined) throw new Error("the registration left no record");
        const auditCommitment = needle(pureCircuits.auditCommitment(tagOf(memberSecret), KEY));
        const text = canonical({ call: simulator.lastCall.public, claims: [...ledger.claims] });
        expect(text).toContain(auditCommitment);
        return text.replaceAll(auditCommitment, "<audit commitment>");
      };

      const byBankA = await publicPartOf("bank-a", BANK_A_SECRET);
      const byBankB = await publicPartOf("bank-b", BANK_B_SECRET);
      expect(byBankA).toBe(byBankB);
    });

    it("releaseClaim publishes the key and the claim it read, both on the ledger already, and nothing of the owner", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      const claim = claimFor(simulator);
      await simulator.releaseClaim(KEY);
      const call = simulator.lastCall;
      if (call === undefined) throw new Error("the release left no record");

      for (const [name, secret] of Object.entries(identity))
        expect(reveals(call.public, secret), `${name} in the public transcript`).toBe(false);
      const long = [...new Set(collectBytes(call.public).filter((hex) => hex.length > 32))];
      expect(long.sort()).toEqual([KEY, claim.owner_commitment, claim.audit_commitment].map(needle).sort());
      // Release never asks for the member secret, so it cannot leak it.
      expect(reveals(call.privateTranscriptOutputs, CLAIM_SECRET_A)).toBe(true);
      expect(reveals(call.privateTranscriptOutputs, BANK_A_SECRET)).toBe(false);
    });
  });

  describe("admin_adds_member", () => {
    it("appends the leaf, and the new member can register at once", async () => {
      const simulator = await deployWithMembers();
      const leaf = leafOf(OUTSIDER_SECRET);
      const before = simulator.ledger();
      expect(before.members.findPathForLeaf(leaf)).toBeUndefined();

      const after = await simulator.as(ADMIN).addMember(leaf);
      expect(after.members.firstFree()).toBe(before.members.firstFree() + 1n);
      expect(after.members.findPathForLeaf(leaf)).toBeDefined();
      expect(after.members.root().field).not.toBe(before.members.root().field);

      await register(simulator, "outsider", T0);
      expect(simulator.ledger().claims.member(KEY)).toBe(true);
    });

    it("refuses a caller whose admin secret is not the deployer's", async () => {
      const simulator = await deployWithMembers();
      simulator.addParty("impostor", createRegistryPrivateState({ adminSecret: filled(0xee) }));
      const before = simulator.ledger().members.root().field;

      await expect(simulator.as("impostor").addMember(leafOf(OUTSIDER_SECRET))).rejects.toThrow(
        "failed assert: Only the admin can do this",
      );
      expect(simulator.ledger().members.root().field).toBe(before);
    });

    it("refuses a caller with no admin secret, a member bank included", async () => {
      const simulator = await deployWithMembers();
      await expect(simulator.as("bank-a").addMember(leafOf(OUTSIDER_SECRET))).rejects.toThrow(
        WITNESS_ERRORS.noAdminSecret,
      );
    });

    // 1,022 circuit calls to fill the tree: about 11 seconds on an idle laptop. On a CI runner,
    // beside the other packages' tests and builds, the same loop took about three minutes.
    it("refuses a leaf once all 1,024 places are taken", { timeout: 600_000 }, async () => {
      const simulator = await deployWithMembers();
      simulator.as(ADMIN);
      for (let index = 2; index < MAX_MEMBERS; index += 1) {
        const leaf = new Uint8Array(32).fill(0xf0);
        new DataView(leaf.buffer).setUint32(0, index);
        await simulator.addMember(leaf);
      }
      expect(simulator.ledger().members.isFull()).toBe(true);
      expect(simulator.ledger().members.firstFree()).toBe(BigInt(MAX_MEMBERS));

      await expect(simulator.addMember(leafOf(OUTSIDER_SECRET))).rejects.toThrow(
        "failed assert: Member list is full",
      );
      // A full tree still serves its members.
      await register(simulator, "bank-b", T0);
    });
  });

  describe("the state as an indexer serves it", () => {
    it("serialises to bytes that decode to the same ledger, with the verifier keys asked for", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);

      const decoded = ContractState.deserialize(simulator.serializedState());
      const again = ledger(decoded.data);
      expect(again.claims.size()).toBe(1n);
      expect(toHex(again.claims.lookup(KEY).owner_commitment)).toBe(
        toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_A)),
      );
      expect(again.members.root().field).toBe(simulator.ledger().members.root().field);
      // The simulator registers no operation unless asked to.
      expect(decoded.operations()).toEqual([]);

      // A verifier key must be a real one: the committed keys of two circuits.
      const key = (circuit: string) =>
        readFileSync(new URL(`../../managed/financing_registry/keys/${circuit}.verifier`, import.meta.url));
      const withKeys = ContractState.deserialize(
        simulator.serializedState({ registerClaim: key("registerClaim"), releaseClaim: key("releaseClaim") }),
      );
      expect(withKeys.operations().sort()).toEqual(["registerClaim", "releaseClaim"]);
      expect(toHex(withKeys.operation("releaseClaim")?.verifierKey ?? new Uint8Array())).toBe(
        toHex(key("releaseClaim")),
      );
      expect(() => simulator.serializedState({ registerClaim: filled(0x11) })).toThrow();
    });
  });

  describe("a refused call changes nothing", () => {
    it("neither the ledger nor the caller's private state moves", async () => {
      const simulator = await deployWithMembers();
      await register(simulator, "bank-a", T0);
      const ledgerBefore = canonical({
        claims: [...simulator.ledger().claims],
        root: simulator.ledger().members.root(),
      });
      const privateBefore = simulator.privateState("bank-b");

      await expect(
        simulator
          .as("bank-b")
          .setBlockTime(T0)
          .registerClaim(KEY, T0, T0 + WEEK),
      ).rejects.toThrow("Shipment already has an active claim");
      expect(
        canonical({ claims: [...simulator.ledger().claims], root: simulator.ledger().members.root() }),
      ).toBe(ledgerBefore);
      expect(simulator.privateState("bank-b")).toBe(privateBefore);
    });
  });
});
