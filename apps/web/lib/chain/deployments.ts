import { z } from "zod";

import generated from "@/generated/deployments.json";

/*
 * Where ClearShade's contracts live on Cardano Preprod: policy IDs and script addresses only.
 *
 * `generated/deployments.json` is written by scripts/sync-deployments.mjs from the repository's
 * `deployments/preprod.json` (on install, and before every dev and build run). The script copies
 * the public fields below and nothing else. A part that is not deployed yet is null.
 */

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const assetName = z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/);
/** A test-network address. A mainnet address (addr1…) fails here. */
const testAddress = z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/);

export const PublicDeployments = z.strictObject({
  network: z.literal("preprod"),
  registry: z.strictObject({ policyId: hex(28), assetName, address: testAddress }).nullable(),
  title: z.strictObject({ policyId: hex(28), address: testAddress }).nullable(),
  deposit: z.strictObject({ policyId: hex(28), assetName }).nullable(),
});
export type PublicDeployments = z.infer<typeof PublicDeployments>;

export const deployments: PublicDeployments = PublicDeployments.parse(generated);
