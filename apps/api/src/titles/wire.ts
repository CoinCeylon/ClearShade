/*
 * Puts the on-chain actions together for the running server (issue #32): the verified deployment,
 * the chain provider, the fee sponsor's signer and custody.
 *
 * Everything is optional together. With the fee sponsor's key file or the custody master key not
 * configured, there are no actions, and the endpoints that build or sign answer 503. Nothing here
 * is loaded by a server that does not need it: this module pulls in Mesh.
 *
 * The fee sponsor's key file is read here, once, and its content stays inside the signer. A
 * failure to read it says so and names no content.
 */
import { randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createChainProvider,
  deployedContracts,
  loadVerifiedDeployment,
  PREPROD_SLOT_CONFIG,
} from "@clearshade/cardano";

import type { Config } from "../config.js";
import { createCustody } from "../custody/index.js";
import type { Db } from "../db/client.js";
import { loadFeeSponsor } from "../sponsor/sponsor.js";
import { createTitleActions, custodyReaderOver, type TitleActions } from "./actions.js";

const REPOSITORY_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

/** The fee sponsor's key file: as configured if absolute, else from the repository root. */
export const keyFilePath = (configured: string, root: string = REPOSITORY_ROOT): string =>
  isAbsolute(configured) ? configured : resolve(root, configured);

export type TitleWiring = Pick<
  Config,
  | "FEE_SPONSOR_SKEY_FILE"
  | "CUSTODY_MASTER_KEY"
  | "CUSTODY_MASTER_KEY_VERSION"
  | "KOIOS_API_TOKEN"
  | "DEMO_MODE"
  | "RELEASE_WINDOW_MINUTES"
>;

/**
 * The on-chain actions for this configuration, or undefined when they are not configured.
 * Contacts nothing: the chain provider opens no connection until it is used.
 * @throws when the deployment file does not match plutus.json, or the key file cannot be opened
 */
export async function wireTitleActions(config: TitleWiring, db: Db): Promise<TitleActions | undefined> {
  const { FEE_SPONSOR_SKEY_FILE: keyFile, CUSTODY_MASTER_KEY: masterKey } = config;
  if (keyFile === undefined || masterKey === undefined) return undefined;

  const { blueprint, deployment } = loadVerifiedDeployment("preprod");
  const contracts = deployedContracts(blueprint, deployment);
  const chain = createChainProvider(
    "preprod",
    config.KOIOS_API_TOKEN === undefined ? {} : { koiosToken: config.KOIOS_API_TOKEN },
  );
  const sponsor = await loadFeeSponsor(keyFilePath(keyFile));
  const custody = createCustody({
    db,
    masterKey: { key: masterKey, version: config.CUSTODY_MASTER_KEY_VERSION },
    chain: custodyReaderOver(chain, contracts),
    titlePolicyId: contracts.title.policyId,
    feeSponsorAddress: sponsor.address,
    demoMode: config.DEMO_MODE,
  });
  return createTitleActions({
    db,
    chain,
    contracts,
    slotConfig: PREPROD_SLOT_CONFIG,
    sponsor,
    custody,
    demoMode: config.DEMO_MODE,
    releaseWindowMs: config.RELEASE_WINDOW_MINUTES * 60_000,
    now: () => new Date(),
    random: (size) => randomBytes(size),
  });
}
