/**
 * @clearshade/midnight: the read-only side of the financing registry (#29).
 *
 * This entry answers "is this shipment already financed?" from the indexer. It needs no wallet,
 * no proof server and no secret, and its module graph reaches neither the witnesses nor the
 * private state nor the wallet SDK: the platform may import it. Calling a circuit needs
 * `@clearshade/midnight/registry`, which only a bank node or the consortium's tooling imports.
 */
export const packageName = "@clearshade/midnight";

export {
  MIDNIGHT_NETWORKS,
  MidnightNetworkConfigSchema,
  explorerUrl,
  isPrivateHost,
  midnightConfig,
  midnightConfigFromEnv,
  midnightNetworkConfigSchema,
  parseMidnightNetwork,
  parseProofServerHosts,
  type MidnightEnv,
  type MidnightNetwork,
  type MidnightNetworkConfig,
} from "./config.js";
export {
  BACKOFF_ATTEMPTS,
  ON_CHAIN_ATTEMPTS,
  ClaimExists,
  ClaimExpired,
  ClaimNotFound,
  ExpiryBeyondCap,
  MidnightError,
  MidnightNetworkError,
  NotAMember,
  NotClaimOwner,
  ProofServerUnavailable,
  RegistryRefusal,
  RejectedOnChain,
  StaleMembershipRoot,
  StaleRegisteredAt,
  backoffDelay,
  toMidnightError,
  withRetry,
  type CauseSummary,
  type FailureContext,
  type MidnightErrorCode,
  type RetryOptions,
} from "./errors.js";
export { checkMidnight, type HealthOptions, type MidnightHealth, type Reachability } from "./health.js";
export { indexerLedgerSource, type Fetch, type IndexerOptions } from "./indexer.js";
export {
  blockTimeFromIndexer,
  createClaimsReader,
  isActive,
  type ClaimView,
  type ClaimsReader,
  type LedgerSource,
  type RegistryInfo,
  type RegistrySnapshot,
  type ShipmentCheck,
} from "./reader.js";

// The contract's public constants and hashes, so a reader needs no second import.
export {
  BLOCK_TIME_UNIT,
  MAX_CLAIM_LIFE,
  ONE_HOUR,
  toBlockTime,
  type RegistryErrorCode,
} from "@clearshade/financing-registry/public";
