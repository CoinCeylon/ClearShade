import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

import { toHex, type RegistryPrivateState } from "@clearshade/financing-registry";
import { validatePassword } from "@midnightntwrk/midnight-js-utils";
import { describe, expect, it } from "vitest";

import { midnightConfig, MidnightError, MidnightNetworkError, ProofServerUnavailable } from "../src/index.js";
import {
  createMidnightTransport,
  temporaryPrivateStateStore,
  type MidnightSdk,
  type RegistryProviders,
} from "../src/midnight.js";
import { BANK_A, CLAIM_SECRET_A, filled, KEY, rejection } from "./fixtures.js";

/*
 * The Midnight.js transport with Midnight.js's three helpers replaced: what it hands them, in
 * which order, and what it makes of their failures. The helpers themselves, the providers and
 * the wallet are not run here; they need a node, an indexer and a proof server.
 */

const ADDRESS = "02".repeat(34);
const BANK: RegistryPrivateState = { memberSecret: BANK_A, claimSecrets: { [toHex(KEY)]: CLAIM_SECRET_A } };

type Options = Record<string, unknown>;

function harness(
  behaviour: {
    fail?: (event: string) => (Error & { afterSubmit?: boolean }) | undefined;
    delayMs?: number;
  } = {},
) {
  const events: string[] = [];
  const handed: Options[] = [];
  let submitted = false;
  let height = 10;

  const step = async (event: string, options: Options) => {
    events.push(`${event} start`);
    handed.push(options);
    if (behaviour.delayMs) await new Promise((resolve) => setTimeout(resolve, behaviour.delayMs));
    const failure = behaviour.fail?.(event);
    if (failure !== undefined) {
      // A failure after the transaction was sent, when the test says so.
      if (failure.afterSubmit) submitted = true;
      events.push(`${event} failed`);
      throw failure;
    }
    submitted = true;
    events.push(`${event} done`);
    height += 1;
    return { txId: `id-${height}`, txHash: `hash-${height}`, blockHeight: height, contractAddress: ADDRESS };
  };

  const sdk = {
    deployContract: async (_providers: unknown, options: Options) => ({
      deployTxData: { public: await step("deploy", options) },
    }),
    findDeployedContract: async (_providers: unknown, options: Options) => {
      await step("find", options);
      return {};
    },
    submitCallTx: async (_providers: unknown, options: Options) => ({
      public: await step(`call ${String(options.circuitId)}`, options),
    }),
  } as unknown as MidnightSdk;

  const stored: { address: string; id: string; state: RegistryPrivateState }[] = [];
  const providers = {
    privateStateProvider: {
      forContract: (address: string) => ({
        set: (id: string, state: RegistryPrivateState) => {
          events.push("private state set");
          stored.push({ address, id, state });
          return Promise.resolve();
        },
      }),
    },
  } as unknown as RegistryProviders;

  const transport = createMidnightTransport({
    providers,
    zkConfigPath: midnightConfig("undeployed").zkConfigPath,
    submission: {
      reset: () => {
        submitted = false;
      },
      happened: () => submitted,
    },
    sdk,
  });
  return { transport, events, handed, stored };
}

