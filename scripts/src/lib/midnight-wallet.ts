import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

import { LedgerParameters, unshieldedToken } from "@midnightntwrk/midnight-js-protocol/v9";
import {
  type DustWalletOptions,
  type EnvironmentConfiguration,
  FluentWalletBuilder,
  logger as testkitLogger,
} from "@midnightntwrk/testkit-js";
import {
  DustWallet,
  type FacadeState,
  InMemoryTransactionHistoryStorage,
  isInsufficientDustForFeeError,
  mergeWalletEntries,
  MidnightBech32m,
  ShieldedWallet,
  UnshieldedAddress,
  UnshieldedWallet,
  type UnshieldedKeystore,
  WalletEntrySchema,
  WalletFacade,
  type WalletSeeds,
} from "@midnightntwrk/wallet-sdk";
import * as Rx from "rxjs";

import { type Party, walletStateDir } from "./midnight-seed.js";

/*
 * Headless Midnight wallets for the scripts (#11), built with @midnightntwrk/wallet-sdk 2.0.1.
 * The calls follow midnightntwrk/midnight-examples, examples/voting/src/wallet.ts at commit
 * e8e469d0c8a88eae6b3d37fbf1f9a6471213d0cc (Midnight.js 6.0.0, Apache-2.0), cut down to what
 * `pnpm midnight:wallet` needs: build from a seed, sync, read balances, register for DUST, and
 * save the synced state so the next run syncs only the gap.
 */

// testkit logs the indexer URLs and two lines per sync update at info. Keep warnings only.
testkitLogger.level = "warn";

export const MIDNIGHT_NETWORKS = ["undeployed", "preview"] as const;
export type MidnightNetwork = (typeof MIDNIGHT_NETWORKS)[number];

export function parseMidnightNetwork(value: string | undefined): MidnightNetwork {
  const network = value ?? process.env.MIDNIGHT_NETWORK_ID ?? "undeployed";
  if (!(MIDNIGHT_NETWORKS as readonly string[]).includes(network))
    throw new Error(
      `--network must be one of ${MIDNIGHT_NETWORKS.join(", ")} (test networks only), not "${network}"`,
    );
  return network as MidnightNetwork;
}

export type NetworkConfig = {
  networkId: MidnightNetwork;
  indexer: string;
  indexerWS: string;
  node: string;
  nodeWS: string;
  proofServer: string;
  faucet: string;
};

const PRESETS: Record<MidnightNetwork, Omit<NetworkConfig, "proofServer">> = {
  // infra/docker-compose.yml (`pnpm infra:up`)
  undeployed: {
    networkId: "undeployed",
    indexer: "http://127.0.0.1:8088/api/v4/graphql",
    indexerWS: "ws://127.0.0.1:8088/api/v4/graphql/ws",
    node: "http://127.0.0.1:9944",
    nodeWS: "ws://127.0.0.1:9944",
    faucet: "",
  },
  preview: {
    networkId: "preview",
    indexer: "https://indexer.preview.midnight.network/api/v4/graphql",
    indexerWS: "wss://indexer.preview.midnight.network/api/v4/graphql/ws",
    node: "https://rpc.preview.midnight.network",
    nodeWS: "wss://rpc.preview.midnight.network",
    faucet: "https://faucet.preview.midnight.network/",
  },
};

const toWebSocket = (url: string) => url.replace(/^http/, "ws");

/**
 * The URLs for `network`. The MIDNIGHT_* variables in .env override the preset only when
 * MIDNIGHT_NETWORK_ID names the same network, so a local .env never points Preview at localhost.
 */
export function networkConfig(network: MidnightNetwork, env = process.env): NetworkConfig {
  const preset = PRESETS[network];
  const own = env.MIDNIGHT_NETWORK_ID === network;
  const node = (own && env.MIDNIGHT_NODE_URL) || preset.node;
  return {
    ...preset,
    indexer: (own && env.MIDNIGHT_INDEXER_URL) || preset.indexer,
    indexerWS: (own && env.MIDNIGHT_INDEXER_WS_URL) || preset.indexerWS,
    node,
    nodeWS: own && env.MIDNIGHT_NODE_URL ? toWebSocket(node) : preset.nodeWS,
    proofServer: env.PROOF_SERVER_URL || "http://127.0.0.1:6300",
  };
}

