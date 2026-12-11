/*
 * The deployment records a bank node reads at start-up: where the financing registry is
 * (MIDNIGHT_DEPLOYMENT, written by `pnpm deploy:midnight`) and that the Cardano record exists
 * (CARDANO_DEPLOYMENT; #31 reads its script hashes for the signing policy).
 */
import { readFileSync } from "node:fs";

import { z } from "zod";

/** Only what this node needs; the record has more (scripts/src/lib/registry-files.ts). */
const MidnightDeployment = z.looseObject({
  network: z.enum(["undeployed", "preview"]),
  contractAddress: z.string().min(1),
});

export class DeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeploymentError";
  }
}

function readJson(path: string, variable: string): unknown {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new DeploymentError(
      `${variable} names a file that cannot be read. Deploy first, or correct the path.`,
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new DeploymentError(`${variable} names a file that is not JSON.`);
  }
}

/** The registry's address, checked to be a deployment on the network the node is set to. */
export function readMidnightDeployment(path: string, network: "undeployed" | "preview"): string {
  const parsed = MidnightDeployment.safeParse(readJson(path, "MIDNIGHT_DEPLOYMENT"));
  if (!parsed.success)
    throw new DeploymentError("MIDNIGHT_DEPLOYMENT names a file that is not a registry deployment record.");
  if (parsed.data.network !== network)
    throw new DeploymentError(
      `MIDNIGHT_DEPLOYMENT records a deployment on ${parsed.data.network}, but MIDNIGHT_NETWORK_ID is ${network}.`,
    );
  return parsed.data.contractAddress;
}

/** Checks that the Cardano deployment record exists and is a JSON object. */
export function checkCardanoDeployment(path: string): void {
  const record = readJson(path, "CARDANO_DEPLOYMENT");
  if (typeof record !== "object" || record === null || Array.isArray(record))
    throw new DeploymentError("CARDANO_DEPLOYMENT names a file that is not a deployment record.");
}
