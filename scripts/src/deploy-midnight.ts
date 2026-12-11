import { MANAGED_DIR, MAX_CLAIM_LIFE } from "@clearshade/financing-registry";

import { cliOptions, loadEnv, ROOT, run } from "./lib/env.js";
import { gitIgnores } from "./lib/keys.js";
import { readSecret } from "./lib/midnight-member.js";
import {
  deploymentRelativePath,
  managedInfo,
  managedProblems,
  readDeployment,
  writeDeployment,
} from "./lib/registry-files.js";
import { deployAndRecord, parseRegistryNetwork } from "./lib/registry-flows.js";

/*
 * pnpm deploy:midnight --network undeployed (#12, step 8)
 *
 * Deploys financing_registry to the local Midnight network with MAX_CLAIM_LIFE, adds the leaves
 * of bank-a and bank-b, and writes the address to deployments/midnight-undeployed.json (ignored
 * by git: the local chain starts again on every reset). Run again, it keeps a contract the
 * indexer still has and adds only the leaves that are missing.
 *
 * It also keeps the consortium's records of its members, in files git ignores: each bank's
 * audit tag in .keys/consortium/audit-tags.json, and its leaf and index in the member tree in
 * .keys/consortium/members-undeployed.json (lib/consortium-records.ts). `pnpm audit:claim`
 * reads them.
 *
 * Needs, first:
 *   pnpm infra:up                                               the local node, indexer and proof server
 *   pnpm --filter @clearshade/financing-registry compact        the prover keys (not committed)
 *   pnpm midnight:member gen --party consortium                 the admin secret
 *   pnpm midnight:member gen --party bank-a                     and bank-b: the member secrets
 *
 * The Preview deployment is #27. No secret, leaf or key is printed.
 */

const MEMBERS = ["bank-a", "bank-b"] as const;

// If every connection closes while the wallet is still syncing, Node would exit quietly with
// code 0. Make that a visible failure instead.
let finished = false;
process.on("beforeExit", () => {
  if (finished || process.exitCode) return;
  console.error("\nStopped before finishing: the connection to the Midnight network closed. Run it again.");
  process.exitCode = 1;
});

run(async () => {
  // The network is checked before anything is read: a refusal needs no settings and no keys.
  const network = parseRegistryNetwork(cliOptions({ network: { type: "string" } }).network);
  loadEnv();

  // Everything that needs no network is checked before a wallet is opened.
  if (!gitIgnores(deploymentRelativePath(network)))
    throw new Error(`${deploymentRelativePath(network)} is not git-ignored: add it to .gitignore first`);
  const adminSecret = readSecret("consortium");
  const members = MEMBERS.map((party) => ({ party, memberSecret: readSecret(party) }));

  // Imported only now: these load the wallet SDK and Midnight.js.
  const session = await import("./lib/midnight-session.js");
  const { networkConfig } = await import("./lib/midnight-wallet.js");
  const problems = managedProblems(MANAGED_DIR);
  if (problems.length > 0)
    throw new Error(
      [
        "the compiled contract is not complete:",
        ...problems.map((problem) => `  ${problem}`),
        "Write the prover keys with `pnpm --filter @clearshade/financing-registry compact` (Compact 0.37.0),",
        "then check `git status`: the committed files must not change.",
      ].join("\n"),
    );
  const built = managedInfo(MANAGED_DIR);

  const config = networkConfig(network);
  console.log(
    `Midnight ${network}: indexer ${new URL(config.indexer).host}, proof server ${config.proofServer}`,
  );
  const previous = readDeployment(network);
  const opened = await session.openLocalRegistry(config);
  try {
    const result = await deployAndRecord(
      opened.deps,
      {
        adminSecret,
        members,
        life: MAX_CLAIM_LIFE,
        place: { root: ROOT, isIgnored: gitIgnores },
        network,
        ...(previous
          ? {
              existing: {
                contractAddress: previous.contractAddress,
                deployTx: previous.deployTx,
                deployBlock: previous.deployBlock,
              },
            }
          : {}),
      },
      (line) => console.log(line),
    );
    const path = writeDeployment({
      network,
      contractAddress: result.contractAddress,
      deployTx: result.deployTx,
      deployBlock: result.deployBlock,
      deployedAt: result.deployed || !previous ? new Date().toISOString() : previous.deployedAt,
      toolchain: built.toolchain,
      languageVersion: built.languageVersion,
      blockTimeUnit: "seconds",
      maxClaimLife: Number(result.maxClaimLife),
      memberCount: result.memberCount,
    });
    console.log(`\n${result.memberCount} member(s) in the tree. Recorded in ${path}`);
    console.log(`Next: pnpm midnight:smoke --network ${network}`);
  } finally {
    await opened.stop().catch(() => undefined);
  }
  finished = true;
});
