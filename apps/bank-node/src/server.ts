/*
 * The entry point of one bank's node: load the configuration and the secret files, build the
 * app, start the Midnight wallet in the background, listen, and close cleanly.
 *
 *   node --env-file=.env.bank-a dist/server.js        (pnpm --filter @clearshade/bank-node dev:a)
 *
 * A configuration error names the variables at fault and a secrets error names the files, never
 * a value; both exit 1 before anything listens.
 *
 * On SIGINT or SIGTERM the server stops accepting connections, lets requests in flight finish,
 * saves and stops the wallet, ends the database pool and exits 0. If that takes more than 10
 * seconds it exits 1.
 */
import { indexerLedgerSource } from "@clearshade/midnight";
import { minimumDust } from "@clearshade/midnight/wallet";

import { buildApp } from "./app.js";
import { createAudit } from "./audit.js";
import { createDb, createPool } from "./db/client.js";
import { createReadinessChecks } from "./health.js";
import { createKeyManager } from "./keys/key-manager.js";
import { startMidnight, type MidnightService } from "./midnight/client.js";
import { sdkWalletOpener } from "./midnight/sdk.js";
import { createPlatformClient } from "./platform/client.js";
import { cardanoWiring, createSaga, readCardanoDeployment } from "./saga/wire.js";
import { prepare, startFailureMessage } from "./start.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  const { config, scrubber, secrets, contractAddress } = prepare();

  const pool = createPool({
    connectionString: config.DATABASE_URL,
    onIdleError: (code) => app.log.warn({ code }, "idle database connection failed"),
  });
  const db = createDb(pool);
  const audit = createAudit(db, scrubber);
  const keys = createKeyManager({ bankId: config.BANK_ID, secrets, db, audit });

  // Filled in below: the app is built first, because the wallet and the saga log through it.
  const midnight: { service?: MidnightService } = {};
  const saga: { loop?: ReturnType<typeof createSaga> } = {};
  const app = await buildApp(config, {
    pool,
    db,
    scrubber,
    audit,
    readiness: {
      checks: createReadinessChecks(
        {
          platformApiUrl: config.PLATFORM_API_URL,
          koiosUrl: config.KOIOS_URL,
          koiosApiToken: config.KOIOS_API_TOKEN,
          proofServerUrl: config.midnight.proofServer,
          midnightIndexerUrl: config.midnight.indexer,
        },
        pool,
      ),
      wallet: () =>
        midnight.service
          ? midnight.service.status()
          : Promise.resolve({ phase: "opening", synced: false, dust: null, lowDust: false, member: null }),
    },
    midnight: { stop: async () => midnight.service?.stop() },
    saga: { stop: async () => saga.loop?.stop() },
  });

  midnight.service = startMidnight({
    config: config.midnight,
    contractAddress,
    keys,
    open: sdkWalletOpener({
      directory: config.PRIVATE_STATE_DIR,
      password: () => secrets.reveal().privateStatePassword,
    }),
    source: indexerLedgerSource(config.midnight),
    stateDir: config.WALLET_STATE_DIR,
    minimumDust: minimumDust({ MIDNIGHT_MIN_DUST: String(config.MIDNIGHT_MIN_DUST) }),
    log: {
      info: (fields, message) => app.log.info(fields, message),
      warn: (fields, message) => app.log.warn(fields, message),
    },
  });

  // The financing saga (#31): recovery from both chains, then the loop. It reads Cardano through
  // Koios and never through the platform; it registers and releases claims through the wallet
  // above, and waits while that wallet is still syncing.
  const service = midnight.service;
  const log = {
    info: (fields: Record<string, unknown>, message: string) => app.log.info(fields, message),
    warn: (fields: Record<string, unknown>, message: string) => app.log.warn(fields, message),
    error: (fields: Record<string, unknown>, message: string) => app.log.error(fields, message),
  };
  const cardano = cardanoWiring({
    deployment: readCardanoDeployment(config.CARDANO_DEPLOYMENT),
    koiosUrl: config.KOIOS_URL,
    koiosApiToken: config.KOIOS_API_TOKEN,
    feeSponsorAddress: config.FEE_SPONSOR_ADDRESS,
    explorerTxUrl: config.console.explorers.cardanoTx,
  });
  if (cardano.settings === null) log.warn({}, "this node does not pledge titles yet: claim-only loans only");
  saga.loop = createSaga({
    db,
    audit,
    scrubber,
    keys,
    platform: createPlatformClient({
      baseUrl: config.PLATFORM_API_URL,
      apiKey: secrets.reveal().platformApiKey,
    }),
    chain: cardano.chain,
    midnight: {
      reader: service.reader,
      registry: () => service.registry(),
      releaser: () => service.registry(),
      maxClaimLife: async () => (await service.reader.readRegistry()).maxClaimLife,
    },
    cardano: cardano.settings,
    checkerPublicKey: config.CHECKER_PUBLIC_KEY,
    enforceRounding: config.ENFORCE_ROUNDING,
    log,
  });
  saga.loop.start();

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, "shutting down");
    setTimeout(() => {
      app.log.error("shutdown took too long; exiting");
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    app.close().then(
      () => process.exit(0),
      (error: unknown) => {
        app.log.error({ err: error }, "shutdown failed");
        process.exit(1);
      },
    );
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((error: unknown) => {
  process.stderr.write(`${startFailureMessage(error)}\n`);
  process.exit(1);
});
