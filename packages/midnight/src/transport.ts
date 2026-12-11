import type { RegistryPrivateState } from "@clearshade/financing-registry";

/*
 * The one seam between the registry client and Midnight.js (#29). The client decides what to
 * call, with which private state, and what a failure means; a transport proves, submits and
 * waits. The real one is in `midnight.ts`; tests use the simulator-backed one in `testing.ts`.
 */

/** One circuit call. */
export type RegistryCall =
  | { circuit: "addMember"; leaf: Uint8Array }
  | { circuit: "removeMember"; index: bigint }
  | { circuit: "registerClaim"; key: Uint8Array; registeredAt: bigint; expiresAt: bigint }
  | { circuit: "renewClaim"; key: Uint8Array; newExpiresAt: bigint }
  | { circuit: "releaseClaim"; key: Uint8Array };

export type RegistryCircuit = RegistryCall["circuit"];

/** A transaction that is final on the chain. */
export type FinalTx = { txId: string; txHash: string; blockHeight: number };

export interface RegistryTransport {
  /** Deploys the contract; the admin secret in `admin` becomes `admin_commitment`. */
  deploy: (
    admin: RegistryPrivateState,
    maxClaimLife: bigint,
  ) => Promise<FinalTx & { contractAddress: string }>;
  /** Resolves when `contractAddress` holds this contract (the same verifier keys); throws otherwise. */
  verify: (contractAddress: string) => Promise<void>;
  /**
   * Writes `as` into the private state, then proves and submits one circuit call, and resolves
   * when the transaction is final. `as` is the private state of the party the call acts for:
   * its member or admin secret, and the claim secret of the key in the call.
   */
  call: (contractAddress: string, as: RegistryPrivateState, call: RegistryCall) => Promise<FinalTx>;
}
