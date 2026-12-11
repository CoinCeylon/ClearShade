/*
 * The bank's Midnight side (#30, step 5; DESIGN §6.3): its wallet, its private state, and its
 * client for the financing registry.
 *
 * `startMidnight` returns at once. In the background it opens the wallet, syncs it (minutes on
 * a first start, seconds after) and joins the registry at the deployed address. Until that is
 * done `registry()` throws and `/readyz` says the wallet is not synced; the node still serves
 * the console and reads claims, which needs no wallet.
 *
 * Nothing here imports the Midnight SDK: how a wallet is opened comes in as `open` (sdk.ts has
 * the real one), so the start-up is tested with a fake wallet and the simulated registry.
 */
import {
  createClaimsReader,
  MidnightError,
  type ClaimsReader,
  type LedgerSource,
  type MidnightNetworkConfig,
} from "@clearshade/midnight";
import {
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
  type RegistryTransport,
} from "@clearshade/midnight/registry";

import type { KeyManager } from "../keys/key-manager.js";

/** A wallet that is open. The seed it was opened with is not reachable from here. */
export type OpenedWallet = {
  /** Resolves when the wallet has caught up with the chain. */
  sync(): Promise<void>;
  /** The wallet's DUST valued at `now`, in Specks, and whether it is caught up. */
  status(now: Date): Promise<{ synced: boolean; dust: bigint }>;
  /** The transport that proves, pays with this wallet and submits. */
  transport(): RegistryTransport;
  stop(): Promise<void>;
};

export type WalletOpener = (options: {
  seed: string;
  config: MidnightNetworkConfig;
  stateDir: string;
  log: (line: string) => void;
}) => Promise<OpenedWallet>;

export type MidnightPhase = "opening" | "syncing" | "joining" | "ready" | "failed" | "stopped";

export type MidnightStatus = {
  phase: MidnightPhase;
  /** True once the wallet has synced and the registry was found at the deployed address. */
  synced: boolean;
  /** DUST in Specks; null while the wallet is not open or its state cannot be read. */
  dust: bigint | null;
  /** True when the DUST is known and below the minimum: transactions will soon fail to pay. */
  lowDust: boolean;
  /** Whether this bank's member leaf is in the registry's tree; null when that was not read. */
  member: boolean | null;
};

/** The wallet is still syncing: a registry call cannot be made yet. */
export class MidnightNotReady extends Error {
  readonly phase: MidnightPhase;
  constructor(phase: MidnightPhase) {
    super(`the Midnight wallet is not ready yet (${phase})`);
    this.name = "MidnightNotReady";
    this.phase = phase;
  }
}

export interface MidnightService {
  /** The registry's contract address. */
  readonly address: string;
  /** Reads claims from the indexer. Works before the wallet is synced. */
  readonly reader: ClaimsReader;
  /** The bank's registry client. Throws MidnightNotReady until the wallet is synced. */
  registry(): FinancingRegistryClient;
  status(): Promise<MidnightStatus>;
  /** Resolves when the service is ready or has been stopped. For tests and scripts. */
  settled(): Promise<void>;
  stop(): Promise<void>;
}

export type MidnightLog = {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
};

export type StartMidnightOptions = {
  config: MidnightNetworkConfig;
  /** The registry's address, from the deployment record. */
  contractAddress: string;
  keys: Pick<KeyManager, "openMidnightWallet" | "memberSecret">;
  open: WalletOpener;
  source: LedgerSource;
  /** Where the wallet's synced state is kept between starts. */
  stateDir: string;
  /** DUST in Specks below which /readyz warns. */
  minimumDust: bigint;
  log: MidnightLog;
  /** Waits between failed starts. Left out: 5 s, 10 s, ... up to a minute. */
  sleep?: (milliseconds: number) => Promise<void>;
};

/** What goes in the log about a failure: a code or a class name, never a message. */
const reasonOf = (error: unknown): string =>
  error instanceof MidnightError ? error.code : error instanceof Error ? error.name : "error";

export function startMidnight(options: StartMidnightOptions): MidnightService {
  const { config, contractAddress, keys, source, log } = options;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const reader = createClaimsReader(source, contractAddress);

  let phase: MidnightPhase = "opening";
  let wallet: OpenedWallet | undefined;
  let client: FinancingRegistryClient | undefined;
  let stopped = false;

  const closeWallet = async () => {
    const open = wallet;
    wallet = undefined;
    await open?.stop().catch(() => undefined);
  };

  const run = async (): Promise<void> => {
    for (let failures = 0; !stopped;) {
      try {
        phase = "opening";
        wallet = await keys.openMidnightWallet((seed) =>
          options.open({
            seed,
            config,
            stateDir: options.stateDir,
            log: (line) => log.info({ wallet: line }, "midnight wallet"),
          }),
        );
        if (stopped) break;
        phase = "syncing";
        await wallet.sync();
        if (stopped) break;
        phase = "joining";
        // Fails when the address holds no financing registry: a wrong address stops here.
        client = await joinRegistry({ transport: wallet.transport(), source, config }, contractAddress, {
          memberSecret: keys.memberSecret(),
        });
        phase = "ready";
        log.info({ contractAddress }, "midnight wallet synced and registry joined");
        return;
      } catch (error) {
        if (stopped) break;
        failures += 1;
        phase = "failed";
        client = undefined;
        log.warn({ reason: reasonOf(error), failures }, "midnight start-up failed; trying again");
        await closeWallet();
        await sleep(Math.min(5_000 * 2 ** (failures - 1), 60_000));
      }
    }
    phase = "stopped";
    await closeWallet();
  };
  const running = run();

  return {
    address: contractAddress,
    reader,

    registry() {
      if (phase !== "ready" || client === undefined) throw new MidnightNotReady(phase);
      return client;
    },

    async status() {
      const synced = phase === "ready";
      let dust: bigint | null = null;
      let member: boolean | null = null;
      try {
        if (wallet !== undefined && synced) {
          const blockTime = await source.latestBlockTime();
          dust = (await wallet.status(new Date(Number(blockTime) * 1000))).dust;
        }
        member = (await reader.memberIndex(memberLeafOf(keys.memberSecret()))) !== null;
      } catch {
        // The indexer did not answer: what could not be read stays null. /readyz has its own
        // check for the indexer.
      }
      return { phase, synced, dust, lowDust: dust !== null && dust < options.minimumDust, member };
    },

    settled: () => running,

    async stop() {
      stopped = true;
      // A wallet that is mid-sync is stopped under it; the loop then ends.
      await closeWallet();
      await running.catch(() => undefined);
      phase = "stopped";
    },
  };
}
