/**
 * @clearshade/bank-node: the service each bank runs for itself, with its own database, its own
 * keys and its own Midnight wallet. `server.ts` is the entry point; this file is what tests and
 * later parts (the saga, the console API) import.
 */
export const packageName = "@clearshade/bank-node";

export { buildApp, type App, type AppDeps } from "./app.js";
export { createAudit, type Audit, type AuditEntry } from "./audit.js";
export { BANK_IDS, ConfigError, CONFIG_VARIABLES, loadConfig, type BankId, type Config } from "./config.js";
export { createDb, createPool, migrate, type Db, type Tx } from "./db/client.js";
export * as schema from "./db/schema.js";
export { createReadinessChecks, type Readiness } from "./health.js";
export {
  createKeyManager,
  type AllocatedKey,
  type KeyManager,
  type OneTimeKeyUse,
} from "./keys/key-manager.js";
export {
  MidnightNotReady,
  startMidnight,
  type MidnightService,
  type MidnightStatus,
  type WalletOpener,
} from "./midnight/client.js";
export {
  createPlatformClient,
  NotBuiltYet,
  PlatformProblem,
  PlatformUnavailable,
  type PlatformClient,
} from "./platform/client.js";
export { createReleaseGuard, ReleaseRefused, type ReleaseGuard } from "./policy/release-guard.js";
export {
  checkPledgeTx,
  REFUSALS,
  type PledgeExpectation,
  type PolicyVerdict,
} from "./policy/signing-policy.js";
export { recover } from "./saga/recovery.js";
export { createSagaRunner, type SagaRunner } from "./saga/runner.js";
export { openCase, type LoanSystemCase } from "./saga/steps/01-intake.js";
export { ApprovalRefused, approveLoan, type LoanApproval } from "./saga/steps/04-approval.js";
export type { Saga, SagaData, SagaDeps, SagaState } from "./saga/types.js";
export { createSaga } from "./saga/wire.js";
export { createScrubber, type Scrubber } from "./scrubber.js";
export { loadSecrets, Secrets, SecretsError, SECRET_FILES } from "./secrets.js";
