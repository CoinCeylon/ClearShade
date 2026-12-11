/*
 * Reading Cardano (issue #33, DESIGN §5.6). `ChainReader` is everything the platform asks the
 * chain: the worker's indexer and confirmation tracker use all of it, and custody's two reads
 * (custody-reader.ts) are built from it. The API and the worker see only this interface; tests pass
 * a fake. The one real implementation is koios.ts.
 *
 * Bytes are lower-case hexadecimal. An address is the bech32 text the chain provider gives.
 * Lovelace and token quantities are `bigint`. A reader never guesses: an answer it cannot read is
 * a `ChainReadError`, not a default.
 */

/** The reader could not get or could not read an answer. Never carries the answer's content. */
export class ChainReadError extends Error {
  override name = "ChainReadError";
  constructor(
    message: string,
    /** The HTTP status, when there was one. */
    readonly status?: number,
  ) {
    super(message);
  }
}

export type ChainTip = {
  /** The hash of the latest block. */
  hash: string;
  height: number;
  slot: number;
};

export type ChainAsset = { policyId: string; assetName: string; quantity: bigint };

export type ChainOutput = {
  txHash: string;
  outputIndex: number;
  /** bech32, as the provider gives it. */
  address: string;
  lovelace: bigint;
  assets: ChainAsset[];
  /** The inline datum's CBOR, or null when the output has none (or only a datum hash). */
  inlineDatum: string | null;
};

export type ChainTx = {
  hash: string;
  blockHash: string;
  blockHeight: number;
  slot: number;
  /** The transaction's place in its block: with the height, the chain's own order. */
  txIndex: number;
  blockTime: Date;
  outputs: ChainOutput[];
};

/** One asset of a policy and how much of it exists. Zero when every unit was burned. */
export type PolicyAsset = { assetName: string; quantity: bigint };

/** A transaction that moved, minted or burned an asset. */
export type AssetTx = { txHash: string; blockHeight: number };

export type ChainReader = {
  /** The latest block. */
  tip(): Promise<ChainTip>;
  /** Every asset ever minted under a policy, with its current supply. */
  policyAssets(policyId: string): Promise<PolicyAsset[]>;
  /** The unspent outputs at an address. The address is a place to look, never a proof of anything. */
  scriptUtxos(address: string): Promise<ChainOutput[]>;
  /** Every transaction that touched an asset, oldest block first. */
  assetTxs(policyId: string, assetName: string): Promise<AssetTx[]>;
  /** The outputs of a transaction, or null if the chain does not have it. */
  txUtxos(hash: string): Promise<ChainOutput[] | null>;
  /** A transaction with its block, or null if the chain does not have it (never seen, or rolled back). */
  tx(hash: string): Promise<ChainTx | null>;
};

/** How much of one asset an output holds. */
export function quantityOf(output: ChainOutput, policyId: string, assetName: string): bigint {
  let total = 0n;
  for (const asset of output.assets)
    if (asset.policyId === policyId && asset.assetName === assetName) total += asset.quantity;
  return total;
}

/** Every unit an output holds under a policy, whatever the asset names. */
export function policyQuantity(output: ChainOutput, policyId: string): bigint {
  let total = 0n;
  for (const asset of output.assets) if (asset.policyId === policyId) total += asset.quantity;
  return total;
}
