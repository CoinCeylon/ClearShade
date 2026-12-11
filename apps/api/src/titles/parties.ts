/*
 * Whose key a key hash is (#43). A title's holder and a listing's buyer are key hashes on Cardano.
 * An organisation is behind one in two ways: the platform holds the key for it (custody), or the
 * organisation linked its own wallet (`organisation_wallets`). Both are asked here, so that an
 * importer that signs with its own wallet is a party to its titles like anyone else.
 */
import { and, desc, eq, inArray } from "drizzle-orm";

import { keyHashOf, organisationOfKeyHash as custodyOrganisationOf } from "../custody/index.js";
import type { Db, DbTransaction } from "../db/client.js";
import { organisationWallets, transactions } from "../db/schema.js";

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

/**
 * The bank whose node asked for the Pledge that put this one-time key on the title: the lender.
 * It is read from the platform's own record of the Pledge it built (the transaction names the
 * organisation and the key that had to sign as lender), never from anything a caller says.
 * Undefined for a pledge the platform did not build.
 */
export async function lenderOrganisationOf(
  db: Reader,
  titleId: string,
  lenderKeyHash: string,
): Promise<string | undefined> {
  const pledges = await db
    .select({ createdByOrg: transactions.createdByOrg, signers: transactions.signers })
    .from(transactions)
    .where(
      and(
        eq(transactions.titleId, titleId),
        eq(transactions.purpose, "pledge"),
        inArray(transactions.status, ["submitted", "confirmed"]),
      ),
    )
    .orderBy(desc(transactions.createdAt));
  for (const pledge of pledges) {
    const signers = (pledge.signers ?? []) as { keyHash: string; role: string }[];
    if (signers.some((signer) => signer.role === "lender" && signer.keyHash === lenderKeyHash))
      return pledge.createdByOrg ?? undefined;
  }
  return undefined;
}
