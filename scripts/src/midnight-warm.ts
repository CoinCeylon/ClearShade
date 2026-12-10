import { randomBytes } from "node:crypto";

import { cliOptions, loadEnv, run } from "./lib/env.js";
import { readSecret } from "./lib/midnight-member.js";
import { deploymentRelativePath, readDeployment } from "./lib/registry-files.js";
import { parseRegistryNetwork, warmRegistry } from "./lib/registry-flows.js";

/*
 * pnpm midnight:warm --network undeployed (#29)
 *
 * The first proof after a proof-server start is slow: the server loads each circuit's prover
 * key on first use. This registers a claim on a random key as bank-a and releases it at once,
 * so both circuits are loaded before the demo. Run it after `pnpm infra:up` and the deploy.
 *
 * The key and the claim secret are made for this run, kept in memory and never printed.
 */

// If every connection closes while the wallet is still syncing, Node would exit quietly with
// code 0. Make that a visible failure instead.
let finished = false;
process.on("beforeExit", () => {
  if (finished || process.exitCode) return;
  console.error("\nStopped before finishing: the connection to the Midnight network closed. Run it again.");
  process.exitCode = 1;
});

const random32 = () => Uint8Array.from(randomBytes(32));

run(async () => {
  // The network is checked before anything is read: a refusal needs no settings and no keys.
  const network = parseRegistryNetwork(cliOptions({ network: { type: "string" } }).network);
  loadEnv();

  const deployment = readDeployment(network);
  if (!deployment)
    throw new Error(
      `no ${deploymentRelativePath(network)}: run \`pnpm deploy:midnight --network ${network}\` first`,
    );
  const memberSecret = readSecret("bank-a");

  const session = await import("./lib/midnight-session.js");
  const { networkConfig } = await import("./lib/midnight-wallet.js");
  const { createClaimsReader } = await import("@clearshade/midnight");
  const { joinRegistry } = await import("@clearshade/midnight/registry");
  const config = networkConfig(network);
  console.log(`Midnight ${network}: warming the proof server at ${config.proofServer}`);

  const opened = await session.openLocalRegistry(config);
  try {
    const bank = await joinRegistry(opened.deps, deployment.contractAddress, { memberSecret });
    const reader = createClaimsReader(opened.deps.source, deployment.contractAddress);
    const { registerMs, releaseMs } = await warmRegistry(
      bank,
      reader,
      { key: random32(), claimSecret: random32() },
      (line) => console.log(line),
    );
    console.log(`\nWARM: registerClaim ${registerMs} ms, releaseClaim ${releaseMs} ms`);
  } finally {
    await opened.stop().catch(() => undefined);
  }
  finished = true;
});
