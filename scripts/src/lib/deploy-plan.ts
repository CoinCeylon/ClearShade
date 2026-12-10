import {
  AIKEN_VERSION,
  applyScript,
  bytes,
  outputReference,
  scriptAddress,
  TRACE_LEVEL,
  type AppliedScript,
  type Blueprint,
  type Deployment,
  type OutRef,
} from "@clearshade/cardano";

import type { Network } from "./env.js";

/*
 * The pure part of the deploy: which scripts the blueprint gives for the recorded parameters, and
 * whether what is recorded still matches them. Nothing here touches the chain.
 */

export const TITLES = {
  alwaysFail: "always_fail.always_fail.spend",
  registry: "registry.registry.mint",
  deposit: "deposit.deposit.mint",
} as const;

export const FREEZE_MESSAGE = "validator changed since deployment; see the freeze rule in #26";

export class FrozenValidatorError extends Error {
  override name = "FrozenValidatorError";
  constructor(component: string) {
    super(`${component}: ${FREEZE_MESSAGE}`);
  }
}

export const alwaysFailScript = (blueprint: Blueprint): AppliedScript =>
  applyScript(blueprint, TITLES.alwaysFail);

export const registryScript = (blueprint: Blueprint, seed: OutRef): AppliedScript =>
  applyScript(blueprint, TITLES.registry, [outputReference(seed.txHash, seed.outputIndex)]);

export const depositScript = (blueprint: Blueprint, registryPolicy: string): AppliedScript =>
  applyScript(blueprint, TITLES.deposit, [bytes(registryPolicy)]);

/** The components `--only` can limit a run to. */
export type Component = "registry" | "deposit";

/** Why `--only title` is refused: the validator is built, but its deployment is the work of #26. */
export const TITLE_NOT_DEPLOYED_HERE =
  "the title validator is in plutus.json, but this script does not deploy it yet: #26 adds that step";

/**
 * The value of `--only`: one component, or undefined for every component. A name the script does
 * not know is refused, and so is `title`.
 */
export function parseOnly(only: string | undefined): Component | undefined {
  if (only === undefined) return undefined;
  if (only === "registry" || only === "deposit") return only;
  if (only === "title") throw new Error(TITLE_NOT_DEPLOYED_HERE);
  throw new Error("--only must be registry, deposit or title");
}

/** A deployment file with nothing deployed yet but the reference-script lock address. */
export function emptyDeployment(network: Network, blueprint: Blueprint): Deployment {
  const alwaysFail = alwaysFailScript(blueprint);
  return {
    network,
    networkId: 0,
    aiken: AIKEN_VERSION,
    traceLevel: TRACE_LEVEL,
    alwaysFail: { scriptHash: alwaysFail.hash, address: scriptAddress(alwaysFail.code, 0) },
    registry: null,
    deposit: null,
    title: null,
  };
}

/**
 * Stops with the freeze message if any recorded component no longer matches the blueprint, given
 * the parameters recorded with it. Returns the scripts, so the caller need not apply them again.
 */
export function checkFrozen(deployment: Deployment, blueprint: Blueprint, network: Network) {
  if (deployment.network !== network || deployment.networkId !== 0)
    throw new Error(`the deployment file is for ${deployment.network}, not ${network}`);
  if (deployment.traceLevel !== TRACE_LEVEL || deployment.aiken !== AIKEN_VERSION)
    throw new FrozenValidatorError("build settings");

  const alwaysFail = alwaysFailScript(blueprint);
  if (alwaysFail.hash !== deployment.alwaysFail.scriptHash) throw new FrozenValidatorError("always_fail");

  let registry: AppliedScript | null = null;
  if (deployment.registry) {
    registry = registryScript(blueprint, deployment.registry.seed);
    if (
      registry.hash !== deployment.registry.policyId ||
      registry.blueprintHash !== deployment.registry.blueprintHash
    )
      throw new FrozenValidatorError("registry");
  }

  let deposit: AppliedScript | null = null;
  if (deployment.deposit) {
    if (!deployment.registry || deployment.deposit.params[0] !== deployment.registry.policyId)
      throw new Error("deposit is recorded with a registry policy ID that is not the recorded registry's");
    deposit = depositScript(blueprint, deployment.deposit.params[0]);
    if (
      deposit.hash !== deployment.deposit.policyId ||
      deposit.blueprintHash !== deployment.deposit.blueprintHash
    )
      throw new FrozenValidatorError("deposit");
  }

  return { alwaysFail, registry, deposit };
}
