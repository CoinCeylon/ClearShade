import { createRegistryPrivateState, MAX_MEMBERS, pureCircuits, toHex } from "@clearshade/financing-registry";

import { explorerUrl, type MidnightNetworkConfig } from "./config.js";
import {
  ClaimExists,
  MidnightError,
  MidnightNetworkError,
  toMidnightError,
  withRetry,
  type RetryOptions,
} from "./errors.js";
import type { ClaimView, LedgerSource } from "./reader.js";
import type { FinalTx, RegistryCall, RegistryTransport } from "./transport.js";

/*
 * The financing registry as a bank node or the consortium's tooling calls it (#29, step 2).
 *
 * Secrets reach this module only as arguments. Before each call the values that call needs,
 * and no others, are put into the private state: the caller's member or admin secret and the
 * claim secret of the one key in the call. Nothing here generates, stores or logs a secret,
 * and nothing here returns an audit tag or a Merkle path.
 */

/** A transaction that is final on Midnight. `explorerUrl` is "" on a network with no explorer. */
export type MidnightTx = { txId: string; txHash: string; blockHeight: bigint; explorerUrl: string };

export interface FinancingRegistryClient {
  readonly address: string;
  /** Registers the caller's claim on `key`. Throws ClaimExists when the key has a live claim. */
  registerClaim: (input: {
    key: Uint8Array;
    registeredAt: bigint;
    expiresAt: bigint;
    claimSecret: Uint8Array;
  }) => Promise<MidnightTx>;
  /**
   * Moves the expiry of the claim on `key` to `newExpiresAt`: later than the current one, and no
   * later than `registered_at + max_claim_life`. Needs the claim secret only, not membership.
   * Throws ClaimExpired when the claim's expiry has passed, ExpiryBeyondCap past the cap.
   */
  renewClaim: (input: {
    key: Uint8Array;
    newExpiresAt: bigint;
    claimSecret: Uint8Array;
  }) => Promise<MidnightTx>;
  /** Removes the claim on `key`. Needs its claim secret only, not membership. */
  releaseClaim: (input: { key: Uint8Array; claimSecret: Uint8Array }) => Promise<MidnightTx>;
  /** Adds a member's leaf (admin only) and says where it sits in the tree. */
  addMember: (leaf: Uint8Array) => Promise<MidnightTx & { index: bigint }>;
  /**
   * Removes the member whose `leaf` sits at `index` (admin only): its leaf becomes the zero leaf.
   * Both are asked for, and the ledger must show that leaf at that index, before anything is
   * sent: the contract cannot tell a member's index from any other, and a wrong one would remove
   * another bank or use up free places. The member's claims stay until they expire or it
   * releases them.
   */
  removeMember: (input: { index: bigint; leaf: Uint8Array }) => Promise<MidnightTx>;
}

/** Who a client acts for. A bank gives its member secret; the consortium its admin secret. */
export type RegistryIdentity = { memberSecret?: Uint8Array; adminSecret?: Uint8Array };

export type RegistryDeps = {
  transport: RegistryTransport;
  /** Where the client reads the ledger back from (the indexer). */
  source: LedgerSource;
  config: Pick<MidnightNetworkConfig, "explorerTxUrl">;
  retry?: RetryOptions;
  /** How often and how long to wait for the indexer to show a transaction that is final. */
  indexerLag?: { reads: number; delayMs: number };
};

const UINT64_MAX = 2n ** 64n - 1n;

function assert32(value: Uint8Array, what: string): void {
  // The length is named, the value is not.
  if (!(value instanceof Uint8Array) || value.length !== 32)
    throw new MidnightError("midnight_failure", `${what} must be exactly 32 bytes`);
}

