import { LedgerParameters } from "@midnightntwrk/midnight-js-protocol/v9";
import {
  type EnvironmentConfiguration,
  FluentWalletBuilder,
  logger as testkitLogger,
} from "@midnightntwrk/testkit-js";
import type { FacadeState } from "@midnightntwrk/wallet-sdk";
import * as Rx from "rxjs";

import type { MidnightNetworkConfig } from "../../src/index.js";
import type { MidnightWallet } from "../../src/midnight.js";

/*
 * The wallet the official examples use on the local `undeployed` network: the node's genesis
 * block funds this seed (midnightntwrk/midnight-examples, examples/voting/src/wallet.ts,
 * LOCAL_SEEDS.ALICE). It is public and worth nothing anywhere else. The scripts open the same
 * wallet through scripts/src/lib/midnight-wallet.ts; this is the least of that code a test needs.
 */
const LOCAL_GENESIS_SEED = `${"0".repeat(63)}1`;

testkitLogger.level = "warn";

const complete = (progress: unknown) =>
  typeof (progress as { isStrictlyComplete?: unknown } | undefined)?.isStrictlyComplete === "function" &&
  (progress as { isStrictlyComplete: () => boolean }).isStrictlyComplete();

/** Opens the genesis wallet, waits until it is synced and holds spendable DUST. */
export async function openLocalWallet(
  config: MidnightNetworkConfig,
): Promise<MidnightWallet & { synced: () => Promise<boolean>; stop: () => Promise<void> }> {
  if (config.networkId !== "undeployed")
    throw new Error("the genesis wallet exists on the local network only");
  const env: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config };
  const built = await FluentWalletBuilder.forEnvironment(env)
    .withDustOptions({
      ledgerParams: LedgerParameters.initialParameters(),
      additionalFeeOverhead: 1_000n,
      feeBlocksMargin: 5,
    })
    .withSeed(LOCAL_GENESIS_SEED)
    .buildWithoutStarting();
  await built.wallet.start(built.seeds);

  const isSynced = (state: FacadeState) =>
    complete(state.shielded.progress) && complete(state.unshielded.progress) && complete(state.dust.progress);
  await Rx.firstValueFrom(
    built.wallet.state().pipe(
      // On a new chain the genesis DUST is worth nothing until the first block after genesis.
      Rx.filter((state: FacadeState) => isSynced(state) && state.dust.balance(new Date()) > 0n),
      Rx.timeout({ first: 10 * 60_000 }),
    ),
  );
  return {
    facade: built.wallet,
    keystore: built.keystore,
    seeds: built.seeds,
    synced: async () => isSynced(await Rx.firstValueFrom(built.wallet.state())),
    stop: () => built.wallet.stop(),
  };
}
