import { indexerLedgerSource, type MidnightNetworkConfig } from "@clearshade/midnight";
import { midnightTransport, temporaryPrivateStateStore } from "@clearshade/midnight/midnight-js";
import type { RegistryDeps } from "@clearshade/midnight/registry";
import * as Rx from "rxjs";

import { consortiumStore } from "./consortium-store.js";
import { type Party, readSeed } from "./midnight-seed.js";
import { formatDust, minimumDust, openAndSync, type Wallet } from "./midnight-wallet.js";

/*
 * A session for the registry scripts (#12, #29, #27): a wallet that pays, the Midnight.js
 * transport of @clearshade/midnight, and a private-state store.
 *
 * On the local `undeployed` network the wallet is the one the node funds at genesis and the
 * store is a temporary directory for this one process: the local chain is thrown away, so
 * nothing is kept.
 *
 * On Preview the wallet is a party's own, opened from its seed in .keys/<party>/, and it must
 * hold DUST. A deployment is kept in the consortium's own encrypted store
 * (lib/consortium-store.ts), because the contract's signing key lives in the private-state
 * store and nowhere else. A run that deploys nothing (the smoke run, the warm-up) uses a
 * temporary store.
 *
 * This file is not unit-tested: it needs a node, an indexer and a proof server. What the
 * scripts do with a session is tested on the simulated registry (test/registry-flows.test.ts).
 */

/**
 * The wallet the official examples use on the local network: the node's genesis block funds
 * this seed (midnightntwrk/midnight-examples, examples/voting/src/wallet.ts, LOCAL_SEEDS.ALICE).
 * It is public, and worth nothing anywhere else.
 */
const LOCAL_GENESIS_SEED = `${"0".repeat(63)}1`;

/** Whether anything answers HTTP at `url`. Any status counts; only no connection fails. */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(5_000) });
    return true;
  } catch {
    return false;
  }
}

/**
 * Waits until the wallet's DUST, valued at the latest block's time, covers a deploy. On a new
 * local chain the genesis DUST is worth nothing until the first block after genesis, and a
 * transaction balanced before then fails ("could not balance dust").
 */
async function waitForDust(
  wallet: Wallet,
  latestBlockTime: () => Promise<bigint>,
  timeoutMs = 10 * 60_000,
): Promise<void> {
  const minimum = minimumDust();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await Rx.firstValueFrom(wallet.facade.state());
    const blockTime = new Date(Number(await latestBlockTime()) * 1000);
    const balance = state.dust.availableCoins.length > 0 ? state.dust.balance(blockTime) : 0n;
    if (balance >= minimum) return;
    if (Date.now() > deadline)
      throw new Error(
        `the wallet holds ${formatDust(balance)} DUST, below the ${formatDust(minimum)} a deploy needs`,
      );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

/**
 * Opens the genesis-funded wallet of the local network and returns what the registry client
 * needs, paid by it. Refuses any other network.
 */
export async function openLocalRegistry(
  config: MidnightNetworkConfig,
): Promise<{ deps: RegistryDeps; stop: () => Promise<void> }> {
  if (config.networkId !== "undeployed")
    throw new Error("the genesis wallet exists on the local `undeployed` network only");
  if (!(await answers(config.proofServer)))
    throw new Error(
      `no proof server at ${config.proofServer}: start the local services with \`pnpm infra:up\``,
    );
  if (!((await answers(config.node)) && (await answers(config.indexer))))
    throw new Error("the local Midnight node and indexer are not running: start them with `pnpm infra:up`");

  const source = indexerLedgerSource(config);
  const { wallet } = await openAndSync("consortium", LOCAL_GENESIS_SEED, config);
  const { store, remove } = temporaryPrivateStateStore();
  const stop = async () => {
    await wallet.facade.stop().catch(() => undefined);
    remove();
  };
  try {
    await waitForDust(wallet, () => source.latestBlockTime());
  } catch (error) {
    await stop();
    throw error;
  }
  return { deps: { transport: midnightTransport(wallet, config, store), source, config }, stop };
}

export type SessionOptions = {
  /** Whose wallet pays the fees on Preview. The local network always pays from its genesis wallet. */
  payer: Party;
  /**
   * "kept": the consortium's encrypted store, for a deployment that must be maintained.
   * "temporary": a store for this one process, for a run that deploys nothing.
   */
  store: "kept" | "temporary";
};

/**
 * Opens a session on the network of `config`: the local one as `openLocalRegistry` does, or
 * Preview with the wallet of `options.payer`. Every secret file is read before the wallet is
 * opened, so a missing one stops the run within a second and not after a sync of many minutes.
 */
export async function openRegistrySession(
  config: MidnightNetworkConfig,
  options: SessionOptions,
): Promise<{ deps: RegistryDeps; stop: () => Promise<void> }> {
  if (config.networkId === "undeployed") return openLocalRegistry(config);

  const seed = readSeed(options.payer);
  const temporary = options.store === "temporary" ? temporaryPrivateStateStore() : undefined;
  const store = temporary?.store ?? consortiumStore();
  // The proof server is always on this machine: it is sent the private state of every call.
  if (!(await answers(config.proofServer))) {
    temporary?.remove();
    throw new Error(
      `no proof server at ${config.proofServer}: start one on this machine with \`pnpm infra:up\``,
    );
  }

  const source = indexerLedgerSource(config);
  const { wallet } = await openAndSync(options.payer, seed, config);
  const stop = async () => {
    // Keep what was synced, so the next run syncs only the gap.
    await wallet.save().catch(() => undefined);
    await wallet.facade.stop().catch(() => undefined);
    temporary?.remove();
  };
  try {
    await waitForDust(wallet, () => source.latestBlockTime());
  } catch (error) {
    await stop();
    throw error;
  }
  return { deps: { transport: midnightTransport(wallet, config, store), source, config }, stop };
}