function assertUint64(value: bigint, what: string): void {
  if (typeof value !== "bigint" || value < 0n || value > UINT64_MAX)
    throw new MidnightError(
      "midnight_failure",
      `${what} must be a block time in seconds (an unsigned 64-bit integer)`,
    );
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => toHex(a) === toHex(b);

/** What `removeMember` writes over a leaf. */
const ZERO_LEAF = new Uint8Array(32);

/** The leaf a bank hands to the consortium for `addMember`. It is public once added. */
export const memberLeafOf = (memberSecret: Uint8Array): Uint8Array => {
  assert32(memberSecret, "the member secret");
  return pureCircuits.memberLeaf(pureCircuits.auditTag(memberSecret));
};

/**
 * Whether `claim` was registered with `claimSecret`. A bank uses it to recognise its own claim
 * when an earlier call's outcome was not seen (a crash, or a lost connection after sending).
 */
export const claimOwnedBy = (claim: ClaimView, claimSecret: Uint8Array): boolean => {
  assert32(claimSecret, "a claim secret");
  return sameBytes(claim.ownerCommitment, pureCircuits.ownerCommitment(claimSecret));
};

function clientFor(deps: RegistryDeps, address: string, identity: RegistryIdentity): FinancingRegistryClient {
  if (identity.memberSecret) assert32(identity.memberSecret, "the member secret");
  if (identity.adminSecret) assert32(identity.adminSecret, "the admin secret");
  const lag = deps.indexerLag ?? { reads: 30, delayMs: 2_000 };
  const sleep =
    deps.retry?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const final = (tx: FinalTx): MidnightTx => ({
    txId: tx.txId,
    txHash: tx.txHash,
    blockHeight: BigInt(tx.blockHeight),
    explorerUrl: explorerUrl(deps.config, tx.txHash),
  });

  /** One circuit call with the private state it needs, retried as the errors allow. */
  const submit = (
    call: RegistryCall,
    claim?: { key: Uint8Array; secret: Uint8Array },
  ): Promise<MidnightTx> => {
    const privateState = createRegistryPrivateState({
      ...identity,
      claimSecrets: claim ? { [toHex(claim.key)]: claim.secret } : {},
    });
    const secrets = [identity.memberSecret, identity.adminSecret, claim?.secret].filter(
      (secret): secret is Uint8Array => secret !== undefined,
    );
    return withRetry(async () => {
      try {
        return final(await deps.transport.call(address, privateState, call));
      } catch (failure) {
        throw toMidnightError(failure, { circuit: call.circuit, secrets });
      }
    }, deps.retry);
  };

  return {
    address,

    async registerClaim({ key, registeredAt, expiresAt, claimSecret }) {
      assert32(key, "the shipment key");
      assert32(claimSecret, "the claim secret");
      assertUint64(registeredAt, "registeredAt");
      assertUint64(expiresAt, "expiresAt");
      try {
        return await submit(
          { circuit: "registerClaim", key, registeredAt, expiresAt },
          { key, secret: claimSecret },
        );
      } catch (error) {
        if (error instanceof ClaimExists) {
          // Whose claim is it? Only the holder of the claim secret can tell, and this call is.
          const live = await deps.source
            .snapshot(address)
            .then((snapshot) => snapshot?.claim(key) ?? null)
            .catch(() => null);
          error.ownedByCaller = live === null ? undefined : claimOwnedBy(live, claimSecret);
        }
        throw error;
      }
    },

    renewClaim({ key, newExpiresAt, claimSecret }) {
      assert32(key, "the shipment key");
      assert32(claimSecret, "the claim secret");
      assertUint64(newExpiresAt, "newExpiresAt");
      return submit({ circuit: "renewClaim", key, newExpiresAt }, { key, secret: claimSecret });
    },

    releaseClaim({ key, claimSecret }) {
      assert32(key, "the shipment key");
      assert32(claimSecret, "the claim secret");
      return submit({ circuit: "releaseClaim", key }, { key, secret: claimSecret });
    },

    async addMember(leaf) {
      assert32(leaf, "the member leaf");
      // The contract keeps no set of leaves, so a second copy would be accepted, and the index
      // of a leaf that sits twice in the tree would be ambiguous.
      const before = await deps.source.snapshot(address);
      const already = before?.memberIndex(leaf);
      if (already !== null && already !== undefined)
        throw new MidnightError("midnight_failure", `this leaf is already a member, at index ${already}`);

      const tx = await submit({ circuit: "addMember", leaf });
      for (let read = 1; ; read += 1) {
        const index = await deps.source
          .snapshot(address)
          .then((snapshot) => snapshot?.memberIndex(leaf) ?? null)
          .catch(() => null);
        if (index !== null) return { ...tx, index };
        if (read >= lag.reads)
          throw new MidnightNetworkError(
            `addMember: the leaf was added (tx ${tx.txId}) but the indexer does not show it yet`,
            true,
          );
        await sleep(lag.delayMs);
      }
    },

    async removeMember({ index, leaf }) {
      assert32(leaf, "the member leaf");
      if (typeof index !== "bigint" || index < 0n || index >= BigInt(MAX_MEMBERS))
        throw new MidnightError("midnight_failure", `a member index is from 0 to ${MAX_MEMBERS - 1}`);
      if (sameBytes(leaf, ZERO_LEAF))
        throw new MidnightError("midnight_failure", "the zero leaf is no member: it marks a removed one");
      // The ledger must show this leaf at this index. A leaf that is not there was removed
      // already, or never added; an index that holds another leaf is another bank's.
      const before = await deps.source.snapshot(address);
      if (before === null)
        throw new MidnightError("midnight_failure", `there is no financing registry at ${address}`);
      const found = before.memberIndex(leaf);
      if (found === null)
        throw new MidnightError("midnight_failure", "this leaf is not in the member tree: nothing to remove");
      if (found !== index)
        throw new MidnightError(
          "midnight_failure",
          `this leaf is at index ${found}, not ${index}: nothing was removed`,
        );

      const tx = await submit({ circuit: "removeMember", index });
      for (let read = 1; ; read += 1) {
        const gone = await deps.source
          .snapshot(address)
          .then((snapshot) => snapshot !== null && snapshot.memberIndex(leaf) === null)
          .catch(() => false);
        if (gone) return tx;
        if (read >= lag.reads)
          throw new MidnightNetworkError(
            `removeMember: the leaf was removed (tx ${tx.txId}) but the indexer still shows it`,
            true,
          );
        await sleep(lag.delayMs);
      }
    },
  };
}

/**
 * A client for the registry at `address`, acting as `identity`. First checks that the address
 * holds this contract, so a wrong address fails here and not at the first loan.
 */
export async function joinRegistry(
  deps: RegistryDeps,
  address: string,
  identity: RegistryIdentity,
): Promise<FinancingRegistryClient> {
  const client = clientFor(deps, address, identity);
  await withRetry(async () => {
    try {
      await deps.transport.verify(address);
    } catch (failure) {
      throw toMidnightError(failure, { circuit: "join" });
    }
  }, deps.retry);
  return client;
}

/** Deploys a new registry with the lifetime cap `maxClaimLife` (seconds) and returns its admin's client. */
export async function deployRegistry(
  deps: RegistryDeps,
  input: { maxClaimLife: bigint; adminSecret: Uint8Array },
): Promise<{ client: FinancingRegistryClient; deployTx: MidnightTx }> {
  assert32(input.adminSecret, "the admin secret");
  assertUint64(input.maxClaimLife, "maxClaimLife");
  if (input.maxClaimLife === 0n)
    throw new MidnightError("midnight_failure", "maxClaimLife must be more than 0 seconds");
  const admin = createRegistryPrivateState({ adminSecret: input.adminSecret });
  const deployed = await withRetry(async () => {
    try {
      return await deps.transport.deploy(admin, input.maxClaimLife);
    } catch (failure) {
      throw toMidnightError(failure, { circuit: "deploy", secrets: [input.adminSecret] });
    }
  }, deps.retry);
  return {
    client: clientFor(deps, deployed.contractAddress, { adminSecret: input.adminSecret }),
    deployTx: {
      txId: deployed.txId,
      txHash: deployed.txHash,
      blockHeight: BigInt(deployed.blockHeight),
      explorerUrl: explorerUrl(deps.config, deployed.txHash),
    },
  };
}
