import { inspect } from "node:util";

import { MAX_CLAIM_LIFE, pureCircuits, toHex } from "@clearshade/financing-registry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  ClaimExists,
  ClaimExpired,
  ClaimNotFound,
  createClaimsReader,
  ExpiryBeyondCap,
  MidnightError,
  MidnightNetworkError,
  NotAMember,
  NotClaimOwner,
  ProofServerUnavailable,
  RegistryRefusal,
  StaleMembershipRoot,
  StaleRegisteredAt,
} from "../src/index.js";
import {
  claimOwnedBy,
  deployRegistry,
  joinRegistry,
  memberLeafOf,
  type RegistryTransport,
} from "../src/registry-entry.js";
import { simulatedRegistry } from "../src/testing.js";
import {
  ADMIN_SECRET,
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
  SECRETS_HEX,
  WEEK,
} from "./fixtures.js";

/*
 * The registry client against the contract simulator: the real circuits and the real assertion
 * errors, with no node, proof server or indexer. The same steps against the local network are
 * in test/integration.
 */

const register = (
  client: Awaited<ReturnType<typeof deployed>>["bankA"],
  now: bigint,
  claimSecret = CLAIM_SECRET_A,
  key = KEY,
) => client.registerClaim({ key, registeredAt: now, expiresAt: now + WEEK, claimSecret });

/** A transport that fails with `failures` in turn before it lets calls through to `inner`. */
function failingFirst(inner: RegistryTransport, failures: Error[]): RegistryTransport & { attempts: number } {
  const transport = {
    attempts: 0,
    deploy: inner.deploy,
    verify: inner.verify,
    call: (...args: Parameters<RegistryTransport["call"]>) => {
      const failure = failures[transport.attempts];
      transport.attempts += 1;
      return failure === undefined ? inner.call(...args) : Promise.reject(failure);
    },
  };
  return transport;
}

const txFailed = () => Object.assign(new Error("transaction failed"), { code: "MIDNIGHT_JS_C_TX_FAILED" });
const proofDown = () =>
  Object.assign(new Error("proof server unreachable"), { code: "MIDNIGHT_JS_PR_PROOF_SERVER_UNAVAILABLE" });

describe("deploy_register_read_release_roundtrip (simulated)", () => {
  it("deploys, adds members, registers, reads the claim as active, releases, and reads null", async () => {
    const registry = simulatedRegistry();
    const { client: admin, deployTx } = await deployRegistry(registry.deps, {
      maxClaimLife: MAX_CLAIM_LIFE,
      adminSecret: ADMIN_SECRET,
    });
    expect(deployTx).toEqual({
      txId: "sim-tx-0001",
      txHash: "sim-hash-0001",
      blockHeight: 101n,
      explorerUrl: "",
    });
    expect(admin.address).toBe("sim-contract-1");

    const first = await admin.addMember(memberLeafOf(BANK_A));
    const second = await admin.addMember(memberLeafOf(BANK_B));
    expect(first.index).toBe(0n);
    expect(second).toMatchObject({ index: 1n, txId: "sim-tx-0003", blockHeight: 103n });

    const reader = createClaimsReader(registry.source, admin.address);
    const bankA = await joinRegistry(registry.deps, admin.address, { memberSecret: BANK_A });
    const now = await reader.latestBlockTime();
    const tx = await bankA.registerClaim({
      key: KEY,
      registeredAt: now,
      expiresAt: now + WEEK,
      claimSecret: CLAIM_SECRET_A,
    });
    expect(tx).toEqual({ txId: "sim-tx-0004", txHash: "sim-hash-0004", blockHeight: 104n, explorerUrl: "" });

    const check = await reader.checkShipment(KEY);
    expect(check.financed).toBe(true);
    expect(check.claim).toMatchObject({ registeredAt: now, expiresAt: now + WEEK });

    await bankA.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A });
    expect(await reader.readClaim(KEY)).toBeNull();
  });

  it("links a transaction to the explorer by its hash where the network has one", async () => {
    const registry = simulatedRegistry();
    const deps = { ...registry.deps, config: { explorerTxUrl: "https://explorer.example.org/tx/{hash}" } };
    const { client, deployTx } = await deployRegistry(deps, {
      maxClaimLife: 100n,
      adminSecret: ADMIN_SECRET,
    });
    expect(deployTx.explorerUrl).toBe("https://explorer.example.org/tx/sim-hash-0001");
    expect((await client.addMember(memberLeafOf(BANK_A))).explorerUrl).toBe(
      "https://explorer.example.org/tx/sim-hash-0002",
    );
  });
});

