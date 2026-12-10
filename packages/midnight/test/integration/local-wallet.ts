import * as Rx from "rxjs";

import type { MidnightNetworkConfig } from "../../src/index.js";
import type { MidnightWallet } from "../../src/midnight.js";
import { openAndSync } from "../../src/wallet.js";

/*
 * The wallet the official examples use on the local `undeployed` network: the node's genesis
 * block funds this seed (midnightntwrk/midnight-examples, examples/voting/src/wallet.ts,
 * LOCAL_SEEDS.ALICE). It is public and worth nothing anywhere else.
 */
const LOCAL_GENESIS_SEED = `${"0".repeat(63)}1`;

const complete = (progress: unknown) =>
  typeof (progress as { isStrictlyComplete?: unknown } | undefined)?.isStrictlyComplete === "function" &&
  (progress as { isStrictlyComplete: () => boolean }).isStrictlyComplete();

/** Opens the genesis wallet, waits until it is synced and holds spendable DUST. */
export async function openLocalWallet(
  config: MidnightNetworkConfig,
): Promise<MidnightWallet & { synced: () => Promise<boolean>; stop: () => Promise<void> }> {
  if (config.networkId !== "undeployed")
    throw new Error("the genesis wallet exists on the local network only");
  const { wallet } = await openAndSync({ seed: LOCAL_GENESIS_SEED, config });
  // On a new chain the genesis DUST is worth nothing until the first block after genesis.
  await Rx.firstValueFrom(
    wallet.facade.state().pipe(
      Rx.filter((state) => state.dust.balance(new Date()) > 0n),
      Rx.timeout({ first: 10 * 60_000 }),
    ),
  );
  return {
    facade: wallet.facade,
    keystore: wallet.keystore,
    seeds: wallet.seeds,
    synced: async () => {
      const state = await Rx.firstValueFrom(wallet.facade.state());
      return [state.shielded.progress, state.unshielded.progress, state.dust.progress].every(complete);
    },
    stop: () => wallet.facade.stop(),
  };
}
