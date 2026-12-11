import { MAX_CLAIM_LIFE } from "@clearshade/financing-registry";
import type { RegistryDeps } from "@clearshade/midnight/registry";

import type { RecordsPlace } from "./consortium-records.js";
import {
  deploymentPath,
  deploymentRecord,
  deploymentRelativePath,
  readDeployment,
  writeDeployment,
  type ManagedInfo,
  type MidnightDeployment,
} from "./registry-files.js";
import { deployAndRecord, type DeployInput, type DeployResult, type Log } from "./registry-flows.js";

/*
 * What `pnpm deploy:midnight` does once its wallet is open (#12 step 8, #27 item 6): read the
 * deployment record, deploy or keep the contract, onboard the members, keep the consortium's
 * records, and write the deployment record. The script passes dependencies backed by
 * Midnight.js; the tests pass the simulated registry and a temporary folder, so "run again,
 * nothing changes" is checked for the chain, the records and the deployment file together.
 */

export type DeployRun = {
  network: MidnightDeployment["network"];
  adminSecret: Uint8Array;
  /** The member banks to onboard, in order. */
  members: DeployInput["members"];
  /** The repository root and git's answer, for the files this writes. */
  place: RecordsPlace;
  /** What the committed compiled output says it was built with. */
  built: Pick<ManagedInfo, "toolchain" | "languageVersion">;
  now: () => Date;
  waiting?: DeployInput["waiting"];
};

export async function deployToNetwork(
  deps: RegistryDeps,
  run: DeployRun,
  log: Log,
): Promise<{ result: DeployResult; record: MidnightDeployment; path: string }> {
  const { network, place, built } = run;
  const previous = readDeployment(network, place.root);
  const now = run.now();
  const result = await deployAndRecord(
    deps,
    {
      adminSecret: run.adminSecret,
      members: run.members,
      life: MAX_CLAIM_LIFE,
      place,
      network,
      // The local chain starts again on every reset. Preview does not: a contract the indexer
      // does not show there means the indexer is at fault, and nothing is deployed over it.
      ifGone: network === "preview" ? "stop" : "deploy",
      // Recorded at once, with no member yet: if a later step fails, the next run finds this
      // contract and goes on from it instead of deploying a second one.
      // A new contract takes nothing from an older record, whatever that record's address.
      onDeployed: (at) => {
        const fresh = { ...at, deployed: true, maxClaimLife: MAX_CLAIM_LIFE, memberCount: 0 };
        const record = deploymentRecord({ network, result: fresh, built, previous: undefined, now });
        writeDeployment(record, place.root);
      },
      ...(previous
        ? {
            existing: {
              contractAddress: previous.contractAddress,
              deployTx: previous.deployTx,
              deployBlock: previous.deployBlock,
            },
          }
        : {}),
      ...(run.waiting ? { waiting: run.waiting } : {}),
    },
    log,
  );
  const recorded = readDeployment(network, place.root);
  const record = deploymentRecord({ network, result, built, previous: recorded, now });
  // A record that already says all of this is left as it is: a second run changes no file.
  const path =
    recorded !== undefined && JSON.stringify(recorded) === JSON.stringify(record)
      ? deploymentPath(network, place.root)
      : writeDeployment(record, place.root);
  log(`\n${result.memberCount} member(s) in the tree. Recorded in ${deploymentRelativePath(network)}`);
  return { result, record, path };
}