describe("second_register_raises_claim_exists (simulated)", () => {
  it("refuses the second bank with ClaimExists, and says the claim is not its own", async () => {
    const { registry, bankA, bankB } = await deployed();
    await register(bankA, registry.clock.seconds);
    const before = registry.transactions;

    const error = await rejection(register(bankB, registry.clock.seconds, CLAIM_SECRET_B));
    expect(error).toBeInstanceOf(ClaimExists);
    expect(error).toMatchObject({ code: "already_financed", ownedByCaller: false });
    expect(registry.transactions).toBe(before);
  });

  it("tells a bank when the live claim is its own, from an attempt whose outcome it did not see", async () => {
    const { registry, bankA } = await deployed();
    await register(bankA, registry.clock.seconds);
    // The same key with the same claim secret, as a saga does after a restart.
    const error = await rejection(register(bankA, registry.clock.seconds));
    expect(error).toMatchObject({ code: "already_financed", ownedByCaller: true });
    // With another claim secret it is not recognised as its own.
    expect(await rejection(register(bankA, registry.clock.seconds, filled(0xc9)))).toMatchObject({
      ownedByCaller: false,
    });
  });

  it("leaves ownedByCaller undefined when the claim cannot be read back", async () => {
    const { registry, bankA, join } = await deployed();
    await register(bankA, registry.clock.seconds);
    const blind = await join(
      { memberSecret: BANK_B },
      {
        source: {
          ...registry.source,
          snapshot: () => Promise.reject(new MidnightNetworkError("down", false)),
        },
      },
    );
    const error = await rejection(register(blind, registry.clock.seconds, CLAIM_SECRET_B));
    expect(error).toBeInstanceOf(ClaimExists);
    expect((error as ClaimExists).ownedByCaller).toBeUndefined();
  });

  describe("does_not_retry_claim_exists", () => {
    it("reaches the contract once", async () => {
      const { registry, bankA, bankB } = await deployed();
      await register(bankA, registry.clock.seconds);
      const calls = registry.calls.length;
      await expect(register(bankB, registry.clock.seconds, CLAIM_SECRET_B)).rejects.toBeInstanceOf(
        ClaimExists,
      );
      expect(registry.calls).toHaveLength(calls + 1);
    });
  });
});

describe("refusals by the contract, as typed errors", () => {
  it("raises the error of each refusal a bank can meet", async () => {
    const { registry, bankA, bankB, join } = await deployed();
    const now = registry.clock.seconds;
    const outsider = await join({ memberSecret: OUTSIDER });
    const stranger = await join({});

    expect(await rejection(register(outsider, now))).toBeInstanceOf(NotAMember);
    expect(await rejection(register(stranger, now))).toMatchObject({ code: "member_secret_missing" });
    expect(
      await rejection(
        bankA.registerClaim({
          key: KEY,
          registeredAt: now - 3_600n,
          expiresAt: now + WEEK,
          claimSecret: CLAIM_SECRET_A,
        }),
      ),
    ).toBeInstanceOf(StaleRegisteredAt);
    expect(
      await rejection(
        bankA.registerClaim({
          key: KEY,
          registeredAt: now + 1n,
          expiresAt: now + WEEK,
          claimSecret: CLAIM_SECRET_A,
        }),
      ),
    ).toMatchObject({ code: "registered_at_in_future" });
    expect(
      await rejection(
        bankA.registerClaim({ key: KEY, registeredAt: now, expiresAt: now, claimSecret: CLAIM_SECRET_A }),
      ),
    ).toMatchObject({ code: "expiry_not_in_future" });
    expect(
      await rejection(
        bankA.registerClaim({
          key: KEY,
          registeredAt: now,
          expiresAt: now + MAX_CLAIM_LIFE + 1n,
          claimSecret: CLAIM_SECRET_A,
        }),
      ),
    ).toBeInstanceOf(ExpiryBeyondCap);
    expect(await rejection(bankA.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A }))).toBeInstanceOf(
      ClaimNotFound,
    );

    await register(bankA, now);
    expect(await rejection(bankB.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_B }))).toBeInstanceOf(
      NotClaimOwner,
    );
    expect(await rejection(bankA.addMember(memberLeafOf(OUTSIDER)))).toMatchObject({
      code: "admin_secret_missing",
    });
    const impostor = await join({ adminSecret: filled(0xee) });
    const refused = await rejection(impostor.addMember(memberLeafOf(OUTSIDER)));
    expect(refused).toBeInstanceOf(RegistryRefusal);
    expect(refused).toMatchObject({ code: "not_admin" });
    // None of them moved the ledger.
    expect((await registry.source.snapshot(bankA.address))?.claimCount).toBe(1n);
    expect((await registry.source.snapshot(bankA.address))?.memberCount).toBe(2n);
  });

  it("release needs the claim secret only: a client with no member secret can release", async () => {
    const { registry, bankA, join } = await deployed();
    await register(bankA, registry.clock.seconds);
    const holder = await join({});
    await holder.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A });
    expect((await registry.source.snapshot(bankA.address))?.claim(KEY)).toBeNull();
  });
});

