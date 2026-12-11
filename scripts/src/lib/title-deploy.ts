import {
  DeploymentMismatchError,
  parseDeployment,
  parseTitleDeployment,
  scriptAddress,
  verifyDeployment,
  type AppliedScript,
  type Blueprint,
  type Deployment,
  type TitleDeployment,
} from "@clearshade/cardano";

import { ada, isPureAda, lovelaceOf, txLink } from "./chain.js";
import { FrozenValidatorError, titleScript } from "./deploy-plan.js";
import { NETWORKS } from "./env.js";
import {
  publishReferenceScript,
  referenceScriptLive,
  referenceScriptLovelace,
  type Publishing,
} from "./reference-script.js";

/*
 * The `title` step of `pnpm deploy:cardano` (#26).
 *
 * The title script takes two parameters, the registry policy ID and the tUSD-D policy ID, both
 * read from the network's deployment file. Its hash is the policy ID of every title and its
 * enterprise address is where every title lives, so deploying it a second time with another hash
 * strands every title minted under the first. The step therefore deploys once, refuses to run
 * again, and replaces a recorded deployment only under a flag whose name says what that does.
 *
 * `planTitleDeploy` holds every refusal and touches nothing. `deployTitle` builds one
 * transaction, waits for it and writes the `title` section.
 */

/** The flag that allows a recorded title deployment to be replaced. */
export const REDEPLOY_FLAG = "redeploy-and-strand-every-title";

/**
 * Whether this run may replace a recorded title: only when the flag is given, and the flag is
 * taken with `--only title` and nothing else.
 */
export function redeployRequested(only: string | undefined, flag: boolean | undefined): boolean {
  if (flag !== true) return false;
  if (only !== "title") throw new Error(`--${REDEPLOY_FLAG} is for --only title and nothing else`);
  return true;
}

/** ADA the deployer must hold beyond what the reference-script output locks, for the fee and the change. */
const FEE_AND_CHANGE = 5_000_000n;

/** The step refused to run. Nothing was built, signed or submitted. */
export class TitleDeployRefusal extends Error {
  override name = "TitleDeployRefusal";
}

export type TitlePlan = {
  script: AppliedScript;
  /** The two parameters in the blueprint's order: registry policy ID, tUSD-D policy ID. */
  params: [string, string];
  /** The title script's enterprise address. */
  address: string;
  /** The recorded deployment this one replaces, when the redeploy flag allowed it. */
  replaces: TitleDeployment | null;
};

/** The recorded `title` section, or null. A section in another shape is refused. */
function recordedTitle(deployment: Deployment): TitleDeployment | null {
  if (deployment.title === null) return null;
  const parsed = parseTitleDeploymentSafely(deployment.title);
  if (!parsed)
    throw new TitleDeployRefusal(
      "the deployment file records a title section in a shape this script does not write; " +
        "it was edited by hand or written by another version. Nothing is deployed over it.",
    );
  return parsed;
}

function parseTitleDeploymentSafely(section: unknown): TitleDeployment | null {
  try {
    return parseTitleDeployment(section);
  } catch {
    return null;
  }
}

/**
 * Everything that must hold before a title transaction is built. Throws `TitleDeployRefusal`
 * with the reason; gives the script to publish and what to record otherwise.
 *
 * Refused: a network other than Preprod or the devnet; a deployment file for another network;
 * no recorded registry or deposit (they are the parameters); recorded validators or build
 * settings that no longer match plutus.json, for example a blueprint built at another trace
 * level than the one recorded; a title that is already recorded, unless `redeploy` is set and
 * plutus.json now gives another title script; `redeploy` with nothing to replace.
 */
export function planTitleDeploy(input: {
  network: string;
  deployment: Deployment;
  blueprint: Blueprint;
  redeploy: boolean;
}): TitlePlan {
  const { network, deployment, blueprint, redeploy } = input;
  if (!(NETWORKS as readonly string[]).includes(network))
    throw new TitleDeployRefusal(
      `title is deployed to ${NETWORKS.join(" or ")} only (test networks), not to "${network}"`,
    );
  if (deployment.network !== network)
    throw new TitleDeployRefusal(`the deployment file is for ${deployment.network}, not ${network}`);

  const { registry, deposit } = deployment;
  if (!registry || !deposit)
    throw new TitleDeployRefusal(
      `title takes the registry policy ID and the tUSD-D policy ID as parameters, and ${
        registry ? "deposit is" : deposit ? "registry is" : "neither is"
      } recorded in deployments/${network}.json: deploy registry and deposit first`,
    );

  // What is already deployed must still be what plutus.json gives at the recorded build settings.
  // The title section is left out of this comparison: it is looked at on its own below.
  try {
    verifyDeployment(blueprint, { ...deployment, title: null });
  } catch (error) {
    if (!(error instanceof DeploymentMismatchError)) throw error;
    throw new TitleDeployRefusal(
      `${error.message}\n` +
        `title is not deployed on top of this: it would be built from a blueprint that is not the one registry and deposit were deployed from (recorded: Aiken ${deployment.aiken}, trace level ${deployment.traceLevel}).`,
    );
  }

  const script = titleScript(blueprint, registry.policyId, deposit.policyId);
  const plan: TitlePlan = {
    script,
    params: [registry.policyId, deposit.policyId],
    address: scriptAddress(script.code, 0),
    replaces: null,
  };

  const recorded = recordedTitle(deployment);
  if (!recorded) {
    if (redeploy)
      throw new TitleDeployRefusal(
        `--${REDEPLOY_FLAG} was given, but no title deployment is recorded: there is nothing to replace. Run without the flag.`,
      );
    return plan;
  }

  const unchanged = recorded.policyId === script.hash && recorded.scriptHash === script.hash;
  if (!redeploy)
    throw new TitleDeployRefusal(
      unchanged
        ? `title is already deployed (policy ID ${recorded.policyId}) and nothing is deployed twice. ` +
            "A run without --only checks that its reference script is still on the chain."
        : `title is already deployed with policy ID ${recorded.policyId}, and plutus.json now gives another title script (${script.hash}). ` +
            "A second deployment has a new policy ID and a new address, which strands every title minted under the recorded one. " +
            `It needs the whole team's agreement (the freeze rule, #26); then run again with --${REDEPLOY_FLAG}.`,
    );
  if (unchanged)
    throw new TitleDeployRefusal(
      `--${REDEPLOY_FLAG} was given, but the recorded title (policy ID ${recorded.policyId}) is still what plutus.json gives: there is nothing to redeploy.`,
    );
  return { ...plan, replaces: recorded };
}

