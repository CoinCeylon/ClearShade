/*
 * An in-memory financing_registry: the compiler's JavaScript output run with compact-runtime,
 * with no proof server, node or indexer. Modelled on the test simulator of the official
 * `voting` example (midnightntwrk/midnight-examples, commit
 * e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc, examples/voting/src/test/sim.ts).
 *
 * Each call is its own transaction: a fresh circuit context built from the current public
 * state, the calling party's private state and the block time. A call that fails (an
 * assertion, a witness that throws) changes neither the public nor the private state.
 *
 * It is exported as `@clearshade/financing-registry/simulator` so that other packages can test
 * against the real circuit logic without a network.
 */
import {
  type AlignedValue,
  type ChargedState,
  type CircuitContext,
  type CircuitResults,
  ContractOperation,
  ContractState,
  createCircuitContext,
  createConstructorContext,
  dummyContractAddress,
  type Op,
} from "@midnightntwrk/midnight-js-protocol/v9/compact-runtime";

import {
  Contract,
  ledger,
  type ImpureCircuits,
  type Ledger,
  type Witnesses,
} from "../../managed/financing_registry/contract/index.js";
import { MAX_CLAIM_LIFE } from "../constants.js";
import { type RegistryPrivateState, witnesses as honestWitnesses } from "../witnesses.js";

/** The coin public key of every simulated caller. The contract never reads it. */
const COIN_PUBLIC_KEY = "00".repeat(32);

/** The name the deploying private state is filed under. */
export const ADMIN = "admin";

type RegistryWitnesses = Witnesses<RegistryPrivateState>;
type RegistryContext = CircuitContext<RegistryPrivateState>;
type CircuitName = keyof ImpureCircuits<RegistryPrivateState>;

/** What one successful call put where: the public part an observer sees, and the private part. */
export type CallRecord = {
  circuit: CircuitName;
  party: string;
  /** The block time the runtime gave the circuit, in its own unit (`secondsSinceEpoch`). */
  blockTime: bigint;
  /** Everything of this call that reaches the chain: the arguments, the result and the ledger operations. */
  public: {
    input: AlignedValue;
    output: AlignedValue;
    transcript: Op<AlignedValue>[];
  };
  /** The witness outputs. They go to the local proof server and nowhere else. */
  privateTranscriptOutputs: AlignedValue[];
};

export type DeployOptions = {
  /** The deployer's private state; its admin secret becomes `admin_commitment`. */
  admin: RegistryPrivateState;
  /** Other parties by name, for `as()`. */
  parties?: Readonly<Record<string, RegistryPrivateState>>;
  /** The constructor's lifetime cap. Defaults to MAX_CLAIM_LIFE. */
  life?: bigint;
  /** The block time the first calls see. Unset means the runtime's own clock. */
  blockTime?: bigint;
};

export class FinancingRegistrySimulator {
  /** The contract's address in this simulation. Fixed, so two simulations are comparable. */
  readonly address = dummyContractAddress();
  /** The record of the last successful call. */
  lastCall: CallRecord | undefined;

  private state: ChargedState;
  private readonly parties = new Map<string, RegistryPrivateState>();
  private current = ADMIN;
  private time: bigint | undefined;
  private witnesses: RegistryWitnesses = honestWitnesses;

  private constructor(state: ChargedState, time: bigint | undefined) {
    this.state = state;
    this.time = time;
  }

  /** Runs the constructor as the admin and returns a simulation of the deployed contract. */
  static async deploy(options: DeployOptions): Promise<FinancingRegistrySimulator> {
    const contract = new Contract<RegistryPrivateState>(honestWitnesses);
    const result = await contract.initialState(
      createConstructorContext(options.admin, COIN_PUBLIC_KEY),
      options.life ?? MAX_CLAIM_LIFE,
    );
    const simulator = new FinancingRegistrySimulator(result.currentContractState.data, options.blockTime);
    simulator.parties.set(ADMIN, result.currentPrivateState);
    for (const [name, privateState] of Object.entries(options.parties ?? {}))
      simulator.addParty(name, privateState);
    return simulator;
  }

  /** Adds a party, or replaces its private state. */
  addParty(name: string, privateState: RegistryPrivateState): this {
    this.parties.set(name, privateState);
    return this;
  }

  /** Makes later calls come from `party`: its private state answers the witnesses. */
  as(party: string): this {
    if (!this.parties.has(party)) throw new Error(`no party "${party}" in this simulation`);
    this.current = party;
    return this;
  }

