/*
 * Which keys are member banks in the Cardano registry now (#43).
 *
 * The answer is the indexed registry: the row the worker keeps in `registry_state` from the
 * registry's output on Cardano (#33). Where the worker has indexed nothing yet, the registry is
 * read from the chain itself. Nothing else says a key is a bank: not an organisation's row, and
 * not a caller.
 */
import { findRegistryUtxo, type DeployedContracts } from "@clearshade/cardano";
import { eq } from "drizzle-orm";

import type { Db, DbTransaction } from "../db/client.js";
import { registryState } from "../db/schema.js";
import type { TitleChain } from "./actions.js";

/** The banks of the indexed registry, or undefined where the worker has indexed none yet. */
export async function indexedRegistryBanks(
  db: Db | DbTransaction,
  network: string,
): Promise<string[] | undefined> {
  const [indexed] = await db
    .select({ datum: registryState.datum })
    .from(registryState)
    .where(eq(registryState.network, network));
  const banks = (indexed?.datum as { banks?: unknown } | undefined)?.banks;
  return Array.isArray(banks) ? banks.filter((bank): bank is string => typeof bank === "string") : undefined;
}

/** The key hashes the registry lists as banks. @throws what the chain read throws, when it is needed */
export async function registryBanks(
  db: Db | DbTransaction,
  chain: TitleChain,
  contracts: DeployedContracts,
): Promise<string[]> {
  return (
    (await indexedRegistryBanks(db, contracts.network)) ??
    (await findRegistryUtxo({ provider: chain, deployment: contracts })).datum.banks
  );
}
