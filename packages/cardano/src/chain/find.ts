import type { UTxO } from "@meshsdk/core";

import { ChainStateError, type ChainProvider, type DeployedContracts } from "../builders/types.js";
import { tryDecode } from "../codecs/decode.js";
import { decodeRegistryDatum } from "../codecs/registry.js";
import { decodeTitleDatum } from "../codecs/title.js";
import type { OutputReference, RegistryDatum, TitleDatum } from "../types.js";

/*
 * Finding the two kinds of output the builders start from. Each is found by the token that only
 * its validator can put there, never by its address alone: anyone can create an output at a
 * script address with any datum, and such a forgery holds no token (DESIGN §5.6, "Indexing").
 * What the provider answers is checked again here, and the datum is read with the strict codecs.
 */

export const TITLE_ID = /^[0-9a-f]{64}$/;

export type TitleUtxo = {
  /** The title token's asset name. */
  titleId: string;
  /** The policy ID followed by the asset name. */
  unit: string;
  utxo: UTxO;
  ref: OutputReference;
  /** The ADA locked with the title. */
  lovelace: bigint;
  datum: TitleDatum;
};

export type RegistryUtxo = {
  utxo: UTxO;
  ref: OutputReference;
  datum: RegistryDatum;
};

type Reader = { provider: Pick<ChainProvider, "fetchAddressUTxOs">; deployment: DeployedContracts };

const quantityOf = (utxo: UTxO, unit: string): bigint =>
  utxo.output.amount.reduce((sum, asset) => (asset.unit === unit ? sum + BigInt(asset.quantity) : sum), 0n);

/** The one output at `address` that holds exactly one `unit`, with its inline datum's CBOR. */
async function findByToken(reader: Reader, address: string, unit: string, what: string) {
  const answered = await reader.provider.fetchAddressUTxOs(address, unit);
  // The provider was asked for the token; whether each output really holds it is checked here.
  const holding = answered.filter((utxo) => utxo.output.address === address && quantityOf(utxo, unit) > 0n);
  const [utxo] = holding;
  if (!utxo) throw new ChainStateError(`${what} is not on the chain at ${address}`);
  if (holding.length > 1 || quantityOf(utxo, unit) !== 1n)
    throw new ChainStateError(
      `${what}: more than one token is on the chain, which its validator never allows`,
    );
  const others = utxo.output.amount.filter((asset) => asset.unit !== unit && asset.unit !== "lovelace");
  if (others.length > 0) throw new ChainStateError(`${what}: its output holds another token beside it`);
  const cbor = utxo.output.plutusData;
  if (typeof cbor !== "string" || cbor === "")
    throw new ChainStateError(`${what}: its output has no inline datum`);
  return { utxo, cbor, ref: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex } };
}

/**
 * The output that holds the title `titleId` now, with its datum. Found by the title policy token
 * at the title script's address.
 * @throws ChainStateError when the title is not there (never issued, or surrendered), or its
 *   datum is not a title datum
 */
export async function findTitleUtxo(reader: Reader, titleId: string): Promise<TitleUtxo> {
  if (!TITLE_ID.test(titleId))
    throw new ChainStateError("a title ID is 64 hexadecimal characters in lower case");
  const { title } = reader.deployment;
  const unit = `${title.policyId}${titleId}`;
  const { utxo, cbor, ref } = await findByToken(reader, title.address, unit, `title ${titleId}`);
  const decoded = tryDecode(decodeTitleDatum, cbor);
  if (!decoded.ok)
    throw new ChainStateError(`title ${titleId}: its datum cannot be read (${decoded.error.message})`);
  return { titleId, unit, utxo, ref, lovelace: quantityOf(utxo, "lovelace"), datum: decoded.value };
}

/**
 * The registry output, found by its auth NFT at the registry script's address. A copy of the
 * registry without the NFT is not the registry.
 * @throws ChainStateError when it is not there or its datum is not a registry datum
 */
export async function findRegistryUtxo(reader: Reader): Promise<RegistryUtxo> {
  const { registry } = reader.deployment;
  const unit = `${registry.policyId}${registry.assetName}`;
  const { utxo, cbor, ref } = await findByToken(reader, registry.address, unit, "the registry");
  const decoded = tryDecode(decodeRegistryDatum, cbor);
  if (!decoded.ok)
    throw new ChainStateError(`the registry: its datum cannot be read (${decoded.error.message})`);
  return { utxo, ref, datum: decoded.value };
}
