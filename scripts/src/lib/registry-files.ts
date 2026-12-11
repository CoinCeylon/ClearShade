import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

import { z } from "zod";

import { ROOT, writeFileAtomic } from "./env.js";

/*
 * Files around the financing_registry deployment (#12): the compiled output the proof server
 * needs, and the deployment record. No Midnight SDK is imported here, so it is tested offline.
 */

/* ------------------------------------------------------------------------------------------ */
/* Compiled output                                                                            */
/* ------------------------------------------------------------------------------------------ */

const ManifestSchema = z.looseObject({
  "compiler-version": z.string(),
  "language-version": z.string(),
  "runtime-version": z.string(),
});
const FileEntrySchema = z.object({
  type: z.literal("file"),
  size: z.number().int().nonnegative(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

export type ManagedInfo = { toolchain: string; languageVersion: string; runtimeVersion: string };

/** The compiler, language and runtime versions a compiled output was built with. */
export function managedInfo(managedDir: string): ManagedInfo {
  const manifest = ManifestSchema.parse(
    JSON.parse(readFileSync(resolve(managedDir, "compiler/contract-manifest.json"), "utf8")),
  );
  return {
    toolchain: manifest["compiler-version"],
    languageVersion: manifest["language-version"],
    runtimeVersion: manifest["runtime-version"],
  };
}

/**
 * Checks a compiled output against its own manifest (`compiler/contract-manifest.json`, written
 * by the compiler with the size and SHA-256 of every file). Returns one line per file that is
 * missing or differs; an empty list means the folder is exactly what the compiler wrote.
 *
 * The prover keys are not committed (90 MB); `pnpm --filter @clearshade/financing-registry compact`
 * writes them again, and this check tells whether they are the ones the manifest names.
 * `skip` leaves files out by name, so the committed part can be checked without them.
 */
export function managedProblems(managedDir: string, skip: (relativePath: string) => boolean = () => false) {
  const manifestPath = resolve(managedDir, "compiler/contract-manifest.json");
  if (!existsSync(manifestPath)) return [`compiler/contract-manifest.json is missing from ${managedDir}`];
  const manifest = z.record(z.string(), z.unknown()).parse(JSON.parse(readFileSync(manifestPath, "utf8")));

  const problems: string[] = [];
  let checked = 0;
  for (const [folder, listing] of Object.entries(manifest)) {
    const directory = z.looseObject({ type: z.literal("directory") }).safeParse(listing);
    if (!directory.success) continue;
    for (const [name, entry] of Object.entries(directory.data)) {
      const file = FileEntrySchema.safeParse(entry);
      if (!file.success) continue;
      const relativePath = `${folder}/${name}`;
      if (skip(relativePath)) continue;
      checked += 1;
      const path = resolve(managedDir, folder, name);
      if (!existsSync(path)) {
        problems.push(`${relativePath} is missing`);
        continue;
      }
      if (statSync(path).size !== file.data.size) {
        problems.push(`${relativePath} is ${statSync(path).size} bytes, the manifest says ${file.data.size}`);
        continue;
      }
      if (createHash("sha256").update(readFileSync(path)).digest("hex") !== file.data.hash)
        problems.push(`${relativePath} differs from the manifest (SHA-256)`);
    }
  }
  if (checked === 0) problems.push("the manifest lists no files");
  return problems;
}

/* ------------------------------------------------------------------------------------------ */
/* Deployment record                                                                          */
/* ------------------------------------------------------------------------------------------ */

/** deployments/midnight-<network>.json. The Preview file of #27 has the same shape. */
export const MidnightDeploymentSchema = z.strictObject({
  network: z.enum(["undeployed", "preview"]),
  contractAddress: z.string().min(1),
  deployTx: z.string().min(1),
  deployBlock: z.number().int().nonnegative(),
  deployedAt: z.iso.datetime(),
  toolchain: z.string(),
  languageVersion: z.string(),
  blockTimeUnit: z.literal("seconds"),
  maxClaimLife: z.number().int().positive(),
  memberCount: z.number().int().nonnegative(),
});
export type MidnightDeployment = z.infer<typeof MidnightDeploymentSchema>;

export const deploymentRelativePath = (network: MidnightDeployment["network"]) =>
  `deployments/midnight-${network}.json`;

export const deploymentPath = (network: MidnightDeployment["network"], root = ROOT) =>
  resolve(root, deploymentRelativePath(network));

/** The recorded deployment, or undefined when there is none. Throws on a malformed file. */
export function readDeployment(
  network: MidnightDeployment["network"],
  root = ROOT,
): MidnightDeployment | undefined {
  const path = deploymentPath(network, root);
  if (!existsSync(path)) return undefined;
  const parsed = MidnightDeploymentSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${deploymentRelativePath(network)} is not a valid deployment record`);
  if (parsed.data.network !== network)
    throw new Error(`${deploymentRelativePath(network)} records a deployment on ${parsed.data.network}`);
  return parsed.data;
}

/**
 * The record to write after a run. A deployment the record already names (the same address and
 * the same deploy transaction) keeps the facts of its own deployment (when, and with which compiler); only the member count follows the ledger. So
 * a run against a deployed contract never rewrites what it was built with, whatever the working
 * tree holds now. Another address is another deployment, recorded as of now.
 */
export function deploymentRecord(input: {
  network: MidnightDeployment["network"];
  result: {
    contractAddress: string;
    deployTx: string;
    deployBlock: number;
    deployed: boolean;
    maxClaimLife: bigint;
    memberCount: number;
  };
  /** What the committed compiled output says it was built with. */
  built: Pick<ManagedInfo, "toolchain" | "languageVersion">;
  previous: MidnightDeployment | undefined;
  now: Date;
}): MidnightDeployment {
  const { network, result, built, previous, now } = input;
  const kept =
    previous?.contractAddress === result.contractAddress && previous.deployTx === result.deployTx
      ? previous
      : undefined;
  return {
    network,
    contractAddress: result.contractAddress,
    deployTx: result.deployTx,
    deployBlock: result.deployBlock,
    deployedAt: kept?.deployedAt ?? now.toISOString(),
    toolchain: kept?.toolchain ?? built.toolchain,
    languageVersion: kept?.languageVersion ?? built.languageVersion,
    blockTimeUnit: "seconds",
    maxClaimLife: Number(result.maxClaimLife),
    memberCount: result.memberCount,
  };
}

export function writeDeployment(record: MidnightDeployment, root = ROOT): string {
  // Checked first: a malformed record writes nothing.
  const content = `${JSON.stringify(MidnightDeploymentSchema.parse(record), null, 2)}\n`;
  const path = deploymentPath(record.network, root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileAtomic(path, content);
  return path;
}