describe("private_state_receives_claim_secret_before_call", () => {
  it("gives a call the caller's member secret and the claim secret of its key, and nothing else", async () => {
    const { registry, bankA } = await deployed();
    await register(bankA, registry.clock.seconds, CLAIM_SECRET_A, KEY);
    await register(bankA, registry.clock.seconds, filled(0xc9), OTHER_KEY);

    const [first, second] = registry.calls.filter(({ call }) => call.circuit === "registerClaim");
    expect(first?.as).toEqual({ memberSecret: BANK_A, claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } });
    // The second call does not carry the first call's claim secret.
    expect(second?.as).toEqual({ memberSecret: BANK_A, claimSecrets: { [toHex(OTHER_KEY)]: filled(0xc9) } });
  });

  it("gives a release the claim secret, and an admin call the admin secret and no claim secret", async () => {
    const { registry, admin, bankA } = await deployed();
    await register(bankA, registry.clock.seconds);
    await bankA.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A });
    await admin.addMember(memberLeafOf(OUTSIDER));

    expect(registry.calls.at(-2)?.as).toEqual({
      memberSecret: BANK_A,
      claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A },
    });
    expect(registry.calls.at(-1)?.as).toEqual({ adminSecret: ADMIN_SECRET, claimSecrets: {} });
  });

  it("has the private state in place when the transport starts the call", async () => {
    const { registry, join } = await deployed();
    const seen: unknown[] = [];
    const watching: RegistryTransport = {
      ...registry.transport,
      call: (address, as, call) => {
        // The witnesses read `as` during the call: it must be complete on entry.
        seen.push(structuredClone(as));
        return registry.transport.call(address, as, call);
      },
    };
    const bankA = await join({ memberSecret: BANK_A }, { transport: watching });
    await register(bankA, registry.clock.seconds);
    expect(seen).toEqual([{ memberSecret: BANK_A, claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } }]);
  });
});

describe("retries_proof_server_unavailable_with_backoff", () => {
  it("registers after the proof server comes back, having waited 1 s and 2 s", async () => {
    const { registry, join } = await deployed();
    const transport = failingFirst(registry.transport, [proofDown(), proofDown()]);
    const delays: number[] = [];
    const bankA = await join(
      { memberSecret: BANK_A },
      { transport, retry: { sleep: (ms) => (delays.push(ms), Promise.resolve()) } },
    );
    await register(bankA, registry.clock.seconds);
    expect(transport.attempts).toBe(3);
    expect(delays).toEqual([1_000, 2_000]);
    expect((await registry.source.snapshot(bankA.address))?.claim(KEY)).not.toBeNull();
  });

  it("fails with ProofServerUnavailable after five attempts, and registers nothing", async () => {
    const { registry, join } = await deployed();
    const transport = failingFirst(registry.transport, Array.from({ length: 9 }, proofDown));
    const delays: number[] = [];
    const bankA = await join(
      { memberSecret: BANK_A },
      { transport, retry: { sleep: (ms) => (delays.push(ms), Promise.resolve()) } },
    );
    const error = await rejection(register(bankA, registry.clock.seconds));
    expect(error).toBeInstanceOf(ProofServerUnavailable);
    expect(error.message).toBe("registerClaim: the proof server did not answer");
    expect(transport.attempts).toBe(5);
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect((await registry.source.snapshot(bankA.address))?.claim(KEY)).toBeNull();
  });
});

