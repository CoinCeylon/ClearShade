/*
 * What the indexer looks for on Cardano, taken from deployments/<network>.json through the
 * deployment check of @clearshade/cardano (issue #33). Nothing is typed in by hand: the policy
 * IDs and addresses are worked out again from plutus.json, and a file that does not match it
 * stops the worker before it starts.
 *
 * `title` is null while the title validator is not deployed. The worker then indexes the registry
 * only, and picks the title up at its next start once the deployment file records it.
 */
import { loadVerifiedDeployment, REGISTRY_ASSET_NAME } from "@clearshade/cardano";

export type Network = "preprod" | "devnet";

export type IndexTargets = {
  network: Network;
  /** The registry's auth NFT (`<policy>.registry`) and the address it lives at. */
  registry: { policyId: string; assetName: string; address: string } | null;
  /** The title policy and the title script's enterprise address. */
  title: { policyId: string; address: string } | null;
};

export function loadTargets(
  network: Network,
  paths: { blueprint?: string; deployment?: string } = {},
): IndexTargets {
  const { verified } = loadVerifiedDeployment(network, paths);
  const registry = verified.scripts.registry;
  const title = verified.scripts.title;
  return {
    network,
    registry:
      registry === undefined
        ? null
        : { policyId: registry.hash, assetName: REGISTRY_ASSET_NAME, address: registry.address },
    title: title === undefined ? null : { policyId: title.hash, address: title.address },
  };
}
