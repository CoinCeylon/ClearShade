import { MANAGED_DIR } from "@clearshade/financing-registry";

import { cliOptions, loadEnv, ROOT, run } from "./lib/env.js";
import { gitIgnores } from "./lib/keys.js";
import { readSecret } from "./lib/midnight-member.js";
import { deployToNetwork } from "./lib/registry-deploy.js";
import { deploymentRelativePath, managedInfo, managedProblems } from "./lib/registry-files.js";
import { membersOf, parseRegistryNetwork } from "./lib/registry-flows.js";

/*
 * pnpm deploy:midnight --network undeployed|preview (#12 step 8, #27 item 6)
 *
 * Deploys financing_registry with MAX_CLAIM_LIFE, adds the member banks' leaves, and writes the
 * address to deployments/midnight-<network>.json. Run again, it keeps the contract the record
 * names and adds only the leaves that are missing: a second run sends nothing.
 *
 *   undeployed   the local network. The wallet the node funds at genesis pays; bank-a and
 *                bank-b are onboarded. The record is ignored by git: the local chain starts
 *                again on every reset, and the next run then deploys anew.
 *   preview      Midnight Preview. The consortium's own wallet pays (.keys/consortium/, funded
 *                and registered for DUST with `pnpm midnight:wallet`); bank-a, bank-b and bank-c
 *                are onboarded. The record is committed. The contract's signing key is kept in
 *                the consortium's encrypted private-state store (lib/consortium-store.ts). If
 *                the indexer does not show the recorded contract the run stops: a second
 *                deployment is never made on its own.
 *
 * It also keeps the consortium's records of its members, in files git ignores: each bank's
 * audit tag in .keys/consortium/audit-tags.json, and its leaf and index in the member tree in
 * .keys/consortium/members.json (members-undeployed.json for the local network). `pnpm
 * audit:claim` reads them.
 *
 * Needs, first:
 *   pnpm infra:up                                               the proof server (and, locally, the node and indexer)
 *   pnpm --filter @clearshade/financing-registry compact        the prover keys (not committed)
 *   pnpm midnight:member gen --party consortium                 the admin secret
 *   pnpm midnight:member gen --party bank-a                     and the other banks: the member secrets
 * and on Preview:
 *   pnpm midnight:wallet new --party consortium                 the consortium's wallet, then fund it
 *   .keys/consortium/private-state-password                     the private-state store's password
 *
 * No secret, audit tag, leaf or key is printed. Each transaction is printed with its ID and, on
 * Preview, its link on the Midnight explorer.
 */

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
  const record = deploymentRelativePath(network);
  if (network === "undeployed" && !gitIgnores(record))
    throw new Error(`${record} is not git-ignored: add it to .gitignore first`);
  if (network === "preview" && gitIgnores(record))
    throw new Error(
      `${record} is git-ignored, and the Preview deployment must be committed: fix .gitignore first`,
    );
  const adminSecret = readSecret("consortium");
  const members = membersOf(network).map((party) => ({ party, memberSecret: readSecret(party) }));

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
  const opened = await session.openRegistrySession(config, { payer: "consortium", store: "kept" });
  try {
    await deployToNetwork(
      opened.deps,
      {
        network,
        adminSecret,
        members,
        place: { root: ROOT, isIgnored: gitIgnores },
        built,
        now: () => new Date(),
      },
      (line) => console.log(line),
    );
    if (network === "preview")
      console.log(`Commit ${record}: the bank nodes and the web app read the address from it.`);
    console.log(`Next: pnpm midnight:smoke --network ${network}`);
  } finally {
    await opened.stop().catch(() => undefined);
  }
  finished = true;
});