describe("retries_stale_membership_root_then_succeeds", () => {
  it("registers on the second attempt when the first was refused on chain", async () => {
    const { registry, admin, join } = await deployed();
    // Between the bank's local run and the block, the admin adds a member: the root moves, the
    // node refuses the transaction, and the next attempt runs against the new tree.
    const transport: RegistryTransport & { attempts: number } = {
      ...registry.transport,
      attempts: 0,
      async call(address, as, call) {
        transport.attempts += 1;
        if (transport.attempts === 1) {
          await admin.addMember(memberLeafOf(OUTSIDER));
          throw txFailed();
        }
        return registry.transport.call(address, as, call);
      },
    };
    const delays: number[] = [];
    const bankA = await join(
      { memberSecret: BANK_A },
      { transport, retry: { sleep: (ms) => (delays.push(ms), Promise.resolve()) } },
    );
    await register(bankA, registry.clock.seconds);
    expect(transport.attempts).toBe(2);
    expect(delays).toEqual([]);
    expect((await registry.source.snapshot(bankA.address))?.memberCount).toBe(3n);
    expect((await registry.source.snapshot(bankA.address))?.claim(KEY)).not.toBeNull();
  });

  it("fails with StaleMembershipRoot after three attempts", async () => {
    const { registry, join } = await deployed();
    const transport = failingFirst(registry.transport, [txFailed(), txFailed(), txFailed(), txFailed()]);
    const bankA = await join({ memberSecret: BANK_A }, { transport });
    const error = await rejection(register(bankA, registry.clock.seconds));
    expect(error).toBeInstanceOf(StaleMembershipRoot);
    expect(transport.attempts).toBe(3);
  });

  it("reports the real reason when the retry finds the key taken in the meantime", async () => {
    const { registry, bankB, join } = await deployed();
    const transport: RegistryTransport & { attempts: number } = {
      ...registry.transport,
      attempts: 0,
      async call(address, as, call) {
        transport.attempts += 1;
        if (transport.attempts === 1) {
          // Bank B's registration lands first; bank A's transaction is refused on chain.
          await register(bankB, registry.clock.seconds, CLAIM_SECRET_B);
          throw txFailed();
        }
        return registry.transport.call(address, as, call);
      },
    };
    const bankA = await join({ memberSecret: BANK_A }, { transport });
    const error = await rejection(register(bankA, registry.clock.seconds));
    expect(error).toBeInstanceOf(ClaimExists);
    expect(error).toMatchObject({ ownedByCaller: false });
    expect(transport.attempts).toBe(2);
  });
});

describe("an outcome that is not known", () => {
  it("is not retried: the caller reads the ledger and recognises its own claim", async () => {
    const { registry, join } = await deployed();
    // The transaction lands, and then the connection is lost before the result is seen.
    const transport: RegistryTransport & { attempts: number } = {
      ...registry.transport,
      attempts: 0,
      async call(address, as, call) {
        transport.attempts += 1;
        await registry.transport.call(address, as, call);
        throw new MidnightNetworkError("lost the connection while waiting", true);
      },
    };
    const bankA = await join({ memberSecret: BANK_A }, { transport });
    const error = await rejection(register(bankA, registry.clock.seconds));
    expect(error).toMatchObject({ code: "outcome_unknown", submitted: true });
    expect(transport.attempts).toBe(1);

    const claim = await createClaimsReader(registry.source, bankA.address).readClaim(KEY);
    expect(claim).not.toBeNull();
    expect(claimOwnedBy(claim!, CLAIM_SECRET_A)).toBe(true);
    expect(claimOwnedBy(claim!, CLAIM_SECRET_B)).toBe(false);
  });
});