export type Wallet = {
  facade: WalletFacade;
  keystore: UnshieldedKeystore;
  seeds: WalletSeeds;
  address: string;
  /** Prints a line about this wallet, prefixed with its party, so parallel runs stay readable. */
  log: (line: string) => void;
  /** Saves the synced state for the next run. */
  save: () => Promise<void>;
};

const DUST_OPTIONS: DustWalletOptions = {
  ledgerParams: LedgerParameters.initialParameters(),
  additionalFeeOverhead: 1_000n,
  feeBlocksMargin: 5,
};

/** Builds and starts the wallet of `party`, restoring its saved state when that state is still valid. */
export async function openWallet(party: Party, seed: string, config: NetworkConfig): Promise<Wallet> {
  const log = (line: string) => console.log(`[${party}] ${line}`);
  const env: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config };
  const builder = FluentWalletBuilder.forEnvironment(env).withDustOptions(DUST_OPTIONS).withSeed(seed);
  // testkit keeps its wallet configuration private. Skipping the Ledger 8 DUST history lets a new
  // wallet start at the Ledger 9 fork instead of replaying every DUST event since genesis.
  privateConfig(builder).skipLedgerV8DustHistory = true;

  const built = await builder.buildWithoutStarting();
  const stateFile = stateFileFor(party, config, built.seeds.masterSeed);
  const facade = (stateFile && (await restore(builder, stateFile, config.indexer))) || built.wallet;
  await facade.start(built.seeds);

  return {
    facade,
    keystore: built.keystore,
    seeds: built.seeds,
    address: String(built.keystore.getBech32Address()),
    log,
    save: () => (stateFile ? saveState(facade, stateFile, config.indexer) : Promise.resolve()),
  };
}

const isComplete = (progress: unknown) =>
  typeof (progress as { isStrictlyComplete?: unknown } | undefined)?.isStrictlyComplete === "function" &&
  (progress as { isStrictlyComplete: () => boolean }).isStrictlyComplete();

/** Waits until all three sub-wallets reach the chain tip, then saves the state. */
export async function syncWallet(wallet: Wallet, timeoutMs = 30 * 60_000): Promise<FacadeState> {
  const started = Date.now();
  let lastLogged = started;
  let lastAdvance = started;
  let lastApplied = "";
  const parts = (s: FacadeState) =>
    [
      ["shielded", s.shielded.progress],
      ["unshielded", s.unshielded.progress],
      ["dust", s.dust.progress],
    ] as const;

  const synced = wallet.facade.state().pipe(
    Rx.tap((s: FacadeState) => {
      // Progress is the applied index of every part still syncing. The other parts keep sending
      // updates, so a part whose connection dropped is only visible by its index standing still.
      const applied = parts(s)
        .map(([, progress]) => (isComplete(progress) ? "done" : String(progressOf(progress).appliedIndex)))
        .join("/");
      if (applied !== lastApplied) {
        lastApplied = applied;
        lastAdvance = Date.now();
      }
      if (Date.now() - lastLogged < 60_000) return;
      lastLogged = Date.now();
      const describe = ([name, progress]: readonly [string, unknown]) => {
        if (isComplete(progress)) return `${name} done`;
        const { appliedIndex, highestIndex, isConnected } = progressOf(progress);
        return `${name} ${appliedIndex}/${highestIndex}${isConnected ? "" : " (disconnected)"}`;
      };
      wallet.log(
        `syncing, ${Math.round((Date.now() - started) / 1000)} s: ${parts(s).map(describe).join(", ")}`,
      );
    }),
    Rx.filter((s: FacadeState) => parts(s).every(([, progress]) => isComplete(progress))),
  );
  // Fails when no part has advanced for STALL_MS, or the whole sync takes longer than timeoutMs.
  const watchdog = Rx.interval(15_000).pipe(
    Rx.mergeMap(() => {
      if (Date.now() - started > timeoutMs)
        return Rx.throwError(() => new Error(`wallet sync did not finish within ${timeoutMs / 60_000} min`));
      if (Date.now() - lastAdvance > STALL_MS)
        return Rx.throwError(
          () => new SyncStalledError(`no sync progress for ${STALL_MS / 60_000} min (connection lost?)`),
        );
      return Rx.EMPTY;
    }),
  );
  const state = await Rx.firstValueFrom(Rx.merge(synced, watchdog));
  await wallet.save();
  return state;
}