describe("the Midnight.js transport", () => {
  it("writes the private state before it submits a call, and passes each circuit its arguments", async () => {
    const { transport, events, handed, stored } = harness();
    const tx = await transport.call(ADDRESS, BANK, {
      circuit: "registerClaim",
      key: KEY,
      registeredAt: 100n,
      expiresAt: 200n,
    });
    expect(tx).toEqual({ txId: "id-11", txHash: "hash-11", blockHeight: 11 });
    expect(events).toEqual(["private state set", "call registerClaim start", "call registerClaim done"]);
    expect(stored).toEqual([{ address: ADDRESS, id: "clearshade-financing-registry", state: BANK }]);
    expect(handed[0]).toMatchObject({
      contractAddress: ADDRESS,
      privateStateId: "clearshade-financing-registry",
      circuitId: "registerClaim",
      args: [KEY, 100n, 200n],
    });
    expect(handed[0]?.compiledContract).toBeDefined();

    await transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY });
    await transport.call(
      ADDRESS,
      { adminSecret: filled(0xad), claimSecrets: {} },
      { circuit: "addMember", leaf: filled(5) },
    );
    expect(handed[1]).toMatchObject({ circuitId: "releaseClaim", args: [KEY] });
    expect(handed[2]).toMatchObject({ circuitId: "addMember", args: [filled(5)] });
    expect(stored).toHaveLength(3);

    await transport.call(ADDRESS, BANK, { circuit: "renewClaim", key: KEY, newExpiresAt: 300n });
    await transport.call(
      ADDRESS,
      { adminSecret: filled(0xad), claimSecrets: {} },
      { circuit: "removeMember", index: 3n },
    );
    expect(handed[3]).toMatchObject({ circuitId: "renewClaim", args: [KEY, 300n] });
    expect(handed[4]).toMatchObject({ circuitId: "removeMember", args: [3n] });
    expect(stored).toHaveLength(5);
  });

  it("deploys with the lifetime cap as the constructor's argument and the admin's private state", async () => {
    const { transport, handed, stored } = harness();
    const admin: RegistryPrivateState = { adminSecret: filled(0xad), claimSecrets: {} };
    const deployed = await transport.deploy(admin, 31_536_000n);
    expect(deployed).toEqual({ txId: "id-11", txHash: "hash-11", blockHeight: 11, contractAddress: ADDRESS });
    expect(handed[0]).toMatchObject({
      privateStateId: "clearshade-financing-registry",
      initialPrivateState: admin,
      args: [31_536_000n],
    });
    // The deploy helper stores the private state itself; the transport writes nothing before it.
    expect(stored).toEqual([]);
  });

  it("checks an address with the find helper, storing only an empty private state", async () => {
    const { transport, handed } = harness();
    await transport.verify(ADDRESS);
    expect(handed[0]).toMatchObject({
      contractAddress: ADDRESS,
      privateStateId: "clearshade-financing-registry",
      initialPrivateState: { claimSecrets: {} },
    });
    expect(Object.keys(handed[0]?.initialPrivateState as object)).toEqual(["claimSecrets"]);
  });

  it("runs one call at a time, in the order they were made", async () => {
    const { transport, events } = harness({ delayMs: 5 });
    await Promise.all([
      transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY }),
      transport.call(ADDRESS, BANK, { circuit: "registerClaim", key: KEY, registeredAt: 1n, expiresAt: 2n }),
      transport.verify(ADDRESS),
    ]);
    expect(events).toEqual([
      "private state set",
      "call releaseClaim start",
      "call releaseClaim done",
      "private state set",
      "call registerClaim start",
      "call registerClaim done",
      "find start",
      "find done",
    ]);
  });

  it("keeps working after a call that failed", async () => {
    let first = true;
    const { transport } = harness({ fail: () => (first ? ((first = false), new Error("boom")) : undefined) });
    await expect(transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY })).rejects.toBeInstanceOf(
      MidnightError,
    );
    await expect(transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY })).resolves.toMatchObject(
      {
        txId: "id-11",
      },
    );
  });

  describe("failures", () => {
    const transient = (afterSubmit: boolean) =>
      Object.assign(new Error("indexer query failed"), {
        code: "MIDNIGHT_JS_PR_INDEXER_QUERY_FAILED",
        category: "TRANSIENT",
        afterSubmit,
      });

    it("before the transaction was sent are retryable network errors", async () => {
      const { transport } = harness({ fail: () => transient(false) });
      const error = await rejection(transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY }));
      expect(error).toBeInstanceOf(MidnightNetworkError);
      expect(error).toMatchObject({ submitted: false, code: "network_error" });
    });

    it("after the transaction was sent have an unknown outcome", async () => {
      const { transport } = harness({ fail: () => transient(true) });
      const error = await rejection(transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY }));
      expect(error).toMatchObject({ submitted: true, code: "outcome_unknown" });
    });

    it("do not carry 'sent' over from the call before", async () => {
      let calls = 0;
      const { transport } = harness({ fail: () => ((calls += 1) === 2 ? transient(false) : undefined) });
      await transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY });
      const error = await rejection(transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY }));
      expect(error).toMatchObject({ submitted: false });
    });

    it("of the proof server and of the contract are typed, with the circuit named", async () => {
      const down = harness({
        fail: () =>
          Object.assign(new Error("unreachable"), { code: "MIDNIGHT_JS_PR_PROOF_SERVER_UNAVAILABLE" }),
      });
      const proof = await rejection(
        down.transport.call(ADDRESS, BANK, {
          circuit: "registerClaim",
          key: KEY,
          registeredAt: 1n,
          expiresAt: 2n,
        }),
      );
      expect(proof).toBeInstanceOf(ProofServerUnavailable);
      expect(proof.message).toBe("registerClaim: the proof server did not answer");

      const refused = harness({ fail: () => new Error("failed assert: Not the claim owner") });
      expect(
        await rejection(refused.transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY })),
      ).toMatchObject({
        code: "not_claim_owner",
        message: "releaseClaim: the caller does not hold the claim secret of this claim",
      });
    });

    it("never quote the secrets of the call", async () => {
      const { transport } = harness({
        fail: () => new Error(`state was ${toHex(BANK_A)} and ${toHex(CLAIM_SECRET_A).toUpperCase()}`),
      });
      const error = (await rejection(
        transport.call(ADDRESS, BANK, { circuit: "releaseClaim", key: KEY }),
      )) as MidnightError;
      expect(JSON.stringify(error.causes)).toBe(
        JSON.stringify([{ name: "Error", message: "state was [secret] and [secret]" }]),
      );
    });

    it("of deploy and of the address check are MidnightErrors too", async () => {
      const { transport } = harness({ fail: () => new Error("boom") });
      expect(
        await rejection(transport.deploy({ adminSecret: filled(0xad), claimSecrets: {} }, 1n)),
      ).toMatchObject({
        code: "midnight_failure",
        message: "deploy: the call failed",
      });
      expect(await rejection(transport.verify(ADDRESS))).toBeInstanceOf(MidnightError);
    });
  });
});

