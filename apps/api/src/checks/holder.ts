/*
 * Whether the caller's organisation holds a title (#41: "exporter who holds the title", "only the
 * holder's organisation may start one"). The role check (auth/rbac.ts) has already said the caller
 * is an exporter; this is the rule about the one title.
 *
 * A title's holder is a key hash on Cardano. An organisation holds the title when its custody key
 * for holding titles has that hash.
 */
import { eq } from "drizzle-orm";

import { keyHashOf } from "../custody/index.js";
import type { Db } from "../db/client.js";
import { titles } from "../db/schema.js";

export type HeldTitle = { titleId: string; holderKeyHash: string };

/** The title, if it exists and this organisation holds it. Otherwise undefined: the caller is told 404 either way. */
export async function titleHeldBy(
  db: Db,
  titleId: string,
  organisationId: string,
): Promise<HeldTitle | undefined> {
  const [title] = await db
    .select({ titleId: titles.titleId, holderKeyHash: titles.holderKeyHash })
    .from(titles)
    .where(eq(titles.titleId, titleId));
  if (title === undefined) return undefined;
  const keyHash = await keyHashOf(db, organisationId, "holder");
  return keyHash !== undefined && keyHash === title.holderKeyHash ? title : undefined;
}
