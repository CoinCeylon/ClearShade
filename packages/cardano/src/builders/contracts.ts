import { DEPOSIT_ASSET_NAME, REGISTRY_ASSET_NAME } from "../assets.js";
import { BlueprintError, verifyDeployment, type Blueprint } from "../blueprint.js";
import { OutRefSchema, type Deployment } from "../deployment.js";
import type { DeployedContracts } from "./types.js";

/**
 * The validators the builders use, from a deployment file checked against plutus.json. Every
 * hash and address is the one worked out from the blueprint (`verifyDeployment`, which throws
 * `DeploymentMismatchError` on any difference); only the reference-script output of the title is
 * taken from the file, since only the chain knows it.
 * @throws BlueprintError when the registry, tUSD-D or the title validator is not deployed yet
 */
export function deployedContracts(blueprint: Blueprint, deployment: Deployment): DeployedContracts {
  const { scripts } = verifyDeployment(blueprint, deployment);
  const { registry, deposit, title } = scripts;
  const missing = Object.entries({ registry, deposit, title }).flatMap(([name, script]) =>
    script ? [] : [name],
  );
  if (!registry || !deposit || !title)
    throw new BlueprintError(
      `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} not deployed on ${deployment.network} yet: deployments/${deployment.network}.json records none`,
    );
  const referenceScript = OutRefSchema.safeParse(deployment.title?.referenceScript);
  if (!referenceScript.success)
    throw new BlueprintError(
      `deployments/${deployment.network}.json records no reference-script output for title`,
    );
  const depositReference = OutRefSchema.safeParse(deployment.deposit?.referenceScript);
  if (!depositReference.success)
    throw new BlueprintError(
      `deployments/${deployment.network}.json records no reference-script output for deposit`,
    );
  return {
    network: deployment.network,
    networkId: deployment.networkId,
    registry: { policyId: registry.hash, assetName: REGISTRY_ASSET_NAME, address: registry.address },
    deposit: {
      policyId: deposit.hash,
      assetName: DEPOSIT_ASSET_NAME,
      referenceScript: depositReference.data,
      scriptSize: deposit.code.length / 2,
    },
    title: {
      policyId: title.hash,
      address: title.address,
      referenceScript: referenceScript.data,
      // `code` is the script as a transaction carries it, in hexadecimal.
      scriptSize: title.code.length / 2,
    },
  };
}