describe("a temporary private-state store", () => {
  it("is a new directory under the system's temporary folder with a password the store accepts", async () => {
    const first = temporaryPrivateStateStore();
    const second = temporaryPrivateStateStore();
    try {
      expect(first.store.directory.startsWith(tmpdir())).toBe(true);
      expect(statSync(first.store.directory).isDirectory()).toBe(true);
      expect(first.store.directory).not.toBe(second.store.directory);
      const password = await first.store.password();
      expect(() => validatePassword(password)).not.toThrow();
      expect(password).not.toBe(await second.store.password());
      // The same password every time it is asked for: the store is opened more than once.
      expect(await first.store.password()).toBe(password);
    } finally {
      first.remove();
      second.remove();
    }
    expect(existsSync(first.store.directory)).toBe(false);
    expect(existsSync(second.store.directory)).toBe(false);
  });

  it("draws again when a password would not pass the store's policy", async () => {
    // The first draw is all zero bytes: "AAAA..." in base64, which the policy refuses.
    const draws = [Buffer.alloc(24), Buffer.from("a fair draw of 24 bytes.")];
    let drawn = 0;
    const { store, remove } = temporaryPrivateStateStore(() => draws[drawn++] ?? Buffer.alloc(24, 7));
    try {
      const password = await store.password();
      expect(drawn).toBe(2);
      expect(password.startsWith("AAAA")).toBe(false);
      expect(() => validatePassword(password)).not.toThrow();
    } finally {
      remove();
    }
  });
});