/**
 * Stops with the freeze message when a title deployment is recorded and plutus.json no longer
 * gives its script for the recorded parameters. Nothing recorded is fine.
 */
export function assertTitleFrozen(deployment: Deployment, blueprint: Blueprint): void {
  if (deployment.title === null) return;
  const recorded = parseTitleDeploymentSafely(deployment.title);
  if (!recorded || !deployment.registry || !deployment.deposit) throw new FrozenValidatorError("title");
  if (
    recorded.params[0] !== deployment.registry.policyId ||
    recorded.params[1] !== deployment.deposit.policyId
  )
    throw new FrozenValidatorError("title");
  const script = titleScript(blueprint, recorded.params[0], recorded.params[1]);
  if (
    script.hash !== recorded.policyId ||
    script.hash !== recorded.scriptHash ||
    script.blueprintHash !== recorded.blueprintHash ||
    scriptAddress(script.code, 0) !== recorded.address
  )
    throw new FrozenValidatorError("title");
}

export type TitleDeploying = Publishing & {
  deployment: Deployment;
  blueprint: Blueprint;
  /** True only when `--redeploy-and-strand-every-title` was given. */
  redeploy: boolean;
  /** Writes the deployment file. Called once, after the transaction is in a block. */
  save: (deployment: Deployment) => void;
};

/**
 * Deploys the title validator: publishes its reference script at the always_fail address in one
 * transaction, waits until that transaction is in a block, and only then records the `title`
 * section. Gives the deployment as written.
 *
 * If the wait ends without a block, nothing is recorded. The transaction may still land: its
 * hash is in the log, and the output it made is the title's reference script. Running the step
 * again publishes the same script again; only the locked tADA of the first output is lost.
 */
export async function deployTitle(deploying: TitleDeploying): Promise<Deployment> {
  const { network, chain, deployer, deployment, blueprint, log } = deploying;
  const plan = planTitleDeploy({ network, deployment, blueprint, redeploy: deploying.redeploy });

  log("title:");
  log(`  parameters: registry policy ID ${plan.params[0]}, tUSD-D policy ID ${plan.params[1]}`);
  log(`  policy ID ${plan.script.hash}`);
  log(`  address   ${plan.address}`);
  if (plan.replaces)
    log(
      `  REPLACES the recorded title (policy ID ${plan.replaces.policyId}): titles minted under it stay at ${plan.replaces.address} and are no longer served`,
    );

  // A clear message before anything is built: the builder's own is about UTxO selection.
  const needed = (await referenceScriptLovelace(chain, plan.script)) + FEE_AND_CHANGE;
  const held = (await deployer.wallet.getUtxos())
    .filter(isPureAda)
    .reduce((sum, utxo) => sum + lovelaceOf(utxo), 0n);
  if (held < needed)
    throw new TitleDeployRefusal(
      `the deployer holds ${ada(held)} in plain ADA and needs at least ${ada(needed)} to lock the reference script and pay the fee; fund it first, ` +
        "or check that the chain can be read (Mesh reports a failed read as no UTxOs)",
    );

  const referenceScript = await publishReferenceScript(deploying, plan.script);

  const title: TitleDeployment = {
    params: plan.params,
    scriptHash: plan.script.hash,
    policyId: plan.script.hash,
    address: plan.address,
    blueprintHash: plan.script.blueprintHash,
    referenceScript,
  };
  const updated = parseDeployment({ ...deployment, title });
  // What is written is what every service checks at start-up: it is checked here first.
  verifyDeployment(blueprint, updated);
  deploying.save(updated);
  log(`  confirmed and recorded: ${txLink(network, referenceScript.txHash)}`);
  return updated;
}

/**
 * For a run that does not deploy the title: says whether it is deployed, and when it is, checks
 * that its reference script is still on the chain.
 */
export async function reportTitle(
  reporting: Pick<Publishing, "network" | "chain" | "alwaysFailAddress" | "log"> & { deployment: Deployment },
): Promise<void> {
  const { network, chain, deployment, log } = reporting;
  const recorded = deployment.title === null ? null : parseTitleDeploymentSafely(deployment.title);
  if (!recorded) {
    log(`title:    not deployed. It is deployed on its own, with --only title (#26).`);
    return;
  }
  if (!(await referenceScriptLive(chain, reporting.alwaysFailAddress, recorded.referenceScript)))
    throw new Error("title: its reference-script output is not on the chain, or the chain could not be read");
  log(`title:    already deployed. Reference script ${txLink(network, recorded.referenceScript.txHash)}`);
}