describe("renewClaim", () => {
  const read = (registry: Awaited<ReturnType<typeof deployed>>["registry"], address: string) =>
    createClaimsReader(registry.source, address).readClaim(KEY);

  it("moves the expiry the reader shows, and nothing else of the claim", async () => {
    const { registry, bankA, bankB } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);
    const before = await read(registry, bankA.address);

    const tx = await bankA.renewClaim({
      key: KEY,
      newExpiresAt: now + 5n * WEEK,
      claimSecret: CLAIM_SECRET_A,
    });
    expect(tx).toMatchObject({ txId: "sim-tx-0005", blockHeight: 105n, explorerUrl: "" });
    expect(await read(registry, bankA.address)).toEqual({ ...before, expiresAt: now + 5n * WEEK });
    // The key stays taken for the other bank until the new expiry.
    registry.clock.seconds = now + 5n * WEEK - 60n;
    expect(await rejection(register(bankB, registry.clock.seconds, CLAIM_SECRET_B))).toBeInstanceOf(
      ClaimExists,
    );
  });

  it("needs the claim secret only: a client with no member secret can renew, and so can a removed bank", async () => {
    const { registry, admin, bankA, join } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);
    const holder = await join({});
    await holder.renewClaim({ key: KEY, newExpiresAt: now + 2n * WEEK, claimSecret: CLAIM_SECRET_A });

    await admin.removeMember({ index: 0n, leaf: memberLeafOf(BANK_A) });
    await bankA.renewClaim({ key: KEY, newExpiresAt: now + 3n * WEEK, claimSecret: CLAIM_SECRET_A });
    expect((await read(registry, bankA.address))?.expiresAt).toBe(now + 3n * WEEK);
  });

  it("raises the error of each refusal, and none of them moves the claim", async () => {
    const { registry, bankA, bankB } = await deployed();
    const now = registry.clock.seconds;
    const renew = (newExpiresAt: bigint, client = bankA, claimSecret = CLAIM_SECRET_A) =>
      rejection(client.renewClaim({ key: KEY, newExpiresAt, claimSecret }));

    expect(await renew(now + WEEK)).toBeInstanceOf(ClaimNotFound);
    await register(bankA, now);
    const before = await read(registry, bankA.address);

    expect(await renew(now + 2n * WEEK, bankB, CLAIM_SECRET_B)).toBeInstanceOf(NotClaimOwner);
    const notLater = await renew(now + WEEK);
    expect(notLater).toBeInstanceOf(RegistryRefusal);
    expect(notLater).toMatchObject({
      code: "expiry_not_later",
      message: "renewClaim: the new expiry is not later than the current one",
    });
    expect(await renew(now + MAX_CLAIM_LIFE + 1n)).toBeInstanceOf(ExpiryBeyondCap);
    expect(await read(registry, bankA.address)).toEqual(before);

    // To the cap exactly is accepted.
    await bankA.renewClaim({ key: KEY, newExpiresAt: now + MAX_CLAIM_LIFE, claimSecret: CLAIM_SECRET_A });
    expect((await read(registry, bankA.address))?.expiresAt).toBe(now + MAX_CLAIM_LIFE);
  });

  it("raises ClaimExpired once the expiry has passed, and reaches the contract once", async () => {
    const { registry, bankA } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);
    registry.clock.seconds = now + WEEK;
    const before = registry.calls.length;

    const error = await rejection(
      bankA.renewClaim({ key: KEY, newExpiresAt: now + 3n * WEEK, claimSecret: CLAIM_SECRET_A }),
    );
    expect(error).toBeInstanceOf(ClaimExpired);
    expect(error).toMatchObject({ code: "claim_expired" });
    // A refusal by the contract is never retried.
    expect(registry.calls).toHaveLength(before + 1);
    expect((await read(registry, bankA.address))?.expiresAt).toBe(now + WEEK);
  });

  it("gives the call the claim secret of its key and the caller's own secret, and nothing else", async () => {
    const { registry, bankA } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);
    await register(bankA, registry.clock.seconds, CLAIM_SECRET_B, OTHER_KEY);
    await bankA.renewClaim({ key: KEY, newExpiresAt: now + 2n * WEEK, claimSecret: CLAIM_SECRET_A });
    const last = registry.calls.at(-1);
    expect(last?.call).toEqual({ circuit: "renewClaim", key: KEY, newExpiresAt: now + 2n * WEEK });
    expect(last?.as).toEqual({ memberSecret: BANK_A, claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } });
  });

  it("is retried while the proof server is down, and not at all once its outcome is unknown", async () => {
    const { registry, bankA, join } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);

    const flaky = failingFirst(registry.transport, [proofDown(), proofDown()]);
    const patient = await join({ memberSecret: BANK_A }, { transport: flaky });
    await patient.renewClaim({ key: KEY, newExpiresAt: now + 2n * WEEK, claimSecret: CLAIM_SECRET_A });
    expect(flaky.attempts).toBe(3);

    // The node took the transaction and the connection dropped: it may have landed.
    const lost = failingFirst(registry.transport, [
      Object.assign(new Error("socket closed"), { code: "MIDNIGHT_JS_N_SUBMISSION", category: "UNCERTAIN" }),
    ]);
    const unlucky = await join({ memberSecret: BANK_A }, { transport: lost });
    const error = await rejection(
      unlucky.renewClaim({ key: KEY, newExpiresAt: now + 3n * WEEK, claimSecret: CLAIM_SECRET_A }),
    );
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error).toMatchObject({ submitted: true, code: "outcome_unknown" });
    expect(lost.attempts).toBe(1);
    // The caller reads the ledger to see where the expiry stands.
    expect((await read(registry, bankA.address))?.expiresAt).toBe(now + 2n * WEEK);
  });

  it("is tried again when the ledger changed between this machine and the chain", async () => {
    const { registry, bankA, join } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);
    const raced = failingFirst(registry.transport, [txFailed()]);
    const client = await join({ memberSecret: BANK_A }, { transport: raced });
    await client.renewClaim({ key: KEY, newExpiresAt: now + 2n * WEEK, claimSecret: CLAIM_SECRET_A });
    expect(raced.attempts).toBe(2);
  });
});

