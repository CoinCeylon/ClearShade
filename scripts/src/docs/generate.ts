import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

import { parseDeployment } from "@clearshade/cardano";
import { PROBLEM_TYPES } from "@clearshade/shared";

import { notExported, renderApi, renderProblemTypes } from "./api.js";
import {
  aikenTests,
  DocBlueprintSchema,
  namedLoopholeTests,
  renderBlueprint,
  renderDeployed,
  renderMidnightDeployment,
  renderTests,
  type AikenSource,
} from "./contracts.js";
import { fillGenerated } from "./markers.js";
import { renderDemoRun, renderDeployedContracts } from "./readme.js";

/*
 * Puts the generated blocks into docs/CONTRACTS.md and docs/API.md (#52) and into the README (#53).
 * The reading of files is kept apart from the rendering, so the rendering can be tested and is the
 * same on every machine.
 */

export const PATHS = {
  contracts: "docs/CONTRACTS.md",
  api: "docs/API.md",
  readme: "README.md",
  blueprint: "contracts/cardano/plutus.json",
  deployment: "deployments/preprod.json",
  midnight: "deployments/midnight-preview.json",
  design: "docs/DESIGN.md",
  aiken: ["contracts/cardano/lib", "contracts/cardano/validators"],
  platformApi: "docs/openapi/platform.json",
  bankNodeApi: "docs/openapi/bank-node.json",
  demoRun: "docs/demo-run.json",
} as const;

export type DocInputs = {
  /** The documents as they are now, hand-written parts and markers included. */
  contracts: string;
  api: string;
  readme: string;
  blueprint: unknown;
  deployment: unknown;
  /** Null until the Midnight contract is deployed and its file exists. */
  midnight: unknown;
  design: string;
  aiken: AikenSource[];
  /** Null until the service publishes an OpenAPI document. */
  platformApi: unknown;
  bankNodeApi: unknown;
  /** The problem type URIs the shared schemas define. */
  problemTypes: string[];
  /** Null until the final demo run is written down. */
  demoRun: unknown;
};

/** The documents the generator writes, by their key in `PATHS`. */
export const DOCUMENTS = ["contracts", "api", "readme"] as const;

/** The documents with every generated block filled from the inputs. */
export function generateDocs(inputs: DocInputs): Record<(typeof DOCUMENTS)[number], string> {
  const blueprint = DocBlueprintSchema.parse(inputs.blueprint);
  const deployment = parseDeployment(inputs.deployment);
  return {
    contracts: fillGenerated(inputs.contracts, {
      deployed: renderDeployed(deployment, PATHS.deployment),
      blueprint: renderBlueprint(blueprint),
      tests: renderTests(aikenTests(inputs.aiken), namedLoopholeTests(inputs.design)),
      "midnight-deployed": renderMidnightDeployment(inputs.midnight, PATHS.midnight),
    }),
    api: fillGenerated(inputs.api, {
      "problem-types": renderProblemTypes(inputs.problemTypes),
      platform:
        inputs.platformApi === null
          ? notExported(PATHS.platformApi)
          : renderApi(inputs.platformApi, PATHS.platformApi),
      "bank-node":
        inputs.bankNodeApi === null
          ? notExported(PATHS.bankNodeApi)
          : renderApi(inputs.bankNodeApi, PATHS.bankNodeApi),
    }),
    readme: fillGenerated(inputs.readme, {
      "deployed-contracts": renderDeployedContracts(deployment, inputs.midnight, {
        cardano: PATHS.deployment,
        midnight: PATHS.midnight,
      }),
      "demo-run": renderDemoRun(inputs.demoRun, PATHS.demoRun),
    }),
  };
}

function aikenSources(root: string, directory: string): AikenSource[] {
  const sources: AikenSource[] = [];
  for (const entry of readdirSync(resolve(root, directory), { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) sources.push(...aikenSources(root, path));
    else if (entry.name.endsWith(".ak"))
      sources.push({
        // The same path on every machine, so the document does not depend on who generated it.
        path: relative(root, resolve(root, path)).split(sep).join("/"),
        text: readFileSync(resolve(root, path), "utf8"),
      });
  }
  return sources;
}

/** Reads everything the documents are generated from. A missing optional file reads as null. */
export function readInputs(root: string): DocInputs {
  const text = (path: string) => readFileSync(resolve(root, path), "utf8");
  const json = (path: string): unknown => JSON.parse(text(path));
  const optional = (path: string): unknown => (existsSync(resolve(root, path)) ? json(path) : null);
  return {
    contracts: text(PATHS.contracts),
    api: text(PATHS.api),
    readme: text(PATHS.readme),
    blueprint: json(PATHS.blueprint),
    deployment: json(PATHS.deployment),
    midnight: optional(PATHS.midnight),
    design: text(PATHS.design),
    aiken: PATHS.aiken.flatMap((directory) => aikenSources(root, directory)),
    platformApi: optional(PATHS.platformApi),
    bankNodeApi: optional(PATHS.bankNodeApi),
    problemTypes: Object.values(PROBLEM_TYPES),
    demoRun: optional(PATHS.demoRun),
  };
}
