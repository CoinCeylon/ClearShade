/**
 * @clearshade/financing-registry: the compiled financing_registry contract (DESIGN §6), its
 * witnesses, its constants and its error codes. The compiled module is the committed output in
 * `managed/financing_registry/`, so this package builds and tests where the Compact compiler
 * does not run.
 */
export const packageName = "@clearshade/financing-registry";

export {
  Contract,
  ledger,
  pureCircuits,
  type Claim,
  type ImpureCircuits,
  type Ledger,
  type PureCircuits,
  type Witnesses,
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
export { MANAGED_DIR } from "./managed-dir.js";
export {
  WITNESS_ERRORS,
  createRegistryPrivateState,
  toHex,
  withClaimSecret,
  withoutClaimSecret,
  witnesses,
  type RegistryPrivateState,
  type WitnessContext,
} from "./witnesses.js";
