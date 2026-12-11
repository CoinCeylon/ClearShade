import type * as __compactRuntime from '@midnight-ntwrk/compact-runtime';

export type Claim = { owner_commitment: Uint8Array;
                      audit_commitment: Uint8Array;
                      registered_at: bigint;
                      expires_at: bigint
                    };

export type Witnesses<PS> = {
  memberSecret(context: __compactRuntime.WitnessContext<Ledger, PS>): [PS, Uint8Array];
  memberPath(context: __compactRuntime.WitnessContext<Ledger, PS>,
             leaf_0: Uint8Array): [PS, { leaf: Uint8Array,
                                         path: { sibling: { field: bigint },
                                                 goes_left: boolean
                                               }[]
                                       }];
  claimSecret(context: __compactRuntime.WitnessContext<Ledger, PS>,
              key_0: Uint8Array): [PS, Uint8Array];
  adminSecret(context: __compactRuntime.WitnessContext<Ledger, PS>): [PS, Uint8Array];
}

export type ImpureCircuits<PS> = {
  addMember(context: __compactRuntime.CircuitContext<PS>, leaf_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
  removeMember(context: __compactRuntime.CircuitContext<PS>, index_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  registerClaim(context: __compactRuntime.CircuitContext<PS>,
                key_0: Uint8Array,
                registered_at_0: bigint,
                expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  renewClaim(context: __compactRuntime.CircuitContext<PS>,
             key_0: Uint8Array,
             new_expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  releaseClaim(context: __compactRuntime.CircuitContext<PS>, key_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
}

export type ProvableCircuits<PS> = {
  addMember(context: __compactRuntime.CircuitContext<PS>, leaf_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
  removeMember(context: __compactRuntime.CircuitContext<PS>, index_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  registerClaim(context: __compactRuntime.CircuitContext<PS>,
                key_0: Uint8Array,
                registered_at_0: bigint,
                expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  renewClaim(context: __compactRuntime.CircuitContext<PS>,
             key_0: Uint8Array,
             new_expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  releaseClaim(context: __compactRuntime.CircuitContext<PS>, key_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
}

export type PureCircuits = {
  adminKey(sk_0: Uint8Array): Uint8Array;
  auditTag(memberSk_0: Uint8Array): Uint8Array;
  memberLeaf(tag_0: Uint8Array): Uint8Array;
  ownerCommitment(claimSk_0: Uint8Array): Uint8Array;
  auditCommitment(tag_0: Uint8Array, key_0: Uint8Array): Uint8Array;
}

export type Circuits<PS> = {
  adminKey(context: __compactRuntime.CircuitContext<PS>, sk_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, Uint8Array>>;
  auditTag(context: __compactRuntime.CircuitContext<PS>, memberSk_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, Uint8Array>>;
  memberLeaf(context: __compactRuntime.CircuitContext<PS>, tag_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, Uint8Array>>;
  ownerCommitment(context: __compactRuntime.CircuitContext<PS>,
                  claimSk_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, Uint8Array>>;
  auditCommitment(context: __compactRuntime.CircuitContext<PS>,
                  tag_0: Uint8Array,
                  key_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, Uint8Array>>;
  addMember(context: __compactRuntime.CircuitContext<PS>, leaf_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
  removeMember(context: __compactRuntime.CircuitContext<PS>, index_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  registerClaim(context: __compactRuntime.CircuitContext<PS>,
                key_0: Uint8Array,
                registered_at_0: bigint,
                expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  renewClaim(context: __compactRuntime.CircuitContext<PS>,
             key_0: Uint8Array,
             new_expires_at_0: bigint): Promise<__compactRuntime.CircuitResults<PS, []>>;
  releaseClaim(context: __compactRuntime.CircuitContext<PS>, key_0: Uint8Array): Promise<__compactRuntime.CircuitResults<PS, []>>;
}

export type Ledger = {
  readonly admin_commitment: Uint8Array;
  readonly max_claim_life: bigint;
  members: {
    isFull(): boolean;
    checkRoot(rt_0: { field: bigint }): boolean;
    root(): __compactRuntime.MerkleTreeDigest;
    firstFree(): bigint;
    pathForLeaf(index_0: bigint, leaf_0: Uint8Array): __compactRuntime.MerkleTreePath<Uint8Array>;
    findPathForLeaf(leaf_0: Uint8Array): __compactRuntime.MerkleTreePath<Uint8Array> | undefined
  };
  claims: {
    isEmpty(): boolean;
    size(): bigint;
    member(key_0: Uint8Array): boolean;
    lookup(key_0: Uint8Array): Claim;
    [Symbol.iterator](): Iterator<[Uint8Array, Claim]>
  };
}

export declare class Contract<PS = any, W extends Witnesses<PS> = Witnesses<PS>> {
  witnesses: W;
  circuits: Circuits<PS>;
  impureCircuits: ImpureCircuits<PS>;
  provableCircuits: ProvableCircuits<PS>;
  constructor(witnesses: W);
  initialState(context: __compactRuntime.ConstructorContext<PS>, life_0: bigint): Promise<__compactRuntime.ConstructorResult<PS>>;
}

export declare function ledger(state: __compactRuntime.StateValue | __compactRuntime.ChargedState): Ledger;
export declare const pureCircuits: PureCircuits;
export declare const expectedVk: Record<string, string>;
export declare const circuitSignatures: __compactRuntime.CircuitSignatures;
export declare const declaredInterfaces: __compactRuntime.DeclaredInterfaces;