describe("removeMember", () => {
  it("removes the member at its index: the leaf is gone, its place stays used, and it can register no more", async () => {
    const { registry, admin, bankA, bankB } = await deployed();
    const now = registry.clock.seconds;
    await register(bankA, now);

    const tx = await admin.removeMember({ index: 0n, leaf: memberLeafOf(BANK_A) });
    expect(tx).toMatchObject({ txId: "sim-tx-0005", explorerUrl: "" });
    expect(registry.calls.at(-1)?.call).toEqual({ circuit: "removeMember", index: 0n });
    expect(registry.calls.at(-1)?.as).toEqual({ adminSecret: ADMIN_SECRET, claimSecrets: {} });

    const snapshot = await registry.source.snapshot(admin.address);
    expect(snapshot?.memberIndex(memberLeafOf(BANK_A))).toBeNull();
    expect(snapshot?.memberIndex(memberLeafOf(BANK_B))).toBe(1n);
    expect(snapshot?.memberCount).toBe(2n);
    // Its claim is still there.
    expect(snapshot?.claim(KEY)).not.toBeNull();

    expect(
      await rejection(register(bankA, registry.clock.seconds, CLAIM_SECRET_A, OTHER_KEY)),
    ).toBeInstanceOf(NotAMember);
    // The other member builds its proof on the new tree.
    await register(bankB, registry.clock.seconds, CLAIM_SECRET_B, OTHER_KEY);
    // The removed bank can still release what it registered.
    await bankA.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A });
  });

  it("refuses, before any transaction, an index that does not hold the leaf it was given", async () => {
    const { registry, admin } = await deployed();
    const before = registry.calls.length;
    const refuse = async (input: { index: bigint; leaf: Uint8Array }) => {
      const error = await rejection(admin.removeMember(input));
      expect(error).toBeInstanceOf(MidnightError);
      return error.message;
    };

    // Bank A's leaf is at 0, not 1: index 1 is bank B.
    expect(await refuse({ index: 1n, leaf: memberLeafOf(BANK_A) })).toBe(
      "this leaf is at index 0, not 1: nothing was removed",
    );
    // A leaf that was never added, at an index no member was added at.
    expect(await refuse({ index: 7n, leaf: memberLeafOf(OUTSIDER) })).toBe(
      "this leaf is not in the member tree: nothing to remove",
    );
    // The last place of the tree, which would use up every free place before it.
    expect(await refuse({ index: 1023n, leaf: memberLeafOf(OUTSIDER) })).toBe(
      "this leaf is not in the member tree: nothing to remove",
    );
    expect(await refuse({ index: 1024n, leaf: memberLeafOf(BANK_A) })).toBe(
      "a member index is from 0 to 1023",
    );
    expect(await refuse({ index: -1n, leaf: memberLeafOf(BANK_A) })).toBe("a member index is from 0 to 1023");
    expect(await refuse({ index: 0 as unknown as bigint, leaf: memberLeafOf(BANK_A) })).toBe(
      "a member index is from 0 to 1023",
    );
    expect(await refuse({ index: 0n, leaf: new Uint8Array(32) })).toBe(
      "the zero leaf is no member: it marks a removed one",
    );
    expect(await refuse({ index: 0n, leaf: new Uint8Array(31) })).toBe(
      "the member leaf must be exactly 32 bytes",
    );

    expect(registry.calls).toHaveLength(before);
    expect((await registry.source.snapshot(admin.address))?.memberCount).toBe(2n);
  });

  it("refuses a second removal of the same member before any transaction", async () => {
    const { registry, admin } = await deployed();
    await admin.removeMember({ index: 1n, leaf: memberLeafOf(BANK_B) });
    const before = registry.calls.length;
    const error = await rejection(admin.removeMember({ index: 1n, leaf: memberLeafOf(BANK_B) }));
    expect(error.message).toBe("this leaf is not in the member tree: nothing to remove");
    expect(registry.calls).toHaveLength(before);
  });

  it("is the admin's alone", async () => {
    const { registry, bankA, join } = await deployed();
    const input = { index: 1n, leaf: memberLeafOf(BANK_B) };
    expect(await rejection(bankA.removeMember(input))).toMatchObject({ code: "admin_secret_missing" });
    const impostor = await join({ adminSecret: filled(0xee) });
    const refused = await rejection(impostor.removeMember(input));
    expect(refused).toBeInstanceOf(RegistryRefusal);
    expect(refused).toMatchObject({ code: "not_admin" });
    expect((await registry.source.snapshot(bankA.address))?.memberIndex(input.leaf)).toBe(1n);
  });

  it("waits for the indexer to show the leaf gone, and says so when it never does", async () => {
    const { registry, join } = await deployed();
    const stale = await registry.source.snapshot("sim-contract-1");
    let reads = 0;
    const lagging = {
      ...registry.source,
      // The first two reads after the call still show the old tree.
      snapshot: (address: string) =>
        (reads += 1) <= 3 ? Promise.resolve(stale) : registry.source.snapshot(address),
    };
    const admin = await join(
      { adminSecret: ADMIN_SECRET },
      { source: lagging, indexerLag: { reads: 5, delayMs: 0 } },
    );
    await admin.removeMember({ index: 0n, leaf: memberLeafOf(BANK_A) });
    expect(reads).toBe(4);

    const never = await join(
      { adminSecret: ADMIN_SECRET },
      {
        source: { ...registry.source, snapshot: () => Promise.resolve(stale) },
        indexerLag: { reads: 2, delayMs: 0 },
      },
    );
    const error = await rejection(never.removeMember({ index: 1n, leaf: memberLeafOf(BANK_B) }));
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error).toMatchObject({ submitted: true });
    expect(error.message).toMatch(/the leaf was removed \(tx sim-tx-\d+\) but the indexer still shows it/);
  });

  it("says so when the address holds no registry", async () => {
    const { registry, join } = await deployed();
    const admin = await join(
      { adminSecret: ADMIN_SECRET },
      { source: { ...registry.source, snapshot: () => Promise.resolve(null) } },
    );
    const error = await rejection(admin.removeMember({ index: 0n, leaf: memberLeafOf(BANK_A) }));
    expect(error.message).toBe("there is no financing registry at sim-contract-1");
  });
});

