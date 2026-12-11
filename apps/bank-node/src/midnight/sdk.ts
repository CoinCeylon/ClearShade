/*
 * The real wallet behind midnight/client.ts: the wallet SDK and Midnight.js, through the two
 * entries of @clearshade/midnight that are allowed to hold a seed and a private state.
 *
 * This file is the only one in the bank node that loads the Midnight SDK. It is not unit-tested:
 * it needs a node, an indexer and a proof server. The integration test of packages/midnight
 * exercises the same calls against the local network.
 */
import { midnightTransport, type PrivateStateStore } from "@clearshade/midnight/midnight-js";
import { openWallet, syncWallet, walletStatus } from "@clearshade/midnight/wallet";

import type { WalletOpener } from "./client.js";

/** Opens the bank's wallet, with its private state kept in `store` (PRIVATE_STATE_DIR). */
export const sdkWalletOpener =
  (store: PrivateStateStore): WalletOpener =>
  async (options) => {
    const wallet = await openWallet(options);
    return {
      sync: async () => {
        await syncWallet(wallet);
      },
      status: (now) => walletStatus(wallet, now),
      transport: () => midnightTransport(wallet, options.config, store),
      stop: async () => {
        // Keep what was synced, so the next start syncs only the gap.
        await wallet.save().catch(() => undefined);
        await wallet.facade.stop();
      },
    };
  };
