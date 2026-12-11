/*
 * pnpm cardano:smoke --network preprod|devnet [--flow issue|pledge|sale|bank-sale|enforce|surrender|all] [--resume]
 *
 * The opt-in smoke run of the Cardano builders on a chain (#25, #38, #26). Each flow issues a
 * test title of its own and walks it through a life cycle with real transactions, every one
 * built by a builder of @clearshade/cardano:
 *
 *   issue       Issue                                                     (the default; #26)
 *   pledge      Issue, Pledge, ReleasePledge, Transfer
 *   sale        Issue, Pledge, List, tUSD-D mint, Buy, tUSD-D burn
 *   bank-sale   Issue, List, CancelListing, List, ConfirmRelease
 *   enforce     Issue, Pledge, wait until the pledge can be enforced, Enforce
 *   surrender   Issue, Transfer, Surrender
 *   all         the five life cycles above, one after another
 *
 * Test networks only. It needs the title validator deployed (`pnpm deploy:cardano --only title`)
 * and the test keys in .keys/<network>/. No key is generated or written: the carrier, the fee
 * sponsor and the member bank are their roles; the importer is the deployer's wallet; the
 * exporter and the lender are accounts 1 and 2 of the deployer's mnemonic. The fee sponsor pays
 * for every step but the Buy, which the importer pays.
 *
 * Progress is kept in .data/smoke/<network>.json (git-ignored; hashes, title IDs and times only),
 * and --resume continues a flow that stopped. At the end it prints a Markdown table of the
 * transactions. The values in the title are made up; nothing secret is printed.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  createChainProvider,
  loadBlueprint,
  parseDeployment,
  PREPROD_SLOT_CONFIG,
  slotConfigFromGenesis,
  type SlotConfig,
} from "@clearshade/cardano";
import { z } from "zod";

import { chainFor } from "./lib/chain.js";
import { cliOptions, loadEnv, parseNetwork, ROOT, run, type Network } from "./lib/env.js";
import { gitIgnores } from "./lib/keys.js";
import { openParties } from "./lib/smoke-parties.js";
import { progressFile } from "./lib/smoke-progress.js";
import { parseFlows, runSmoke, smokeContracts, SmokeRefusal } from "./lib/smoke.js";

const GenesisSchema = z
  .object({ system_start: z.number(), slot_length: z.number() })
  .transform((genesis) => ({ systemStart: genesis.system_start, slotLength: genesis.slot_length }));

/** Preprod's slot clock is fixed; a devnet's comes from its genesis. */
async function slotConfigOf(network: Network, get: (path: string) => Promise<unknown>): Promise<SlotConfig> {
  if (network === "preprod") return PREPROD_SLOT_CONFIG;
  return slotConfigFromGenesis(GenesisSchema.parse(await get("genesis")));
}

run(async () => {
  loadEnv();
  const options = cliOptions({
    network: { type: "string" },
    flow: { type: "string" },
    resume: { type: "boolean" },
  });
  const network = parseNetwork(options.network);
  const flows = parseFlows(options.flow);

  const file = resolve(ROOT, "deployments", `${network}.json`);
  if (!existsSync(file))
    throw new SmokeRefusal(
      `nothing is deployed on ${network}: there is no deployments/${network}.json. Run \`pnpm deploy:cardano --network ${network}\` first.`,
    );
  const contracts = smokeContracts({
    network,
    deployment: parseDeployment(JSON.parse(readFileSync(file, "utf8"))),
    blueprint: loadBlueprint(),
  });

  const progressPath = `.data/smoke/${network}.json`;
  if (!gitIgnores(progressPath))
    throw new Error(
      `${progressPath} is not git-ignored, so no progress is written. Add ".data/" to .gitignore first.`,
    );

  const listener = chainFor(network);
  const koiosToken = process.env.KOIOS_API_TOKEN?.trim();
  const yaciStoreUrl = process.env.YACI_STORE_URL?.trim();
  const yaciAdminUrl = process.env.YACI_ADMIN_URL?.trim();
  const provider = createChainProvider(network, {
    ...(koiosToken ? { koiosToken } : {}),
    ...(yaciStoreUrl ? { yaciStoreUrl } : {}),
    ...(yaciAdminUrl ? { yaciAdminUrl } : {}),
  });

  console.log(`Smoke run on ${network}: ${flows.join(", ")}${options.resume ? " (resuming)" : ""}`);
  console.log(`  title policy ID ${contracts.title.policyId}`);
  console.log(`  titles live at  ${contracts.title.address}`);

  const { runs, table } = await runSmoke(
    {
      network,
      contracts,
      provider,
      listener,
      slotConfig: await slotConfigOf(network, (path) => provider.get(path)),
      // On the devnet the node evaluates; on Preprod Mesh runs the scripts on this machine.
      ...(network === "devnet" ? { evaluator: provider } : {}),
      parties: await openParties(network, listener),
      progress: progressFile(resolve(ROOT, progressPath)),
      log: (line) => console.log(line),
      now: () => new Date(),
      sleep: (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms)),
    },
    { flows, resume: options.resume === true },
  );

  console.log(`\n${table}\n`);
  for (const done of runs)
    if (done.flow === "issue" && done.titleId !== null)
      console.log(
        `The test title ${done.titleId} is at the title script's enterprise address ${contracts.title.address}, with an inline datum.`,
      );
  console.log(`Progress is recorded in ${progressPath}.`);
});
