import { fromCbor, PlutusCborError } from "../plutus-cbor.js";
import { DatumDecodeError } from "../plutus-json.js";

/*
 * Reading a datum without throwing. Anyone can create a UTxO at a script address with any datum,
 * so a reader that walks the chain (the indexer, the verify page) must be able to meet bad data
 * and carry on.
 */

export type DecodeResult<T> =
  { ok: true; value: T } | { ok: false; error: DatumDecodeError | PlutusCborError };

/**
 * Runs a decoder on data, or on CBOR in hexadecimal when `input` is a string, and gives the value
 * or the reason it was refused. Only the codecs' own errors are caught: a fault in a program
 * still throws.
 */
export function tryDecode<T>(decode: (data: unknown) => T, input: unknown): DecodeResult<T> {
  try {
    return { ok: true, value: decode(typeof input === "string" ? fromCbor(input) : input) };
  } catch (error) {
    if (error instanceof DatumDecodeError || error instanceof PlutusCborError) return { ok: false, error };
    throw error;
  }
}
