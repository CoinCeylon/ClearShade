/*
 * One run of the `cardano-indexer` job (DESIGN §8.5): the registry, then the titles. What the last
 * run did is kept for `/readyz`.
 */
import type { ChainReader } from "@clearshade/api/chain";
import type { Db } from "@clearshade/api/db";

import type { Log } from "../runtime/logger.js";
import { indexRegistry, type RegistryOutcome } from "./registry.js";
import type { IndexTargets } from "./targets.js";
import { indexTitles, type OrganisationOfKeyHash, type TitlesReport } from "./titles.js";

export type IndexerDeps = {
  db: Db;
  chain: ChainReader;
  targets: IndexTargets;
  log: Log;
  rollbackWindowBlocks: number;
  organisationOfKeyHash: OrganisationOfKeyHash;
  /** Told what each run did. The health endpoint listens. */
  onRun?: (report: IndexerReport) => void;
  now?: () => Date;
};

export type IndexerReport = {
  at: Date;
  tipHeight: number;
  registry: RegistryOutcome;
  /** `not-deployed` while the deployment file has no title validator: the registry only is indexed. */
  titles: TitlesReport | "not-deployed";
};

export async function runIndexer(deps: IndexerDeps): Promise<IndexerReport> {
  const tip = await deps.chain.tip();
  const registry = await indexRegistry(deps, tip);
  const titles = deps.targets.title === null ? "not-deployed" : await indexTitles(deps, tip);
  const report: IndexerReport = {
    at: (deps.now ?? (() => new Date()))(),
    tipHeight: tip.height,
    registry,
    titles,
  };
  deps.onRun?.(report);
  return report;
}
