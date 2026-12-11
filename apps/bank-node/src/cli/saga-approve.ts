/*
 * pnpm --filter @clearshade/bank-node saga:approve <requestId> --amount <n> --tenor-days <n> --bank a
 *
 * Approves the loan of a financing case that waits at step 4, before the console exists (#39
 * does the same from the officer's screen). Optional: --currency (USD), --client-ref,
 * --method claim_and_pledge | claim_only (claim_and_pledge).
 *
 * It reads the latest block time and the registry's cap from the Midnight indexer, stores the
 * loan, and sends the saga on; the running node does the rest.
 */
import { createClaimsReader, indexerLedgerSource } from "@clearshade/midnight";
import { eq } from "drizzle-orm";

import { createAudit } from "../audit.js";
import { createDb, createPool } from "../db/client.js";
import { sagas } from "../db/schema.js";
import { ApprovalRefused, approveLoan, type LoanApproval } from "../saga/steps/04-approval.js";
import { cardanoWiring, readCardanoDeployment } from "../saga/wire.js";
import { prepare, startFailureMessage } from "../start.js";
import { bankEnv, option, run, UsageError } from "./env.js";

export type ApproveArgs = { requestId: string; approval: LoanApproval };

/** Reads the command's arguments. Throws `UsageError` with what is missing. */
export function parseApproveArgs(argv: readonly string[]): ApproveArgs {
  const [requestId] = argv;
  if (requestId === undefined || requestId.startsWith("--"))
    throw new UsageError("the first argument is the request ID");
  const amount = option(argv, "amount");
  const tenorDays = option(argv, "tenor-days");
  if (amount === undefined || tenorDays === undefined)
    throw new UsageError("--amount and --tenor-days are needed");
  if (!/^\d+$/.test(tenorDays)) throw new UsageError("--tenor-days is a whole number of days");
  const method = option(argv, "method") ?? "claim_and_pledge";
  if (method !== "claim_and_pledge" && method !== "claim_only")
    throw new UsageError("--method is claim_and_pledge or claim_only");
  return {
    requestId,
    approval: {
      amount,
      currency: option(argv, "currency") ?? "USD",
      tenorDays: Number(tenorDays),
      collateralMethod: method,
      clientRef: option(argv, "client-ref") ?? requestId,
    },
  };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const { requestId, approval } = parseApproveArgs(argv);
  const { config, scrubber, contractAddress } = prepare(bankEnv(argv));

  const pool = createPool({ connectionString: config.DATABASE_URL, max: 2 });
  try {
    const db = createDb(pool);
    const found = await db
      .select({ id: sagas.id })
      .from(sagas)
      .where(eq(sagas.financingRequestId, requestId));
    const [saga] = found;
    if (saga === undefined) throw new UsageError("no financing case has this request ID");

    const reader = createClaimsReader(indexerLedgerSource(config.midnight), contractAddress);
    const { settings } = cardanoWiring({
      deployment: readCardanoDeployment(config.CARDANO_DEPLOYMENT),
      koiosUrl: config.KOIOS_URL,
      koiosApiToken: config.KOIOS_API_TOKEN,
      feeSponsorAddress: config.FEE_SPONSOR_ADDRESS,
      explorerTxUrl: config.console.explorers.cardanoTx,
    });
    const { loanId } = await approveLoan(
      {
        db,
        audit: createAudit(db, scrubber),
        clock: Date.now,
        midnight: {
          reader,
          registry: () => {
            throw new Error("the approval command registers nothing");
          },
          maxClaimLife: async () => (await reader.readRegistry()).maxClaimLife,
        },
        cardano: settings,
        enforceRounding: config.ENFORCE_ROUNDING,
      },
      saga.id,
      approval,
      "cli",
    );
    process.stdout.write(`Approved. Loan ${loanId}; the node carries the case on from step 5.\n`);
  } finally {
    await pool.end();
  }
}

// Run only as a command, not when a test imports the argument parser.
if (process.argv[1]?.endsWith("saga-approve.ts") || process.argv[1]?.endsWith("saga-approve.js"))
  run(main, (error) =>
    error instanceof UsageError || error instanceof ApprovalRefused
      ? error.message
      : startFailureMessage(error),
  );