describe("addMember", () => {
  it("refuses a leaf that is already in the tree, before any transaction", async () => {
    const { registry, admin } = await deployed();
    const before = registry.calls.length;
    const error = await rejection(admin.addMember(memberLeafOf(BANK_A)));
    expect(error).toBeInstanceOf(MidnightError);
    expect(error.message).toBe("this leaf is already a member, at index 0");
    expect(registry.calls).toHaveLength(before);
  });

  it("waits for the indexer to show the leaf, and says so when it never does", async () => {
    const { registry, join } = await deployed();
    const leaf = memberLeafOf(OUTSIDER);
    let reads = 0;
    const stale = await registry.source.snapshot("sim-contract-1");
    const lagging = {
      ...registry.source,
      // The first two reads after the call still show the old tree.
      snapshot: (address: string) =>
        (reads += 1) <= 3 ? Promise.resolve(stale) : registry.source.snapshot(address),
    };
    const admin = await join(
      { adminSecret: ADMIN_SECRET },
      { source: lagging, indexerLag: { reads: 5, delayMs: 0 } },
    );
    expect((await admin.addMember(leaf)).index).toBe(2n);
    expect(reads).toBe(4);

    const never = await join(
      { adminSecret: ADMIN_SECRET },
      {
        source: { ...registry.source, snapshot: () => Promise.resolve(stale) },
        indexerLag: { reads: 2, delayMs: 0 },
      },
    );
    const error = await rejection(never.addMember(memberLeafOf(filled(0x44))));
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error).toMatchObject({ submitted: true });
    expect(error.message).toMatch(
      /the leaf was added \(tx sim-tx-\d+\) but the indexer does not show it yet/,
    );
  });
});

