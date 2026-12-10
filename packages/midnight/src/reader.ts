import { toBlockTime, type Ledger } from "@clearshade/financing-registry/public";

import { MidnightError } from "./errors.js";

/*
 * Reading the registry (#29, steps 6 and 7; DESIGN §6.4). "Is this shipment already financed?"
 * needs no wallet, no proof and no secret: a bank computes the key and reads `claims` from the
 * indexer. Everything here is public ledger data, and nothing here returns a Merkle path.
 */

/** A claim as the ledger shows it. Nothing in it names the bank that registered it. */
export type ClaimView = {
  ownerCommitment: Uint8Array;
  auditCommitment: Uint8Array;
  /** Block time (seconds) at registration. */
  registeredAt: bigint;
  /** Block time (seconds) from which the claim no longer counts. */
  expiresAt: bigint;
};

/**
 * Whether a claim still counts at block time `now`. The circuit treats a claim as expired when
 * `blockTimeGte(expires_at)`, so the second `expiresAt` itself is already free.
 */
export const isActive = (claim: ClaimView, now: bigint): boolean => now < claim.expiresAt;

/**
 * The indexer's block `timestamp` as block time (whole seconds).
 *
 * The v4 schema calls the field "the UNIX timestamp" and does not name its unit; the official
 * examples treat it as milliseconds. Rather than rest on that, the value itself decides: from
 * 10^11 up it can only be milliseconds (10^11 seconds is the year 5138, 10^11 milliseconds is
 * March 1973), below it only seconds.
 */
export function blockTimeFromIndexer(timestamp: number): bigint {
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0)
    throw new MidnightError("midnight_failure", "the indexer gave no usable block time");
  return timestamp >= 100_000_000_000 ? toBlockTime(timestamp) : BigInt(timestamp);
}

/** The public state of one registry at one moment, without the member tree's paths. */
export type RegistrySnapshot = {
  readonly adminCommitment: Uint8Array;
  /** The lifetime cap, in seconds. */
  readonly maxClaimLife: bigint;
  /** Leaves added so far (a removed member's place still counts). */
  readonly memberCount: bigint;
  readonly claimCount: bigint;
  /** The claim under `key`, or null. */
  claim: (key: Uint8Array) => ClaimView | null;
  /** Where `leaf` sits in the member tree, or null when it is not there. */
  memberIndex: (leaf: Uint8Array) => bigint | null;
};

function assertKey(value: Uint8Array, what: string): void {
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new MidnightError("midnight_failure", `${what} must be exactly 32 bytes`);
}

/** The decoded ledger as a snapshot. The ledger object itself, which can compute paths, stays inside. */
export function snapshotOf(ledger: Ledger): RegistrySnapshot {
  return {
    adminCommitment: Uint8Array.from(ledger.admin_commitment),
    maxClaimLife: ledger.max_claim_life,
    memberCount: ledger.members.firstFree(),
    claimCount: ledger.claims.size(),
    claim(key) {
      assertKey(key, "a shipment key");
      if (!ledger.claims.member(key)) return null;
      const claim = ledger.claims.lookup(key);
      return {
        ownerCommitment: Uint8Array.from(claim.owner_commitment),
        auditCommitment: Uint8Array.from(claim.audit_commitment),
        registeredAt: claim.registered_at,
        expiresAt: claim.expires_at,
      };
    },
    memberIndex(leaf) {
      assertKey(leaf, "a member leaf");
      const path = ledger.members.findPathForLeaf(leaf);
      if (path === undefined) return null;
      // Each step says whether the node is a left child; read from the leaf up, that is the
      // index in binary. Only the index leaves this function.
      return path.path.reduce(
        (index, step, level) => (step.goes_left ? index : index | (1n << BigInt(level))),
        0n,
      );
    },
  };
}

/** Where snapshots and block times come from: the indexer, or a simulator in tests. */
export interface LedgerSource {
  /** The registry at `contractAddress`, or null when there is no contract there. */
  snapshot: (contractAddress: string) => Promise<RegistrySnapshot | null>;
  /** The latest block's time, in seconds. */
  latestBlockTime: () => Promise<bigint>;
}

export type RegistryInfo = Pick<
  RegistrySnapshot,
  "adminCommitment" | "maxClaimLife" | "memberCount" | "claimCount"
>;

export type ShipmentCheck = {
  /** True when a claim exists and has not expired at `blockTime`: the shipment is already financed. */
  financed: boolean;
  claim: ClaimView | null;
  blockTime: bigint;
};

export interface ClaimsReader {
  readonly address: string;
  /** The claim under `key`, expired or not, or null. */
  readClaim: (key: Uint8Array) => Promise<ClaimView | null>;
  /** The latest block's time in seconds: what `registered_at` and `isActive` are measured against. */
  latestBlockTime: () => Promise<bigint>;
  /** `readClaim`, `latestBlockTime` and `isActive` in one answer. */
  checkShipment: (key: Uint8Array) => Promise<ShipmentCheck>;
  readRegistry: () => Promise<RegistryInfo>;
  /** Where `leaf` sits in the member tree, or null. */
  memberIndex: (leaf: Uint8Array) => Promise<bigint | null>;
}

/** A reader of the registry at `contractAddress`. */
export function createClaimsReader(source: LedgerSource, contractAddress: string): ClaimsReader {
  // "No contract here" must never read as "no claim": a wrong address would make every
  // shipment look free.
  const snapshot = async (): Promise<RegistrySnapshot> => {
    const found = await source.snapshot(contractAddress);
    if (found === null)
      throw new MidnightError("midnight_failure", `there is no financing registry at ${contractAddress}`);
    return found;
  };
  return {
    address: contractAddress,
    readClaim: async (key) => (await snapshot()).claim(key),
    latestBlockTime: () => source.latestBlockTime(),
    async checkShipment(key) {
      // The state first, the time second: a claim that expires between the two reads is then
      // reported as free only if the later block time says so.
      const claim = (await snapshot()).claim(key);
      const blockTime = await source.latestBlockTime();
      return { financed: claim !== null && isActive(claim, blockTime), claim, blockTime };
    },
    async readRegistry() {
      const { adminCommitment, maxClaimLife, memberCount, claimCount } = await snapshot();
      return { adminCommitment, maxClaimLife, memberCount, claimCount };
    },
    memberIndex: async (leaf) => (await snapshot()).memberIndex(leaf),
  };
}
