/*
 * The entry point of one bank's node: load the configuration and the secret files, start the
 * Midnight wallet in the background, build the app, listen, and close cleanly.
 *
 *   node --env-file=.env.bank-a dist/server.js        (pnpm --filter @clearshade/bank-node dev:a)
 *
 * A configuration error names the variables at fault and a secrets error names the files, never
 * a value; both exit 1 before anything listens.
 *
 * On SIGINT or SIGTERM the server stops accepting connections, lets requests in flight finish,
 * stops the saga, saves and stops the wallet, ends the database pool and exits 0. If that takes
 * more than 10 seconds it exits 1.
 */
import { indexerLedgerSource } from "@clearshade/midnight";
import { minimumDust } from "@clearshade/midnight/wallet";

import { buildApp } from "./app.js";
import { createAudit } from "./audit.js";
import { httpCoreBanking } from "./core-banking.js";
import type { ConsoleDeps } from "./console/context.js";
import { tick } from "./console/flow.js";
import { loadPeers } from "./console/peers.js";
import { createDb, createPool } from "./db/client.js";
import { createReadinessChecks } from "./health.js";
import { createKeyManager } from "./keys/key-manager.js";
import { startMidnight } from "./midnight/client.js";
import { sdkWalletOpener } from "./midnight/sdk.js";
import { createPlatformClient } from "./platform/client.js";
import { startReconcileJob, type ReconcileJob } from "./reconcile/job.js";
import { cardanoWiring, createSaga, readCardanoDeployment } from "./saga/wire.js";
import { readSecretFile, SecretsError } from "./secrets.js";
import { prepare, startFailureMessage } from "./start.js";

const SHUTDOWN_TIMEOUT_MS = 10_000;
/** How often the node looks at the transactions it signed outside the saga. */
const TICK_MS = 15_000;

type Fields = Record<string, unknown>;
type Logger = {
  info(fields: Fields, message: string): void;
  warn(fields: Fields, message: string): void;
  error(fields: Fields, message: string): void;
};

async function main(): Promise<void> {
  const { config, scrubber, secrets, contractAddress } = prepare();
  const peers = config.PEER_SECRETS_FILE ? loadPeers(config.PEER_SECRETS_FILE, scrubber) : [];
  const loanSystemKey = config.LOAN_SYSTEM_API_KEY_FILE
    ? readSecretFile(config.LOAN_SYSTEM_API_KEY_FILE, "the loan system's API key", scrubber, {
        minLength: 32,
      })
    : undefined;
  // The bank's own core banking system (#44): its address and its token, or neither.
  if ((config.CORE_BANKING_URL === undefined) !== (config.CORE_BANKING_TOKEN_FILE === undefined))
    throw new SecretsError(["CORE_BANKING_URL and CORE_BANKING_TOKEN_FILE are set together, or not at all."]);
  const coreBanking =
    config.CORE_BANKING_URL !== undefined && config.CORE_BANKING_TOKEN_FILE !== undefined
      ? httpCoreBanking({
          baseUrl: config.CORE_BANKING_URL,
          token: readSecretFile(config.CORE_BANKING_TOKEN_FILE, "the core banking system's token", scrubber, {
            minLength: 24,
          }),
        })
      : undefined;

  // The wallet and the saga log through the app, which is built after them: until it is, a
  // line is dropped rather than written anywhere else.
  const sink: { logger?: Logger } = {};
  const log: Logger = {
    info: (fields, message) => sink.logger?.info(fields, message),
    warn: (fields, message) => sink.logger?.warn(fields, message),
    error: (fields, message) => sink.logger?.error(fields, message),
  };

  const pool = createPool({
    connectionString: config.DATABASE_URL,
    onIdleError: (code) => log.warn({ code }, "idle database connection failed"),
  });
  const db = createDb(pool);
  const audit = createAudit(db, scrubber);
  const keys = createKeyManager({ bankId: config.BANK_ID, secrets, db, audit });
  const platform = createPlatformClient({
    baseUrl: config.PLATFORM_API_URL,
    apiKey: secrets.reveal().platformApiKey,
  });

  const midnight = startMidnight({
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
    log,
  });

  // The financing saga (#31): recovery from both chains, then the loop. It reads Cardano through
  // Koios and never through the platform; it registers and releases claims through the wallet
  // above, and waits while that wallet is still syncing.
  const cardano = cardanoWiring({
    deployment: readCardanoDeployment(config.CARDANO_DEPLOYMENT),
    koiosUrl: config.KOIOS_URL,
    koiosApiToken: config.KOIOS_API_TOKEN,
    feeSponsorAddress: config.FEE_SPONSOR_ADDRESS,
    explorerTxUrl: config.console.explorers.cardanoTx,
  });
  const saga = createSaga({
    db,
    audit,
    scrubber,
    keys,
    platform,
    chain: cardano.chain,
    midnight: {
      reader: midnight.reader,
      registry: () => midnight.registry(),
      releaser: () => midnight.registry(),
      maxClaimLife: async () => (await midnight.reader.readRegistry()).maxClaimLife,
    },
    cardano: cardano.settings,
    checkerPublicKey: config.CHECKER_PUBLIC_KEY,
    enforceRounding: config.ENFORCE_ROUNDING,
    log,
    // Left out, a disbursement is logged and nothing is told to any system.
    ...(coreBanking === undefined ? {} : { coreBanking }),
  });

  // What the console's routes work with (#39).
  const consoleDeps: ConsoleDeps = {
    bankId: config.BANK_ID,
    saga: saga.deps,
    runner: saga.runner,
    keys,
    platform,
    peers,
    feedReachable: () => saga.runner.feedReachable(),
    demoMode: config.DEMO_MODE,
    webOrigin: config.WEB_ORIGIN,
    loanSystemKey,
    deposit: cardano.deposit,
    // Renewal (#27): the registry client's own call. It throws while the wallet is still syncing,
    // and the job then raises its alert and tries again on its next run.
    reconcile: { renewClaim: (input) => midnight.registry().renewClaim(input) },
  };

  let ticking: Promise<unknown> = Promise.resolve();
  // Reconciliation (#40): every ten minutes, and soon after an event in the platform's feed that
  // the saga does not act on itself, such as a sale that repaid a loan.
  const reconcile: ReconcileJob = startReconcileJob({ console: consoleDeps, ...consoleDeps.reconcile });
  saga.deps.onEvent = () => reconcile.kick();
  const timers: NodeJS.Timeout[] = [];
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
      wallet: () => midnight.status(),
    },
    midnight,
    saga: {
      stop: async () => {
        for (const timer of timers) clearInterval(timer);
        await ticking.catch(() => undefined);
        await reconcile.stop();
        await saga.stop();
      },
    },
    console: consoleDeps,
  });
  sink.logger = {
    info: (fields, message) => app.log.info(fields, message),
    warn: (fields, message) => app.log.warn(fields, message),
    error: (fields, message) => app.log.error(fields, message),
  };
  if (cardano.settings === null) log.warn({}, "this node does not pledge titles yet: claim-only loans only");

  saga.start();
  // Follows the transactions the node signed for listings, releases and enforcement.
  timers.push(
    setInterval(() => {
      ticking = ticking
        .then(() => tick(consoleDeps))
        .then((followed) => {
          // A transaction of this node has landed or lapsed: the books may need to follow.
          if (followed.changed > 0) reconcile.kick();
        })
        .catch((error: unknown) => {
          log.warn(
            { reason: error instanceof Error ? error.name : "error" },
            "signed transactions could not be followed",
          );
        });
    }, TICK_MS),
  );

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
