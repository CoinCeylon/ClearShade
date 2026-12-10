/**
 * @clearshade/midnight/registry: calling the financing registry (#29).
 *
 * This entry is given secrets (a member or admin secret, claim secrets) and loads the witnesses.
 * Only a bank node and the consortium's tooling import it; the platform imports
 * `@clearshade/midnight`, which can only read. The Midnight.js transport that proves and
 * submits is `@clearshade/midnight/midnight-js`; tests use `@clearshade/midnight/testing`.
 */
export {
  claimOwnedBy,
  deployRegistry,
  joinRegistry,
  memberLeafOf,
  type FinancingRegistryClient,
  type MidnightTx,
  type RegistryDeps,
  type RegistryIdentity,
} from "./registry.js";
export type { FinalTx, RegistryCall, RegistryCircuit, RegistryTransport } from "./transport.js";
