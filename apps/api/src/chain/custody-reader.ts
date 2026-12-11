/*
 * Custody's two reads of the chain (custody's `ChainReader` port, issue #16), built from the
 * platform's chain reader. Custody asks less than the indexer does:
 *
 *   output(ref)       what an output reference holds     from txUtxos(hash)
 *   titleUtxo(title)  where a title's token is now       from assetTxs(policy, name) and tx(hash)
 *
 * The title is found by its token, never by an address: the latest transaction that touched the
 * token either has an output that holds it (that output is unspent, or a later transaction would
 * exist) or burned it.
 */
import { addressToHex, type ChainReader as CustodyChainReader } from "../custody/index.js";
import { quantityOf, type ChainOutput, type ChainReader } from "./reader.js";

const forCustody = (output: ChainOutput) => ({
  // Custody compares addresses as bytes.
  address: addressToHex(output.address),
  lovelace: output.lovelace,
  assets: output.assets.map((asset) => ({ ...asset })),
  inlineDatum: output.inlineDatum,
});

export function custodyChainReader(reader: ChainReader, titlePolicyId: string): CustodyChainReader {
  return {
    async output(ref) {
      const outputs = await reader.txUtxos(ref.txHash);
      const found = outputs?.find((output) => output.outputIndex === ref.outputIndex);
      return found === undefined ? null : forCustody(found);
    },

    async titleUtxo(titleId) {
      const history = await reader.assetTxs(titlePolicyId, titleId);
      const height = history.at(-1)?.blockHeight;
      if (height === undefined) return null;
      // Several transactions of the last block may have moved the token: the last of them decides.
      const latest = [];
      for (const entry of history.filter((item) => item.blockHeight === height)) {
        const tx = await reader.tx(entry.txHash);
        if (tx !== null) latest.push(tx);
      }
      latest.sort((a, b) => a.txIndex - b.txIndex);
      const tx = latest.at(-1);
      if (tx === undefined) return null;
      const holders = tx.outputs.filter((output) => quantityOf(output, titlePolicyId, titleId) > 0n);
      const [holder] = holders;
      // No output holds it: burned. More than one cannot be a title, whose quantity is 1.
      if (holder === undefined || holders.length > 1) return null;
      return { ...forCustody(holder), ref: { txHash: holder.txHash, outputIndex: holder.outputIndex } };
    },
  };
}
