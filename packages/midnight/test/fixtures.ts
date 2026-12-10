import { MAX_CLAIM_LIFE, toHex } from "@clearshade/financing-registry";

import {
  deployRegistry,
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
  type RegistryDeps,
} from "../src/registry-entry.js";
import { simulatedRegistry, type SimulatedRegistry } from "../src/testing.js";

/* Fixed, obviously fake test vectors: 32 copies of one byte. */
export const filled = (byte: number) => new Uint8Array(32).fill(byte);

export const ADMIN_SECRET = filled(0xad);
export const BANK_A = filled(0xa1);
export const BANK_B = filled(0xb2);
export const OUTSIDER = filled(0x0e);
export const KEY = filled(0x77);
export const OTHER_KEY = filled(0x78);
export const CLAIM_SECRET_A = filled(0xc1);
export const CLAIM_SECRET_B = filled(0xc2);
export const WEEK = 7n * 24n * 3_600n;

/** Every secret above, as hex: what must never show in a log line or an error. */
export const SECRETS_HEX = [ADMIN_SECRET, BANK_A, BANK_B, OUTSIDER, CLAIM_SECRET_A, CLAIM_SECRET_B].map(
  toHex,
);

export type Deployed = {
  registry: SimulatedRegistry;
  address: string;
  admin: FinancingRegistryClient;
  bankA: FinancingRegistryClient;
  bankB: FinancingRegistryClient;
  /** A client for another identity, or through other dependencies (a failing transport, say). */
  join: (
    identity: { memberSecret?: Uint8Array; adminSecret?: Uint8Array },
    deps?: Partial<RegistryDeps>,
  ) => Promise<FinancingRegistryClient>;
};

/** A simulated registry with bank A and bank B as members. */
export async function deployed(): Promise<Deployed> {
  const registry = simulatedRegistry();
  const { client: admin } = await deployRegistry(registry.deps, {
    maxClaimLife: MAX_CLAIM_LIFE,
    adminSecret: ADMIN_SECRET,
  });
  await admin.addMember(memberLeafOf(BANK_A));
  await admin.addMember(memberLeafOf(BANK_B));
  const join: Deployed["join"] = (identity, deps = {}) =>
    joinRegistry({ ...registry.deps, ...deps }, admin.address, identity);
  return {
    registry,
    address: admin.address,
    admin,
    bankA: await join({ memberSecret: BANK_A }),
    bankB: await join({ memberSecret: BANK_B }),
    join,
  };
}

/** The message of the error `attempt` rejects with; fails if it does not reject. */
export async function rejection(attempt: Promise<unknown>): Promise<Error> {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`rejected with something that is not an Error: ${String(error)}`, { cause: error });
  }
  throw new Error("expected a rejection, and the call went through");
}
