/**
 * The part of @clearshade/financing-registry that holds no secret and needs none: the ledger
 * decoder, the public hashes, the constants and the error codes. A read-only caller (the claims
 * reader, the platform) imports this entry, and its module graph reaches neither the witnesses
 * nor the private state.
 */
export {
  ledger,
  pureCircuits,
  type Claim,
  type Ledger,
  type PureCircuits,
} from "../managed/financing_registry/contract/index.js";

export {
  BLOCK_TIME_UNIT,
  MAX_CLAIM_LIFE,
  MAX_MEMBERS,
  MEMBER_TREE_DEPTH,
  ONE_HOUR,
  toBlockTime,
} from "./constants.js";
export {
  ASSERTION_CODES,
  WITNESS_CODES,
  registryErrorCode,
  type AssertionMessage,
  type RegistryErrorCode,
} from "./errors.js";
export { toHex } from "./hex.js";
export { MANAGED_DIR } from "./managed-dir.js";
export { WITNESS_ERRORS } from "./witness-errors.js";
