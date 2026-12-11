import {
  midnightConfigFromEnv,
  parseMidnightNetwork as parseNetwork,
  type MidnightEnv,
  type MidnightNetwork,
  type MidnightNetworkConfig,
} from "@clearshade/midnight";
import * as wallets from "@clearshade/midnight/wallet";

import { type Party, walletStateDir } from "./midnight-seed.js";

/*
 * The scripts' side of the headless Midnight wallets (#11). Opening, syncing, DUST and transfers
 * live in `@clearshade/midnight/wallet` (moved there for #30, so the bank node shares them); this
 * file adds what belongs to the command line: the party's name on every line it prints, the
 * party's state folder under .keys/, and the network read from `--network` or the environment.
 */

export { MIDNIGHT_NETWORKS, type MidnightNetwork } from "@clearshade/midnight";
export {
  addressOfSeed,
  formatDust,
  formatNight,
  minimumDust,
  nightOf,
  parseNight,
  registerForDust,
  sendNight,
  syncWallet,
  unregisteredNight,
  type Wallet,
} from "@clearshade/midnight/wallet";

/** `--network`, or MIDNIGHT_NETWORK_ID, or the local network. Test networks only. */
export function parseMidnightNetwork(value: string | undefined): MidnightNetwork {
  return parseNetwork(value ?? process.env.MIDNIGHT_NETWORK_ID);
}

/** The network configuration of @clearshade/midnight (#29): the presets live there. */
export type NetworkConfig = MidnightNetworkConfig;

/**
 * The URLs for `network`. The MIDNIGHT_* variables in .env override the preset only when
 * MIDNIGHT_NETWORK_ID names the same network, so a local .env never points Preview at localhost.
 */
export function networkConfig(network: MidnightNetwork, env: MidnightEnv = process.env): NetworkConfig {
  return midnightConfigFromEnv(network, env);
}

/** What the package needs to open the wallet of `party`: its lines carry the party's name. */
const optionsFor = (party: Party, seed: string, config: NetworkConfig): wallets.OpenWalletOptions => ({
  seed,
  config,
  stateDir: walletStateDir(party),
  log: (line) => console.log(`[${party}] ${line}`),
});

/** Builds and starts the wallet of `party`, restoring its saved state when that state is still valid. */
export const openWallet = (party: Party, seed: string, config: NetworkConfig) =>
  wallets.openWallet(optionsFor(party, seed, config));

/**
 * Opens and syncs the wallet of `party`. A stalled or timed-out sync gets up to `attempts` tries
 * and resumes from its last valid checkpoint.
 */
export const openAndSync = (party: Party, seed: string, config: NetworkConfig, attempts = 3) =>
  wallets.openAndSync(optionsFor(party, seed, config), attempts);
