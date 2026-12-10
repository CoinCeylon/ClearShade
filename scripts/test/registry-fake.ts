import { FinancingRegistrySimulator } from "@clearshade/financing-registry/simulator";

import type { RegistryCall, RegistryChain, TxInfo } from "../src/lib/registry-flows.js";

/*
 * A RegistryChain backed by the contract simulator: the real circuit logic and the real
 * assertion errors, with no network. Time is a counter the test owns; every transaction takes
 * one six-second block.
 */

export const filled = (byte: number) => new Uint8Array(32).fill(byte);

/** 15 January 2027, in seconds. */
export const START = 1_800_000_000n;

export type FakeChain = RegistryChain & {
  /** Block time in seconds. */
  clock: { seconds: bigint };
  /** Every call that reached the contract, refused ones included. */
  calls: RegistryCall[];
  /** Transactions that went through, deploys included. */
  transactions: number;
  /** The simulator behind the last deployment. */
  simulator(): FinancingRegistrySimulator;
};

export function simulatorChain(): FakeChain {
  const contracts = new Map<string, FinancingRegistrySimulator>();
  let last: FinancingRegistrySimulator | undefined;
  const mined = (chain: FakeChain): TxInfo => {
    chain.transactions += 1;
    chain.clock.seconds += 6n;
    return { txId: `tx-${chain.transactions}`, blockHeight: 100 + chain.transactions };
  };

  const chain: FakeChain = {
    clock: { seconds: START },
    calls: [],
    transactions: 0,
    simulator() {
      if (last === undefined) throw new Error("nothing was deployed on the fake chain");
      return last;
    },

    async deploy(admin, life) {
      last = await FinancingRegistrySimulator.deploy({ admin, life, blockTime: chain.clock.seconds });
      const contractAddress = `fake-contract-${contracts.size + 1}`;
      contracts.set(contractAddress, last);
      return { ...mined(chain), contractAddress };
    },

    async call(contractAddress, as, call) {
      const simulator = contracts.get(contractAddress);
      if (simulator === undefined) throw new Error(`no contract at ${contractAddress}`);
      chain.calls.push(call);
      simulator.addParty("caller", as).as("caller").setBlockTime(chain.clock.seconds);
      switch (call.circuit) {
        case "addMember":
          await simulator.addMember(call.leaf);
          break;
        case "registerClaim":
          await simulator.registerClaim(call.key, call.registeredAt, call.expiresAt);
          break;
        case "releaseClaim":
          await simulator.releaseClaim(call.key);
          break;
      }
      return mined(chain);
    },

    readLedger: (contractAddress) => Promise.resolve(contracts.get(contractAddress)?.ledger() ?? null),

    // The indexer reports milliseconds.
    latestBlockTimestamp: () => Promise.resolve(Number(chain.clock.seconds) * 1000 + 250),
  };
  return chain;
}

/** No waiting between indexer reads in tests. */
export const NO_WAIT = { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() };