  /** Makes later calls see this block time (seconds). `undefined` returns to the runtime's clock. */
  setBlockTime(time: bigint | undefined): this {
    this.time = time;
    return this;
  }

  /**
   * Replaces some witnesses for later calls, to play a dishonest prover: a witness is untrusted
   * input, and the circuit must hold whatever it returns. No argument restores the honest ones.
   */
  useWitnesses(overrides: Partial<RegistryWitnesses> = {}): this {
    this.witnesses = { ...honestWitnesses, ...overrides };
    return this;
  }

  /** The decoded public ledger, as an indexer would show it. */
  ledger(): Ledger {
    return ledger(this.state);
  }

  /**
   * The contract state as bytes, in the form an indexer serves it (hex-encoded there) and
   * `ContractState.deserialize` reads it, with `verifierKeys` registered as the circuits'
   * operations. For tests of code that reads the ledger from an indexer or builds a call on it.
   */
  serializedState(verifierKeys: Readonly<Record<string, Uint8Array>> = {}): Uint8Array {
    const state = new ContractState();
    state.data = this.state;
    // A deployment registers one operation per circuit, holding its verifier key. The simulator
    // needs none to run a circuit; code that builds a transaction against the state does.
    for (const [circuit, verifierKey] of Object.entries(verifierKeys)) {
      const operation = new ContractOperation();
      operation.verifierKey = verifierKey;
      state.setOperation(circuit, operation);
    }
    return state.serialize();
  }

  /** The private state of `party` (default: the current one). */
  privateState(party = this.current): RegistryPrivateState {
    const state = this.parties.get(party);
    if (state === undefined) throw new Error(`no party "${party}" in this simulation`);
    return state;
  }

  /** Replaces the current party's private state (for example to file a claim secret). */
  setPrivateState(privateState: RegistryPrivateState): this {
    this.parties.set(this.current, privateState);
    return this;
  }

  addMember(leaf: Uint8Array): Promise<Ledger> {
    return this.run("addMember", (circuits, context) => circuits.addMember(context, leaf));
  }

  registerClaim(key: Uint8Array, registeredAt: bigint, expiresAt: bigint): Promise<Ledger> {
    return this.run("registerClaim", (circuits, context) =>
      circuits.registerClaim(context, key, registeredAt, expiresAt),
    );
  }

  removeMember(index: bigint): Promise<Ledger> {
    return this.run("removeMember", (circuits, context) => circuits.removeMember(context, index));
  }

  renewClaim(key: Uint8Array, newExpiresAt: bigint): Promise<Ledger> {
    return this.run("renewClaim", (circuits, context) => circuits.renewClaim(context, key, newExpiresAt));
  }

  releaseClaim(key: Uint8Array): Promise<Ledger> {
    return this.run("releaseClaim", (circuits, context) => circuits.releaseClaim(context, key));
  }

  private async run(
    circuit: CircuitName,
    invoke: (
      circuits: ImpureCircuits<RegistryPrivateState>,
      context: RegistryContext,
    ) => Promise<CircuitResults<RegistryPrivateState, []>>,
  ): Promise<Ledger> {
    const party = this.current;
    const contract = new Contract<RegistryPrivateState>(this.witnesses);
    const context = createCircuitContext<RegistryPrivateState>({
      circuitId: circuit,
      contractAddress: this.address,
      coinPublicKeyOrZswapState: COIN_PUBLIC_KEY,
      contractState: this.state,
      privateState: this.privateState(party),
      ...(this.time === undefined ? {} : { time: Number(this.time) }),
    });
    const blockTime = context.callContext.initialQueryContext.block.secondsSinceEpoch;

    // Throws on a failed assertion or witness; nothing below runs, so no state moves.
    const out = await invoke(contract.impureCircuits, context);

    const proofData = out.context.callProofDataTrace.at(-1);
    if (proofData === undefined) throw new Error(`${circuit} produced no proof data`);
    this.state = out.context.callContext.currentQueryContext.state;
    this.parties.set(party, out.context.callContext.currentPrivateState ?? this.privateState(party));
    this.lastCall = {
      circuit,
      party,
      blockTime,
      public: { input: proofData.input, output: proofData.output, transcript: proofData.publicTranscript },
      privateTranscriptOutputs: proofData.privateTranscriptOutputs,
    };
    return this.ledger();
  }
}
