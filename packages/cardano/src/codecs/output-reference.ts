import { blake2b } from "@noble/hashes/blake2.js";

import { bytesToHex, hexToBytes, toCbor } from "../plutus-cbor.js";
import {
  at,
  constr,
  decodeAs,
  readConstr,
  readSizedBytes,
  readSmallInt,
  sizedBytes,
  smallInteger,
  type PlutusJson,
} from "../plutus-json.js";
import type { OutputReference } from "../types.js";
import { TX_ID_BYTES } from "./sizes.js";

/*
 * `OutputReference` as Plutus V3 has it: `Constr 0 [transaction_id, output_index]`, with the
 * transaction ID as plain bytes (V1 and V2 wrapped it in a constructor of its own).
 */

export function writeOutputReference(ref: OutputReference, path: string): PlutusJson {
  return constr(0, [
    sizedBytes(ref.txHash, TX_ID_BYTES, at(path, "transaction_id")),
    smallInteger(ref.outputIndex, at(path, "output_index"), 0),
  ]);
}

export function readOutputReference(data: unknown, path: string): OutputReference {
  const [txHash, outputIndex] = readConstr(data, 0, 2, path);
  return {
    txHash: readSizedBytes(txHash, TX_ID_BYTES, at(path, "transaction_id")),
    outputIndex: readSmallInt(outputIndex, at(path, "output_index"), 0),
  };
}

export const encodeOutputReference = (ref: OutputReference): PlutusJson => writeOutputReference(ref, "");

export const decodeOutputReference = (data: unknown): OutputReference =>
  decodeAs("OutputReference", data, readOutputReference);

/**
 * The asset name of the title minted by spending `seed`: blake2b-256 of the seed's CBOR
 * (DESIGN §5.4), 32 bytes in hexadecimal. The bytes hashed are exactly
 * `d8799f5820<transaction id><output index>ff`, which is what the title policy hashes on-chain.
 */
export function titleAssetName(seed: OutputReference): string {
  return bytesToHex(blake2b(hexToBytes(toCbor(encodeOutputReference(seed))), { dkLen: 32 }));
}
