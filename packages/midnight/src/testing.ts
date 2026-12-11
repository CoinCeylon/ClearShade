import type { RegistryPrivateState } from "@clearshade/financing-registry";
import { FinancingRegistrySimulator } from "@clearshade/financing-registry/simulator";

import { snapshotOf, type LedgerSource } from "./reader.js";
import type { RegistryDeps } from "./registry.js";
import type { FinalTx, RegistryCall, RegistryTransport } from "./transport.js";

/*
 * A financing registry with no network, for the tests of this package and of the packages that
 * use it (the bank node, the scripts): the real circuit logic and the real assertion errors
 * from the contract simulator, behind the same transport and ledger source as on a network.
 *
 * Time is a counter the test owns. Every transaction takes one six-second block.
 */

/** A block time to start from: 15 January 2027, in seconds. */
export const SIMULATED_START = 1_800_000_000n;

export type SimulatedRegistry = {
  transport: RegistryTransport;
  source: LedgerSource;
  /** `transport`, `source` and a configuration with no explorer, ready for `joinRegistry`. */
  deps: RegistryDeps;
  /** Block time in seconds. Move it to let claims expire. */
  clock: { seconds: bigint };
  /** Every call that reached the contract, refused ones included, with the private state it was given. */
  calls: { contractAddress: string; as: RegistryPrivateState; call: RegistryCall }[];
  /** Transactions that went through, deploys included. */
  transactions: number;
};

export function simulatedRegistry(): SimulatedRegistry {
  const contracts = new Map<string, FinancingRegistrySimulator>();

  const mined = (): FinalTx => {
    registry.transactions += 1;
    registry.clock.seconds += 6n;
    const id = String(registry.transactions).padStart(4, "0");
    return { txId: `sim-tx-${id}`, txHash: `sim-hash-${id}`, blockHeight: 100 + registry.transactions };
  };

  const at = (contractAddress: string): FinancingRegistrySimulator => {
    const simulator = contracts.get(contractAddress);
    if (simulator === undefined) throw new Error(`no contract at ${contractAddress}`);
    return simulator;
  };

  const transport: RegistryTransport = {
    async deploy(admin, maxClaimLife) {
      const simulator = await FinancingRegistrySimulator.deploy({
        admin,
        life: maxClaimLife,
        blockTime: registry.clock.seconds,
      });
      const contractAddress = `sim-contract-${contracts.size + 1}`;
      contracts.set(contractAddress, simulator);
      return { ...mined(), contractAddress };
    },

    verify(contractAddress) {
      at(contractAddress);
      return Promise.resolve();
    },

    async call(contractAddress, as, call) {
      const simulator = at(contractAddress);
      registry.calls.push({ contractAddress, as, call });
      simulator.addParty("caller", as).as("caller").setBlockTime(registry.clock.seconds);
      switch (call.circuit) {
        case "addMember":
          await simulator.addMember(call.leaf);
          break;
        case "removeMember":
          await simulator.removeMember(call.index);
          break;
        case "registerClaim":
          await simulator.registerClaim(call.key, call.registeredAt, call.expiresAt);
          break;
        case "renewClaim":
          await simulator.renewClaim(call.key, call.newExpiresAt);
          break;
        case "releaseClaim":
          await simulator.releaseClaim(call.key);
          break;
      }
      return mined();
    },
  };

  const source: LedgerSource = {
    snapshot: (contractAddress) => {
      const simulator = contracts.get(contractAddress);
      return Promise.resolve(simulator ? snapshotOf(simulator.ledger()) : null);
    },
    latestBlockTime: () => Promise.resolve(registry.clock.seconds),
  };

  const registry: SimulatedRegistry = {
    transport,
    source,
    deps: {
      transport,
      source,
      config: { explorerTxUrl: "" },
      retry: { sleep: () => Promise.resolve() },
      indexerLag: { reads: 3, delayMs: 0 },
    },
    clock: { seconds: SIMULATED_START },
    calls: [],
    transactions: 0,
  };
  return registry;
}