type Progress = { appliedIndex: bigint; highestIndex: bigint; isConnected: boolean };
const progressOf = (progress: unknown): Progress => {
  const p = progress as Partial<Progress> | undefined;
  return {
    appliedIndex: p?.appliedIndex ?? 0n,
    highestIndex: p?.highestIndex ?? 0n,
    isConnected: p?.isConnected ?? false,
  };
};

const STALL_MS = 4 * 60_000;

export class SyncStalledError extends Error {}

/**
 * Opens and syncs the wallet of `party`, starting it again (up to `attempts` times) when the
 * connection to the network fails and the sync stalls. Progress already made is kept: a sync
 * that got far enough to save its state resumes from there.
 */
export async function openAndSync(
  party: Party,
  seed: string,
  config: NetworkConfig,
  attempts = 3,
): Promise<{ wallet: Wallet; state: FacadeState }> {
  for (let attempt = 1; ; attempt += 1) {
    const wallet = await openWallet(party, seed, config);
    try {
      return { wallet, state: await syncWallet(wallet) };
    } catch (error) {
      // Keep what this attempt synced, so the next one resumes instead of starting over.
      if (error instanceof SyncStalledError) await wallet.save().catch(() => undefined);
      await wallet.facade.stop().catch(() => undefined);
      if (!(error instanceof SyncStalledError) || attempt === attempts) throw error;
      wallet.log(`${error.message}; starting the wallet again (attempt ${attempt + 1} of ${attempts})`);
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

/** 1 NIGHT is 10^6 Stars; 1 DUST is 10^15 Specks. */
const STARS_PER_NIGHT = 10n ** 6n;
const SPECKS_PER_DUST = 10n ** 15n;

const decimal = (value: bigint, unit: bigint, digits: number) => {
  const fraction = (value % unit)
    .toString()
    .padStart(unit.toString().length - 1, "0")
    .slice(0, digits);
  return `${value / unit}.${fraction}`;
};

export const nightOf = (state: FacadeState) => state.unshielded.balances[unshieldedToken().raw] ?? 0n;
export const formatNight = (stars: bigint) => decimal(stars, STARS_PER_NIGHT, 6);
export const formatDust = (specks: bigint) => decimal(specks, SPECKS_PER_DUST, 6);

/** The NIGHT outputs not yet registered for DUST generation. */
export function unregisteredNight(state: FacadeState): FacadeState["unshielded"]["availableCoins"] {
  const night = unshieldedToken().raw;
  return state.unshielded.availableCoins.filter(
    (coin) => coin.utxo.type === night && !coin.meta.registeredForDustGeneration,
  );
}

const PROTOCOL_MISMATCH =
  "@midnightntwrk/wallet-sdk-abstractions/WalletTransaction/ProtocolVersionMismatchError";

/**
 * Registers every unregistered NIGHT output for DUST generation and returns the transaction ID,
 * or undefined when there is nothing to register. Waits for the wallets to settle on one side
 * of a protocol boundary first, and retries a version mismatch (midnight-examples#93).
 */
export async function registerForDust(
  wallet: Wallet,
): Promise<{ txId: string; outputs: number } | undefined> {
  const state = await Rx.firstValueFrom(
    wallet.facade.state().pipe(
      Rx.filter((s: FacadeState) => s.protocol._tag === "Settled"),
      Rx.timeout({
        first: 10 * 60_000,
        with: () => Rx.throwError(() => new Error("wallets did not settle on a protocol version")),
      }),
    ),
  );
  const outputs = unregisteredNight(state);
  if (outputs.length === 0) return undefined;

  const register = () =>
    wallet.facade.registerNightUtxosForDustGeneration(outputs, wallet.keystore.getPublicKey(), (payload) =>
      wallet.keystore.signDataAsync(payload),
    );

  for (let attempt = 1; ; attempt += 1) {
    try {
      // A first registration pays its own fee from the DUST its NIGHT has generated so far. A
      // wallet that just received its NIGHT may not have enough yet: wait for it, then retry
      // (the pattern in the wallet SDK's own documentation of this call).
      const recipe = await register().catch(async (error: unknown) => {
        if (!isInsufficientDustForFeeError(error) || error.estimate._tag !== "Reachable") throw error;
        const timeoutMs = Number(error.estimate.seconds) * 1000 + 60_000;
        wallet.log(
          `waiting up to ${Math.ceil(timeoutMs / 1000)} s for enough DUST to pay the registration fee`,
        );
        await wallet.facade.waitForGeneratedDust(outputs, error.fee, { timeoutMs });
        return register();
      });
      const txId = await wallet.facade.submitTransaction(await wallet.facade.finalizeRecipe(recipe));
      return { txId: String(txId), outputs: outputs.length };
    } catch (error) {
      if ((error as { _tag?: unknown } | null)?._tag !== PROTOCOL_MISMATCH || attempt === 10) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

/** The public unshielded address of a seed, without syncing or starting its wallet. */
export async function addressOfSeed(seed: string, config: NetworkConfig): Promise<string> {
  const env: EnvironmentConfiguration = { walletNetworkId: config.networkId, ...config };
  const built = await FluentWalletBuilder.forEnvironment(env)
    .withDustOptions(DUST_OPTIONS)
    .withSeed(seed)
    .buildWithoutStarting();
  return String(built.keystore.getBech32Address());
}

/** Whole or decimal tNIGHT ("250", "12.5") to Stars. */
export function parseNight(value: string): bigint {
  const match = /^(\d{1,12})(?:\.(\d{1,6}))?$/.exec(value);
  const [, whole, fraction = ""] = match ?? [];
  if (whole === undefined) throw new Error(`"${value}" is not an amount of tNIGHT (up to 6 decimals)`);
  const stars = BigInt(whole) * STARS_PER_NIGHT + BigInt(fraction.padEnd(6, "0"));
  if (stars <= 0n) throw new Error("the amount must be more than 0 tNIGHT");
  return stars;
}

/**
 * Sends tNIGHT to one or more unshielded addresses on the same network, in one transaction, and
 * returns its ID. One transaction for all payments means one fee and no waiting for change
 * between sends. The fee is paid in DUST by the sender, so the sender must already hold some.
 */
export async function sendNight(
  wallet: Wallet,
  payments: readonly { to: string; stars: bigint }[],
  network: MidnightNetwork,
) {
  if (payments.length === 0) throw new Error("nothing to send");
  const outputs = payments.map(({ to, stars }) => {
    const parsed = MidnightBech32m.parse(to);
    if (parsed.network !== network)
      throw new Error(`${to} is an address on ${String(parsed.network)}, not ${network}`);
    return {
      type: unshieldedToken().raw,
      receiverAddress: parsed.decode(UnshieldedAddress, network),
      amount: stars,
    };
  });
  const recipe = await wallet.facade.transferTransaction([{ type: "unshielded", outputs }], {
    ttl: new Date(Date.now() + 30 * 60_000),
    payFees: true,
  });
  // The transfer spends unshielded NIGHT, so its inputs need the sender's signatures.
  const signed = await wallet.facade.signRecipe(recipe, (payload) => wallet.keystore.signDataAsync(payload));
  return String(await wallet.facade.submitTransaction(await wallet.facade.finalizeRecipe(signed)));
}

/**
 * The DUST a wallet should hold before it transacts: enough for a contract deploy. The official
 * examples wait for 60 DUST; MIDNIGHT_MIN_DUST overrides it.
 */
export function minimumDust(env = process.env): bigint {
  const dust = Number(env.MIDNIGHT_MIN_DUST ?? "60");
  if (!Number.isFinite(dust) || dust < 0) throw new Error("MIDNIGHT_MIN_DUST must be a number of DUST");
  return BigInt(Math.round(dust * 1e6)) * (SPECKS_PER_DUST / 10n ** 6n);
}

// ---------------------------------------------------------------------------------------------
// Saved state. Each save is stamped with the indexer's host and a block on its chain; a restore
// checks that block first, because a network reset can keep the genesis hash (Preview's did).
// The local network is never saved: it starts a new chain each time.
// ---------------------------------------------------------------------------------------------

type ChainStamp = { indexer: string; height: number; blockHash: string };
type SavedState = { version: 2; chain: ChainStamp; shielded: string; unshielded: string; dust: string };

function privateConfig(builder: FluentWalletBuilder) {
  return (
    builder as unknown as {
      config: Parameters<typeof ShieldedWallet>[0] & { skipLedgerV8DustHistory?: boolean };
    }
  ).config;
}

function stateFileFor(party: Party, config: NetworkConfig, masterSeed: string): string | undefined {
  if (config.networkId === "undeployed" || process.env.MIDNIGHT_WALLET_STATE === "off") return undefined;
  // A hash of the seed, so a replaced seed never restores another wallet's state.
  const id = createHash("sha256").update(masterSeed).digest("hex").slice(0, 16);
  return resolve(walletStateDir(party), `${config.networkId}-${id}.json`);
}

async function indexerQuery<T>(indexer: string, query: string): Promise<T | undefined> {
  try {
    const response = await fetch(indexer, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(30_000),
    });
    return response.ok ? ((await response.json()) as { data?: T }).data : undefined;
  } catch {
    return undefined;
  }
}

async function chainTip(indexer: string): Promise<ChainStamp | undefined> {
  const data = await indexerQuery<{ block?: { height?: number; hash?: string } | null }>(
    indexer,
    "{ block { height hash } }",
  );
  const height = data?.block?.height;
  const blockHash = data?.block?.hash;
  if (typeof height !== "number" || height <= 0 || typeof blockHash !== "string") return undefined;
  return { indexer: new URL(indexer).host, height, blockHash };
}

async function stampStillValid(indexer: string, stamp: ChainStamp): Promise<boolean> {
  if (stamp.indexer !== new URL(indexer).host) return false;
  const data = await indexerQuery<{ block?: { hash?: string } | null }>(
    indexer,
    `{ block(offset: { height: ${Math.trunc(stamp.height)} }) { hash } }`,
  );
  return data?.block?.hash === stamp.blockHash;
}

async function restore(builder: FluentWalletBuilder, file: string, indexer: string) {
  if (!existsSync(file)) return undefined;
  try {
    const saved = JSON.parse(readFileSync(file, "utf8")) as SavedState;
    if (saved.version !== 2 || !(await stampStillValid(indexer, saved.chain))) {
      console.warn("  saved wallet state is from another chain or indexer; syncing from the start");
      return undefined;
    }
    const config = privateConfig(builder);
    const shielded = ShieldedWallet(config).restore(saved.shielded);
    const unshielded = UnshieldedWallet({
      ...config,
      txHistoryStorage: new InMemoryTransactionHistoryStorage(WalletEntrySchema, mergeWalletEntries),
    }).restore(saved.unshielded);
    const dust = DustWallet({
      ...config,
      costParameters: {
        ledgerParams: DUST_OPTIONS.ledgerParams,
        additionalFeeOverhead: DUST_OPTIONS.additionalFeeOverhead,
        feeBlocksMargin: DUST_OPTIONS.feeBlocksMargin,
      },
    } as Parameters<typeof DustWallet>[0]).restore(saved.dust);
    return await WalletFacade.init({
      configuration: config as Parameters<typeof WalletFacade.init>[0]["configuration"],
      shielded: () => shielded,
      unshielded: () => unshielded,
      dust: () => dust,
    });
  } catch (error) {
    console.warn(`  could not restore the saved wallet state (${String(error)}); syncing from the start`);
    return undefined;
  }
}

async function saveState(facade: WalletFacade, file: string, indexer: string): Promise<void> {
  const chain = await chainTip(indexer);
  // An unstamped state could never be checked, so keep the previous file.
  if (!chain) return;
  const saved: SavedState = {
    version: 2,
    chain,
    shielded: await facade.shielded.serializeState(),
    unshielded: await facade.unshielded.serializeState(),
    dust: await facade.dust.serializeState(),
  };
  // The state holds the wallet's coins and keys: owner-only, written whole or not at all.
  mkdirSync(resolve(file, ".."), { recursive: true, mode: 0o700 });
  writeFileSync(`${file}.tmp`, JSON.stringify(saved), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}
