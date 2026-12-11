/*
 * Whose key a key hash is (#43). A title's holder and a listing's buyer are key hashes on Cardano.
 * An organisation is behind one in two ways: the platform holds the key for it (custody), or the
 * organisation linked its own wallet (`organisation_wallets`). Both are asked here, so that an
 * importer that signs with its own wallet is a party to its titles like anyone else.
 */
import { eq } from "drizzle-orm";

import { keyHashOf, organisationOfKeyHash as custodyOrganisationOf } from "../custody/index.js";
import type { Db, DbTransaction } from "../db/client.js";
import { organisationWallets } from "../db/schema.js";

type Reader = Db | DbTransaction;

/** The organisation behind a key hash, or undefined when the platform knows none. */
export async function organisationOfHolderKey(db: Reader, keyHash: string): Promise<string | undefined> {
  const custody = await custodyOrganisationOf(db, keyHash);
  if (custody !== undefined) return custody;
  const [wallet] = await db
    .select({ organisationId: organisationWallets.organisationId })
    .from(organisationWallets)
    .where(eq(organisationWallets.keyHash, keyHash));
  return wallet?.organisationId;
}

/** The wallet an organisation linked, or undefined. */
export async function linkedWalletOf(db: Reader, organisationId: string) {
  const [wallet] = await db
    .select()
    .from(organisationWallets)
    .where(eq(organisationWallets.organisationId, organisationId));
  return wallet;
}

/** Every key an organisation can hold a title with: its custody key and its linked wallet's. */
export async function holderKeysOf(db: Reader, organisationId: string): Promise<string[]> {
  const custody = await keyHashOf(db, organisationId, "holder");
  const wallet = await linkedWalletOf(db, organisationId);
  return [...(custody === undefined ? [] : [custody]), ...(wallet === undefined ? [] : [wallet.keyHash])];
}
