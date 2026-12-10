/** The AI check's rules engine and signed report (issue #42). The extraction (#41) feeds it. */
export { CHECKER_SECRET_ENV, CheckerKey, CheckerKeyConfigError, loadCheckerKey } from "./checker-key.js";
export {
  checkCompletedEvent,
  CheckNotReady,
  completeCheck,
  type CompleteCheckDeps,
} from "./complete-check.js";
export { readField } from "./field-read.js";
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
export {
  CheckAlreadyCompleted,
  CheckNotFound,
  InMemoryCheckStore,
  type CheckCompletedEvent,
  type CheckStore,
} from "./store.js";
