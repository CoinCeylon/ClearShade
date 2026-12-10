import { createRegistryPrivateState, pureCircuits, toHex } from "@clearshade/financing-registry";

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
  /** Removes the claim on `key`. Needs its claim secret only, not membership. */
  releaseClaim: (input: { key: Uint8Array; claimSecret: Uint8Array }) => Promise<MidnightTx>;
  /** Adds a member's leaf (admin only) and says where it sits in the tree. */
  addMember: (leaf: Uint8Array) => Promise<MidnightTx & { index: bigint }>;
  // renewClaim(input: { key; newExpiresAt; claimSecret }) and removeMember(index) follow with
  // #27, which adds those circuits to the contract. Each is one RegistryCall and one method here.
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
