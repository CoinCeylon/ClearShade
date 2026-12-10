import { indexerLedgerSource, type MidnightNetworkConfig } from "@clearshade/midnight";
import { midnightTransport, temporaryPrivateStateStore } from "@clearshade/midnight/midnight-js";
import type { RegistryDeps } from "@clearshade/midnight/registry";
import * as Rx from "rxjs";

import { formatDust, minimumDust, openAndSync, type Wallet } from "./midnight-wallet.js";

/*
 * A session on the local `undeployed` network for the registry scripts (#12, #29): the wallet
 * the node funds at genesis, the Midnight.js transport of @clearshade/midnight, and a
 * private-state store that lives in a temporary directory for this one process.
 *
 * The local chain is thrown away, so nothing here is kept. A deployment that must be maintained
 * later (#27, Preview) needs a party's own funded wallet and a persistent, backed-up store,
 * because the contract's signing key lives in the private-state store and nowhere else.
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
        `the local wallet holds ${formatDust(balance)} DUST, below the ${formatDust(minimum)} a deploy needs`,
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
