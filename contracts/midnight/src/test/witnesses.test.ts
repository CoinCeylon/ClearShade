import { describe, expect, it } from "vitest";

import { MAX_CLAIM_LIFE, MAX_MEMBERS, ONE_HOUR, toBlockTime } from "../constants.js";
import * as api from "../index.js";
import {
  createRegistryPrivateState,
  toHex,
  withClaimSecret,
  withoutClaimSecret,
  witnesses,
} from "../witnesses.js";

const filled = (byte: number) => new Uint8Array(32).fill(byte);
const KEY = filled(0x77);

describe("registry private state", () => {
  it("keeps only the secrets it was given", () => {
    expect(createRegistryPrivateState()).toEqual({ claimSecrets: {} });
    const bank = createRegistryPrivateState({ memberSecret: filled(1) });
    expect(bank.memberSecret).toEqual(filled(1));
    expect("adminSecret" in bank).toBe(false);
  });

  it("refuses a secret that is not 32 bytes, without quoting it", () => {
    const short = new Uint8Array(31).fill(0xab);
    for (const attempt of [
      () => createRegistryPrivateState({ memberSecret: short }),
      () => createRegistryPrivateState({ adminSecret: short }),
      () => createRegistryPrivateState({ claimSecrets: { [toHex(KEY)]: short } }),
      () => withClaimSecret(createRegistryPrivateState(), KEY, short),
      () => withClaimSecret(createRegistryPrivateState(), short, filled(2)),
    ]) {
      let message = "";
      try {
        attempt();
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/must be exactly 32 bytes/);
      expect(message).not.toContain("abab");
    }
  });

  it("refuses a claim secret filed under anything but hex(key)", () => {
    expect(() => createRegistryPrivateState({ claimSecrets: { "not-a-key": filled(2) } })).toThrow(
      /hex\(key\)/,
    );
    expect(() =>
      createRegistryPrivateState({ claimSecrets: { [toHex(filled(0xab)).toUpperCase()]: filled(2) } }),
    ).toThrow(/hex\(key\)/);
  });

  it("files and removes a claim secret without touching the state it was given", () => {
    const empty = createRegistryPrivateState({ memberSecret: filled(1) });
    const withOne = withClaimSecret(empty, KEY, filled(2));
    expect(empty.claimSecrets).toEqual({});
    expect(withOne.claimSecrets[toHex(KEY)]).toEqual(filled(2));
    expect(withOne.memberSecret).toEqual(filled(1));

    const removed = withoutClaimSecret(withOne, KEY);
    expect(removed.claimSecrets).toEqual({});
    expect(withOne.claimSecrets[toHex(KEY)]).toEqual(filled(2));
  });

  it("writes hex in lower case, two characters a byte", () => {
    expect(toHex(new Uint8Array([0, 1, 0x0f, 0x10, 0xab, 0xff]))).toBe("00010f10abff");
    expect(toHex(new Uint8Array())).toBe("");
  });
});

describe("witnesses", () => {
  // A witness reads the private state and, for the path, the ledger. Only those are faked here;
  // the simulator tests run the same witnesses against the real ledger.
  const context = (privateState: api.RegistryPrivateState) =>
    ({ privateState, ledger: undefined, contractAddress: "" }) as unknown as Parameters<
      typeof witnesses.memberSecret
    >[0];

  it("hand out the secret asked for and leave the private state as it is", () => {
    const state = withClaimSecret(
      createRegistryPrivateState({ memberSecret: filled(1), adminSecret: filled(3) }),
      KEY,
      filled(2),
    );
    expect(witnesses.memberSecret(context(state))).toEqual([state, filled(1)]);
    expect(witnesses.adminSecret(context(state))).toEqual([state, filled(3)]);
    expect(witnesses.claimSecret(context(state), KEY)).toEqual([state, filled(2)]);
  });

  it("give the claim secret of the key asked for, and no other", () => {
    const state = withClaimSecret(createRegistryPrivateState(), KEY, filled(2));
    expect(() => witnesses.claimSecret(context(state), filled(0x78))).toThrow(
      api.WITNESS_ERRORS.noClaimSecret,
    );
  });

  it("fail with a fixed message when the secret is missing", () => {
    const empty = createRegistryPrivateState();
    expect(() => witnesses.memberSecret(context(empty))).toThrow(api.WITNESS_ERRORS.noMemberSecret);
    expect(() => witnesses.adminSecret(context(empty))).toThrow(api.WITNESS_ERRORS.noAdminSecret);
    expect(() => witnesses.claimSecret(context(empty), KEY)).toThrow(api.WITNESS_ERRORS.noClaimSecret);
  });
});

describe("constants", () => {
  it("are in seconds", () => {
    expect(ONE_HOUR).toBe(3_600n);
    expect(MAX_CLAIM_LIFE).toBe(365n * 24n * 3_600n);
    expect(MAX_MEMBERS).toBe(1_024);
  });

  it("toBlockTime drops the milliseconds and refuses what is not a time", () => {
    expect(toBlockTime(0)).toBe(0n);
    expect(toBlockTime(999)).toBe(0n);
    expect(toBlockTime(1_000)).toBe(1n);
    expect(toBlockTime(1_796_903_942_587)).toBe(1_796_903_942n);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => toBlockTime(bad)).toThrow();
  });
});

describe("package exports", () => {
  it("offers the contract, its hashes, the witnesses, the constants and the error codes", () => {
    expect(typeof api.Contract).toBe("function");
    expect(typeof api.ledger).toBe("function");
    expect(Object.keys(api.pureCircuits).sort()).toEqual(
      ["adminKey", "auditCommitment", "auditTag", "memberLeaf", "ownerCommitment"].sort(),
    );
    expect(api.witnesses).toBe(witnesses);
    expect(api.MAX_CLAIM_LIFE).toBe(MAX_CLAIM_LIFE);
    expect(api.registryErrorCode(new Error("failed assert: No claim for this key"))).toBe("no_claim");
  });
});
