/** The AI check: document extraction and grounding (issue #41), rules engine and signed report (#42). */
export {
  AiCheckConfigError,
  aiCheckSettingsFromEnv,
  DEFAULT_MODEL_ID,
  MODEL_ENV,
  SERVER_SIDE_FALLBACK_ENV,
  type AiCheckSettings,
} from "./ai-check.config.js";
export {
  AiCheckRetry,
  MAX_PARALLEL_DOCUMENTS,
  MAX_PDF_BYTES,
  runAiCheck,
  type AiCheckDeps,
  type AiCheckJob,
  type AiCheckLogEntry,
  type AiCheckResult,
  type DocumentNote,
  type DocumentSource,
} from "./ai-check.job.js";
export { createAnthropicModelClient, type AnthropicClientOptions } from "./anthropic-client.js";
export { createGeminiModelClient, type GeminiClientOptions } from "./gemini-client.js";
export { CHECKER_SECRET_ENV, CheckerKey, CheckerKeyConfigError, loadCheckerKey } from "./checker-key.js";
export {
  checkCompletedEvent,
  CheckNotReady,
  completeCheck,
  type CompleteCheckDeps,
} from "./complete-check.js";
export {
  extractDocument,
  ModelCallError,
  type DocumentExtraction,
  type ModelAnswer,
  type ModelClient,
  type ModelRequest,
} from "./extract.js";
export {
  InMemoryExtractionCache,
  type CachedAnswer,
  type ExtractionCache,
  type ExtractionCacheKey,
} from "./extraction-cache.js";
export { readField } from "./field-read.js";
export { groundDocument, groundField, type GroundReason } from "./ground.js";
export { instructionsFor, PROMPT_VERSION, SYSTEM_PROMPT } from "./prompt.js";
export { decideOutcome } from "./outcome.js";
export { buildReport, REPORT_SCHEMA, signReport, type CheckInput, type SignedReport } from "./report.js";
export {
  createRuleContext,
  RULE_IDS,
  RULES,
  RULESET_VERSION,
  runRules,
  TitleFactsSchema,
  type FieldRead,
  type Rule,
  type RuleContext,
  type RuleId,
  type RuleResult,
  type TitleFacts,
  type Verdict,
} from "./rules/index.js";
export {
  buildSanctionsList,
  DEFAULT_MATCH_THRESHOLD,
  type SanctionsList,
  type SanctionsMatch,
} from "./sanctions/match.js";
export { r12, screenParties, SCREENED_PARTIES, type Screening } from "./sanctions/r12.js";
export {
  loadSanctionsList,
  parseSanctionsList,
  SANCTIONS_MANIFEST_ENV,
  SANCTIONS_THRESHOLD_ENV,
  sanctionsListFromEnv,
  SanctionsSnapshotError,
  snapshotStaleAlert,
  type SnapshotStaleAlert,
} from "./sanctions/snapshot.js";
export { kindOf, schemaFor, type FieldKind } from "./schemas.js";
export {
  CheckAlreadyCompleted,
  CheckDocumentRef,
  CheckNotFound,
  CheckStatusConflict,
  InMemoryCheckStore,
  type AiCheckStore,
  type CheckCompletedEvent,
  type CheckStore,
} from "./store.js";
export { readTextLayer, UnreadablePdf, type PageText, type TextLayer } from "./text-layer.js";
/* Text that is in a PDF's text layer and cannot be seen on the page (issue #60). */
export {
  checkedPage,
  InMemoryPageVisibilityCache,
  visibilityVersion,
  type PageCacheKey,
  type PageVisibilityCache,
} from "./page-cache.js";
export {
  analysePageVisibility,
  DEFAULT_VISIBILITY,
  readPageVisibility,
  VisibilityError,
  type InvisibleReason,
  type ItemVisibility,
  type PageVisibility,
  type VisibilityConfig,
} from "./visibility.js";
/* The check in PostgreSQL, its stored documents, and the job on a queue. */
export {
  PgCheckStore,
  type AppendCheckEvent,
  type CheckTransaction,
  type RunInTransaction,
} from "./pg/check-store.js";
export { StoredDocumentError, StoredDocumentSource, type SealedFiles } from "./pg/document-source.js";
export {
  PgExtractionCache,
  PgPageVisibilityCache,
  type RandomBytes,
  type SealingKey,
} from "./pg/sealed-cache.js";
export type { SqlClient, SqlRows } from "./pg/sql.js";
export { checkCompletedAppender, type AppendToFeed, type FeedEvent } from "./pg/check-event.js";
export { titleFactsFromDatabase, TitleFactsUnavailable, type TitleFactsProblem } from "./pg/title-facts.js";
export { drizzleTransactions, sqlChunks } from "./pg/transactions.js";
export {
  DOCUMENT_KEY_ENV,
  DOCUMENT_KEY_VERSION_ENV,
  DOCUMENT_STORE_ENV,
  documentKeyFromEnv,
  DocumentStorageConfigError,
  documentStoreFolderFromEnv,
  sealedFilesIn,
} from "./pg/storage-config.js";
export {
  aiCheckJobHandler,
  registerAiCheckJob,
  type AiCheckJobLog,
  type JobQueue,
  type QueuedJob,
  type RetryOptions,
} from "./register.js";
export { aiCheckDeps, isAiCheckConfigError, MODEL_API_KEY_ENV, type AiCheckWorkerPorts } from "./start.js";
