/*
 * What the saga reads from Cardano (#31). The saga never trusts the platform's database for
 * chain state: every fact below comes from a chain provider the bank chose (Koios, in
 * cardano-reader.ts), and tests give a fake chain.
 */
import type { RegistryDatum, TitleDatum } from "@clearshade/cardano/codecs";

import type { OutRef } from "./tx-decode.js";

/** An unspent output, as the chain shows it. */
export type ChainUtxo = {
  ref: OutRef;
  /** The address bytes, in hexadecimal. */
  address: string;
  lovelace: bigint;
  /** Policy ID then asset name, in hexadecimal, to quantity. */
  assets: Map<string, bigint>;
};

/** The output that holds a title's token. */
export type TitleUtxo = ChainUtxo & {
  datum: TitleDatum;
  /** The inline datum's bytes as the chain has them, in hexadecimal. */
  datumCbor: string;
};

export interface ChainReader {
  /**
   * The output holding the title token whose asset name is `titleId`, found by its policy
   * token and never by an address: anyone can put a forged datum at a script address. Null
   * when no unspent output holds the token. Throws when the token is not at the title script's
   * address or its datum cannot be read: that is not a title.
   */
  titleByToken(titleId: string): Promise<TitleUtxo | null>;
  /** The registry, found by its auth NFT. */
  registry(): Promise<{ ref: OutRef; datum: RegistryDatum }>;
  /** How many blocks are on top of a transaction; null when it is not on the chain. */
  confirmations(txHash: string): Promise<number | null>;
  /** The outputs among `refs` as they were created, spent or not. A missing one is not returned. */
  outputs(refs: OutRef[]): Promise<(ChainUtxo & { spent: boolean })[]>;
  /** The slot of the chain's tip. The window of a transaction is judged by this, never by a clock. */
  tipSlot(): Promise<number>;
}

export const refKey = (ref: OutRef): string => `${ref.txHash}#${ref.outputIndex}`;