describe("what a client is given", () => {
  it("refuses values of the wrong size before any call, without quoting them", async () => {
    const { registry, bankA, admin } = await deployed();
    const now = registry.clock.seconds;
    const short = new Uint8Array(31).fill(0xab);
    const calls = registry.calls.length;
    const attempts = [
      () =>
        bankA.registerClaim({
          key: short,
          registeredAt: now,
          expiresAt: now + 1n,
          claimSecret: CLAIM_SECRET_A,
        }),
      () => bankA.registerClaim({ key: KEY, registeredAt: now, expiresAt: now + 1n, claimSecret: short }),
      () =>
        bankA.registerClaim({
          key: KEY,
          registeredAt: -1n,
          expiresAt: now + 1n,
          claimSecret: CLAIM_SECRET_A,
        }),
      () =>
        bankA.registerClaim({
          key: KEY,
          registeredAt: now,
          expiresAt: 2n ** 64n,
          claimSecret: CLAIM_SECRET_A,
        }),
      () => bankA.releaseClaim({ key: short, claimSecret: CLAIM_SECRET_A }),
      () => bankA.releaseClaim({ key: KEY, claimSecret: short }),
      () => admin.addMember(short),
    ];
    for (const attempt of attempts) {
      let message = "";
      try {
        await attempt();
      } catch (error) {
        expect(error).toBeInstanceOf(MidnightError);
        message = (error as Error).message;
      }
      expect(message).toMatch(/must be (exactly 32 bytes|a block time in seconds)/);
      expect(message).not.toContain("abab");
    }
    expect(registry.calls).toHaveLength(calls);
  });

  it("refuses an identity or deploy input of the wrong size", async () => {
    const registry = simulatedRegistry();
    const short = new Uint8Array(16);
    await expect(deployRegistry(registry.deps, { maxClaimLife: 100n, adminSecret: short })).rejects.toThrow(
      /the admin secret must be exactly 32 bytes/,
    );
    await expect(
      deployRegistry(registry.deps, { maxClaimLife: 0n, adminSecret: ADMIN_SECRET }),
    ).rejects.toThrow(/maxClaimLife must be more than 0 seconds/);
    await expect(
      deployRegistry(registry.deps, { maxClaimLife: 2n ** 64n, adminSecret: ADMIN_SECRET }),
    ).rejects.toThrow(/maxClaimLife must be a block time/);
    expect(registry.transactions).toBe(0);
    const { address } = await deployed();
    await expect(joinRegistry(registry.deps, address, { memberSecret: short })).rejects.toThrow(
      /the member secret must be exactly 32 bytes/,
    );
    expect(() => memberLeafOf(short)).toThrow(/exactly 32 bytes/);
  });

  it("does not join an address that holds no registry", async () => {
    const registry = simulatedRegistry();
    const error = await rejection(joinRegistry(registry.deps, "sim-contract-7", { memberSecret: BANK_A }));
    expect(error).toBeInstanceOf(MidnightError);
  });

  it("computes the leaf a bank hands to the consortium", () => {
    expect(toHex(memberLeafOf(BANK_A))).toBe(toHex(pureCircuits.memberLeaf(pureCircuits.auditTag(BANK_A))));
  });
});

describe("no secret in a log line or an error", () => {
  const consoleCalls: string[] = [];
  beforeEach(() => {
    consoleCalls.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug", "trace"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args.map((arg) => inspect(arg, { depth: 10 })).join(" "));
      });
  });
  afterEach(() => vi.restoreAllMocks());

  it("logs nothing at all, and keeps every secret out of every error it throws", async () => {
    const { registry, admin, bankA, bankB, join } = await deployed();
    const now = registry.clock.seconds;
    const thrown: unknown[] = [];
    const attempt = (call: Promise<unknown>) => call.catch((error: unknown) => thrown.push(error));

    await register(bankA, now);
    await attempt(register(bankB, now, CLAIM_SECRET_B));
    await attempt(bankB.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_B }));
    await attempt(bankA.addMember(memberLeafOf(OUTSIDER)));
    await attempt(admin.addMember(memberLeafOf(BANK_A)));
    await attempt(bankB.renewClaim({ key: KEY, newExpiresAt: now + 2n * WEEK, claimSecret: CLAIM_SECRET_B }));
    await attempt(bankA.removeMember({ index: 1n, leaf: memberLeafOf(BANK_B) }));
    // A transport whose failure quotes the private state it was given, as a careless library could.
    const leaky: RegistryTransport = {
      ...registry.transport,
      call: (_address, as) =>
        Promise.reject(
          Object.assign(
            new Error(
              `witness failed for ${toHex(as.memberSecret ?? filled(0))} / ${Object.values(as.claimSecrets).map(toHex).join()}`,
            ),
            { privateState: as },
          ),
        ),
    };
    const leakyBank = await join({ memberSecret: BANK_A }, { transport: leaky });
    await attempt(register(leakyBank, now, CLAIM_SECRET_A, OTHER_KEY));
    await bankA.releaseClaim({ key: KEY, claimSecret: CLAIM_SECRET_A });

    expect(thrown).toHaveLength(7);
    expect(consoleCalls).toEqual([]);
    const text = thrown
      .map(
        (error) =>
          `${inspect(error, { depth: 10, showHidden: true })}\n${JSON.stringify(error)}\n${String((error as Error).stack)}`,
      )
      .join("\n")
      .toLowerCase();
    for (const secret of SECRETS_HEX) expect(text).not.toContain(secret);
    expect(text).toContain("[secret]");
    // Audit tags are not secrets of the caller alone, but the wrapper has no reason to show one.
    expect(text).not.toContain(toHex(pureCircuits.auditTag(BANK_A)));
  });
});
