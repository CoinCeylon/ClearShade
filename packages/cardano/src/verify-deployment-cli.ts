import { parseArgs } from "node:util";

import {
  BlueprintError,
  DeploymentMismatchError,
  loadVerifiedDeployment,
  type VerifiedDeployment,
} from "./blueprint.js";

/*
 * pnpm --filter @clearshade/cardano verify-deployment --network preprod
 *
 * Checks deployments/<network>.json against contracts/cardano/plutus.json and ends with status 1
 * on any difference. CI runs it as the freeze check (#26): a validator changed after deployment
 * gives a different hash and fails here. `--blueprint` and `--deployment` name other files.
 * It reads two files and nothing else: no network, no keys.
 */

export type Output = { out: (line: string) => void; err: (line: string) => void };

const USAGE =
  "usage: verify-deployment --network preprod|devnet [--blueprint <plutus.json>] [--deployment <file.json>]";

function report(network: string, verified: VerifiedDeployment, output: Output): void {
  output.out(`deployments/${network}.json matches plutus.json`);
  for (const [name, script] of Object.entries(verified.scripts))
    output.out(`  ${name}: ${script.hash} at ${script.address}`);
  for (const name of verified.notDeployed) output.out(`  ${name}: in plutus.json, not deployed yet`);
}

/** Runs the check and gives the process's exit status: 0 on a match, 1 on a difference, 2 on bad use. */
export function verifyDeploymentCli(argv: string[], output: Output): number {
  let options: { network?: string; blueprint?: string; deployment?: string };
  try {
    options = parseArgs({
      // pnpm passes a lone "--" through when the script is run as `pnpm … verify-deployment -- --network …`.
      args: argv.filter((argument) => argument !== "--"),
      options: {
        network: { type: "string" },
        blueprint: { type: "string" },
        deployment: { type: "string" },
      },
    }).values;
  } catch {
    output.err(USAGE);
    return 2;
  }
  const { network } = options;
  if (network !== "preprod" && network !== "devnet") {
    output.err(USAGE);
    return 2;
  }
  try {
    const paths = {
      ...(options.blueprint === undefined ? {} : { blueprint: options.blueprint }),
      ...(options.deployment === undefined ? {} : { deployment: options.deployment }),
    };
    report(network, loadVerifiedDeployment(network, paths).verified, output);
    return 0;
  } catch (error) {
    if (error instanceof DeploymentMismatchError || error instanceof BlueprintError) {
      output.err(error.message);
      return 1;
    }
    throw error;
  }
}
