import { z } from "zod";

/*
 * deployments/<network>.json, written by `pnpm deploy:cardano` (#10) and read by every service at
 * start-up. The registry UTxO itself changes with every Update, so it is not recorded: services
 * find it by its auth NFT.
 */

const hash28 = z.string().regex(/^[0-9a-f]{56}$/);
const hash32 = z.string().regex(/^[0-9a-f]{64}$/);
const assetName = z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/);
/** Test networks only: a mainnet address (addr1…) is refused. */
const testAddress = z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/);

export const OutRefSchema = z.strictObject({
  txHash: hash32,
  outputIndex: z.number().int().nonnegative(),
});

export const DeploymentSchema = z.strictObject({
  network: z.enum(["preprod", "devnet"]),
  networkId: z.literal(0),
  aiken: z.string(),
  traceLevel: z.enum(["silent", "compact", "verbose"]),
  alwaysFail: z.strictObject({ scriptHash: hash28, address: testAddress }),
  registry: z
    .strictObject({
      seed: OutRefSchema,
      scriptHash: hash28,
      policyId: hash28,
      address: testAddress,
      assetName,
      blueprintHash: hash28,
      bootstrapTx: hash32,
      referenceScript: OutRefSchema,
    })
    .nullable(),
  deposit: z
    .strictObject({
      params: z.tuple([hash28]),
      scriptHash: hash28,
      policyId: hash28,
      assetName,
      blueprintHash: hash28,
      referenceScript: OutRefSchema,
    })
    .nullable(),
  /**
   * Written by the `title` step of the deploy script (#26) in the shape of `TitleDeploymentSchema`.
   * The file as a whole still accepts any record here; whoever reads the section parses it with
   * `parseTitleDeployment`.
   */
  title: z.record(z.string(), z.unknown()).nullable(),
});

/**
 * The `title` section of a deployment file (#26). `params` are the two parameters in the
 * blueprint's order: the registry policy ID, then the tUSD-D policy ID.
 */
export const TitleDeploymentSchema = z.strictObject({
  params: z.tuple([hash28, hash28]),
  scriptHash: hash28,
  policyId: hash28,
  address: testAddress,
  blueprintHash: hash28,
  referenceScript: OutRefSchema,
});

export type Deployment = z.infer<typeof DeploymentSchema>;
export type OutRef = z.infer<typeof OutRefSchema>;
export type TitleDeployment = z.infer<typeof TitleDeploymentSchema>;

export function parseDeployment(json: unknown): Deployment {
  return DeploymentSchema.parse(json);
}

/** Checks the `title` section of a deployment file. Throws on any other shape. */
export function parseTitleDeployment(section: unknown): TitleDeployment {
  return TitleDeploymentSchema.parse(section);
}
