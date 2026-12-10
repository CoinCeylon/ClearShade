import { randomBytes } from "node:crypto";

import { cliOptions, loadEnv, run } from "./lib/env.js";
import { readSecret } from "./lib/midnight-member.js";
import { deploymentRelativePath, readDeployment } from "./lib/registry-files.js";
import { parseRegistryNetwork, smokeRegistry } from "./lib/registry-flows.js";

/*
 * pnpm midnight:smoke --network undeployed (#12, step 9)
 *
 * Against the contract `pnpm deploy:midnight` recorded: bank-a registers a claim on a fresh
 * random key, the indexer shows it, bank-b's registration on the same key is refused, bank-a
 * releases it, the indexer shows the key free. The first step also settles the unit of block
 * time on a network (DESIGN §17): the indexer's latest block time is refused as `registered_at`
 * in milliseconds ("registered_at is in the future") and accepted in seconds.
 *
 * The key and the two claim secrets are made for this run, kept in memory and never printed.
 * Exit code 0 only if every step went as it must.
 */

const random32 = () => Uint8Array.from(randomBytes(32));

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

  const deployment = readDeployment(network);
  if (!deployment)
    throw new Error(
      `no ${deploymentRelativePath(network)}: run \`pnpm deploy:midnight --network ${network}\` first`,
    );
  const bankA = readSecret("bank-a");
  const bankB = readSecret("bank-b");

  const registry = await import("./lib/midnight-registry.js");
  const { networkConfig } = await import("./lib/midnight-wallet.js");
  const config = networkConfig(network);
  console.log(`Midnight ${network}: financing_registry at ${deployment.contractAddress}`);

  const session = await registry.openLocalRegistry(config);
  try {
    await smokeRegistry(
      session.chain,
      deployment.contractAddress,
      { bankA, bankB, key: random32(), claimSecretA: random32(), claimSecretB: random32() },
      (line) => console.log(line),
    );
    console.log("\nSMOKE OK: register, refusal, release");
  } finally {
    await session.stop().catch(() => undefined);
  }
  finished = true;
});
