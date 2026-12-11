/*
 * Indexing the registry (issue #33, step 4; DESIGN §5.2).
 *
 * The registry UTxO is the one that holds the auth NFT, `<registry policy>.registry`. The address
 * is only where to look: an output there without the NFT is ignored, whatever its datum says. The
 * datum is decoded with the strict codec of @clearshade/cardano. One that does not decode is
 * recorded (`undecodable_utxo`) and skipped; the last datum that did decode stays in place.
 *
 * A rollback corrects itself here: every run asks which output holds the NFT now. What is checked
 * in addition, while the stored block is within the rollback window, is that the transaction is
 * still in the block that was stored for it.
 */
import { quantityOf, type ChainReader, type ChainTip } from "@clearshade/api/chain";
import { eq, registryState, type Db } from "@clearshade/api/db";
import { decodeRegistryDatum, tryDecode } from "@clearshade/cardano/codecs";

import type { Log } from "../runtime/logger.js";
import type { IndexTargets } from "./targets.js";

export type RegistryOutcome =
  | "not-deployed"
  | "not-found"
  | "ambiguous"
  | "unchanged"
  | "indexed"
  | "block-corrected"
  | "undecodable"
  | "transaction-missing";

export type RegistryDeps = {
  db: Db;
  chain: ChainReader;
  targets: IndexTargets;
  log: Log;
  rollbackWindowBlocks: number;
};

export async function indexRegistry(deps: RegistryDeps, tip: ChainTip): Promise<RegistryOutcome> {
  const { db, chain, log, targets } = deps;
  const registry = targets.registry;
  if (registry === null) return "not-deployed";

  // Only an output that holds exactly one auth NFT is the registry.
  const holders = (await chain.scriptUtxos(registry.address)).filter(
    (output) => quantityOf(output, registry.policyId, registry.assetName) === 1n,
  );
  const [utxo] = holders;
  if (utxo === undefined) {
    log.warn({ alert: "registry-not-found" }, "no output at the registry address holds the auth NFT");
    return "not-found";
  }
  if (holders.length > 1) {
    log.error(
      { alert: "registry-ambiguous", outputs: holders.length },
      "more than one output holds the auth NFT",
    );
    return "ambiguous";
  }

  const [stored] = await db.select().from(registryState).where(eq(registryState.network, targets.network));
  const ref = `${utxo.txHash}#${utxo.outputIndex}`;
  const sameOutput = stored?.utxoTxHash === utxo.txHash && stored.utxoIndex === utxo.outputIndex;

  if (stored !== undefined && sameOutput) {
    if (BigInt(tip.height) - stored.blockHeight > BigInt(deps.rollbackWindowBlocks)) return "unchanged";
    const tx = await chain.tx(stored.utxoTxHash);
    if (tx === null) {
      log.warn({ alert: "registry-transaction-missing" }, "the registry's transaction is not on chain now");
      return "transaction-missing";
    }
    if (tx.blockHash === stored.blockHash) return "unchanged";
    // The same transaction, in another block after a rollback.
    await db
      .update(registryState)
      .set({
        blockHash: tx.blockHash,
        blockHeight: BigInt(tx.blockHeight),
        slot: BigInt(tx.slot),
        updatedAt: new Date(),
      })
      .where(eq(registryState.network, targets.network));
    log.info({ blockHeight: tx.blockHeight }, "the registry's transaction is in another block: corrected");
    return "block-corrected";
  }
  if (stored?.undecodableUtxo === ref) return "undecodable";

  const tx = await chain.tx(utxo.txHash);
  if (tx === null) {
    log.warn({ alert: "registry-transaction-missing" }, "the registry's transaction is not on chain now");
    return "transaction-missing";
  }

  const decoded = utxo.inlineDatum === null ? undefined : tryDecode(decodeRegistryDatum, utxo.inlineDatum);
  if (decoded === undefined || !decoded.ok) {
    log.error(
      { alert: "registry-datum-invalid", utxo: ref },
      "the output that holds the auth NFT has a datum that does not decode: not indexed",
    );
    if (stored !== undefined)
      await db
        .update(registryState)
        .set({ undecodableUtxo: ref, updatedAt: new Date() })
        .where(eq(registryState.network, targets.network));
    return "undecodable";
  }

  const row = {
    policyId: registry.policyId,
    utxoTxHash: utxo.txHash,
    utxoIndex: utxo.outputIndex,
    datum: decoded.value,
    datumVersion: decoded.value.version,
    blockHash: tx.blockHash,
    blockHeight: BigInt(tx.blockHeight),
    slot: BigInt(tx.slot),
    undecodableUtxo: null,
    updatedAt: new Date(),
  };
  await db
    .insert(registryState)
    .values({ network: targets.network, ...row })
    .onConflictDoUpdate({ target: registryState.network, set: row });
  log.info(
    { utxo: ref, datumVersion: decoded.value.version, blockHeight: tx.blockHeight },
    "registry indexed",
  );
  return "indexed";
}
