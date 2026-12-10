/*
 * The private state of one participant and the witnesses the circuits call (DESIGN §6.3).
 * Modelled on the witnesses of the official `voting` example (midnightntwrk/midnight-examples,
 * commit e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc).
 *
 * Nothing a witness returns is published: it goes to the local proof server only. The values
 * here are the secrets of DESIGN §12.2, so no error message below ever quotes one.
 */
import type { WitnessContext } from "@midnightntwrk/midnight-js-protocol/v9/compact-runtime";

import type { Ledger, Witnesses } from "../managed/financing_registry/contract/index.js";

export type RegistryPrivateState = {
  /** A bank's 32-byte member secret. Banks only. */
  readonly memberSecret?: Uint8Array;
  /** The secret behind `admin_commitment`. The consortium's admin tooling only. */
  readonly adminSecret?: Uint8Array;
  /** hex(shipment key) -> the claim secret generated for that claim. */
  readonly claimSecrets: Readonly<Record<string, Uint8Array>>;
};

/** What the witnesses throw. Kept as constants so `errors.ts` can map them to codes. */
export const WITNESS_ERRORS = {
  notAMember: "This bank is not a member",
  noMemberSecret: "No member secret in private state",
  noAdminSecret: "No admin secret in private state",
  noClaimSecret: "No claim secret in private state for this key",
} as const;

const HEX = "0123456789abcdef";

/** Lower-case hex. Written out here so the package needs no Node API. */
export function toHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += `${HEX[byte >> 4]}${HEX[byte & 15]}`;
  return out;
}

function assert32(value: Uint8Array | undefined, what: string): void {
  // The length is named, the value is not.
  if (value !== undefined && value.length !== 32) throw new Error(`${what} must be exactly 32 bytes`);
}

/** A private state with every secret checked to be 32 bytes. */
export function createRegistryPrivateState(
  secrets: {
    memberSecret?: Uint8Array;
    adminSecret?: Uint8Array;
    claimSecrets?: Readonly<Record<string, Uint8Array>>;
  } = {},
): RegistryPrivateState {
  assert32(secrets.memberSecret, "the member secret");
  assert32(secrets.adminSecret, "the admin secret");
  const claimSecrets = { ...secrets.claimSecrets };
  for (const [key, secret] of Object.entries(claimSecrets)) {
    if (!/^[0-9a-f]{64}$/.test(key))
      throw new Error("a claim secret must be filed under hex(key), 64 characters");
    assert32(secret, "a claim secret");
  }
  return {
    ...(secrets.memberSecret ? { memberSecret: secrets.memberSecret } : {}),
    ...(secrets.adminSecret ? { adminSecret: secrets.adminSecret } : {}),
    claimSecrets,
  };
}

/**
 * The same private state with the claim secret for `key` set. The bank node persists the
 * secret before it submits `registerClaim` (DESIGN §7.1, step 5).
 */
export function withClaimSecret(
  state: RegistryPrivateState,
  key: Uint8Array,
  claimSecret: Uint8Array,
): RegistryPrivateState {
  assert32(key, "the shipment key");
  assert32(claimSecret, "a claim secret");
  return { ...state, claimSecrets: { ...state.claimSecrets, [toHex(key)]: claimSecret } };
}

/** The same private state without the claim secret for `key` (after a release). */
export function withoutClaimSecret(state: RegistryPrivateState, key: Uint8Array): RegistryPrivateState {
  const claimSecrets = { ...state.claimSecrets };
  delete claimSecrets[toHex(key)];
  return { ...state, claimSecrets };
}

function need(value: Uint8Array | undefined, message: string): Uint8Array {
  if (value === undefined) throw new Error(message);
  return value;
}

export const witnesses: Witnesses<RegistryPrivateState> = {
  memberSecret: ({ privateState }) => [
    privateState,
    need(privateState.memberSecret, WITNESS_ERRORS.noMemberSecret),
  ],
  adminSecret: ({ privateState }) => [
    privateState,
    need(privateState.adminSecret, WITNESS_ERRORS.noAdminSecret),
  ],
  // The path is looked up in the member tree of the ledger state the circuit runs against, so
  // it matches the root `registerClaim` checks. A membership change between building the proof
  // and its inclusion makes the proof fail; the caller fetches a fresh path and retries.
  memberPath: ({ privateState, ledger }, leaf) => {
    const path = ledger.members.findPathForLeaf(leaf);
    if (path === undefined) throw new Error(WITNESS_ERRORS.notAMember);
    return [privateState, path];
  },
  claimSecret: ({ privateState }, key) => [
    privateState,
    need(privateState.claimSecrets[toHex(key)], WITNESS_ERRORS.noClaimSecret),
  ],
};

export type { Ledger, Witnesses, WitnessContext };
