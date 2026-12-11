/*
 * What custody needs from outside itself, as interfaces. Each has a real implementation here or in
 * a later issue, and tests pass their own, including hostile ones.
 *
 *   TxDecoder    transaction bytes to the fields the policy checks       tx-decoder.ts (real)
 *   DatumCodec   title datum to and from its exact CBOR                  realDatumCodec (the #24 codecs)
 *   SlotClock    a slot to the moment it begins                          preprodSlotClock (#24's conversion)
 *   ChainReader  what an output reference holds, and where a title is    the chain reader of #32 and #33
 *   KeyWrapper   wraps and unwraps a data key                            envKeyWrapper (keystore.ts); a KMS later
 */
import {
  decodeTitleAction,
  decodeTitleDatum,
  decodeTitleMint,
  encodeTitleAction,
  encodeTitleDatum,
  encodeTitleMint,
  fromCbor,
  PREPROD_SLOT_CONFIG,
  slotToPosixMs,
  toCbor,
  type TitleAction,
  type TitleDatum,
  type TitleMint,
} from "@clearshade/cardano/codecs";

export type OutRef = { txHash: string; outputIndex: number };

export type Asset = { policyId: string; assetName: string; quantity: bigint };

export type DecodedOutput = {
  /** The address bytes, in hexadecimal. */
  address: string;
  lovelace: bigint;
  assets: Asset[];
  datum: { kind: "none" } | { kind: "hash"; hash: string } | { kind: "inline"; cbor: string };
  hasScriptRef: boolean;
};

export type RedeemerPurpose = "spend" | "mint" | "cert" | "reward" | "vote" | "propose";

export type DecodedRedeemer = {
  purpose: RedeemerPurpose;
  /** Which input (in the ledger's sorted order), policy and so on it is for. */
  index: number;
  /** The redeemer's data, as its exact CBOR in hexadecimal. */
  dataCbor: string;
};

/** A transaction, as far as the policy looks at it. Everything here comes from the bytes. */
export type DecodedTx = {
  /** blake2b-256 of the body's bytes exactly as they are in the transaction: what a signature covers. */
  bodyHash: string;
  inputs: OutRef[];
  collateralInputs: OutRef[];
  referenceInputs: OutRef[];
  outputs: DecodedOutput[];
  collateralReturn: DecodedOutput | null;
  fee: bigint;
  /** `invalid_before`, or null. */
  validFromSlot: bigint | null;
  /** `invalid_hereafter` (the TTL), or null when the transaction has no upper bound. */
  validToSlot: bigint | null;
  mint: Asset[];
  requiredSigners: string[];
  /** The body's network ID field, or null when it is left out. */
  networkId: number | null;
  withdrawals: number;
  certificates: number;
  votingProcedures: number;
  proposalProcedures: number;
  /** The body names auxiliary data, or the transaction carries some. */
  auxiliaryData: boolean;
  /** The body sets the treasury value or donates to the treasury. */
  treasury: boolean;
  /** Body fields this reader does not know. A transaction with any is refused. */
  unknownBodyFields: number[];
  scriptDataHash: string | null;
  /** The transaction's script-validity flag. */
  isValid: boolean;
  redeemers: DecodedRedeemer[];
};

export type TxDecoder = {
  /** Reads a transaction from its CBOR in hexadecimal. Throws on anything it cannot read exactly. */
  decode(txCborHex: string): DecodedTx;
};

export type DatumCodec = {
  /** The exact bytes a title output must carry, in hexadecimal. */
  encodeTitleDatum(datum: TitleDatum): string;
  /** Reads a title datum strictly. Throws on anything else. */
  decodeTitleDatum(cborHex: string): TitleDatum;
  /** A spend redeemer of the title validator, in the one canonical encoding. */
  encodeTitleAction(action: TitleAction): string;
  /** A mint redeemer of the title policy, in the one canonical encoding. */
  encodeTitleMint(redeemer: TitleMint): string;
  /** Reads a spend redeemer strictly and gives it back in the canonical encoding. Throws on an unknown one. */
  canonicalTitleAction(cborHex: string): string;
  /** The same for a mint redeemer. */
  canonicalTitleMint(cborHex: string): string;
};

/** The codecs of `@clearshade/cardano` (#24), whose bytes the golden tests hold equal to Aiken's. */
export const realDatumCodec: DatumCodec = {
  encodeTitleDatum: (datum) => toCbor(encodeTitleDatum(datum)),
  decodeTitleDatum: (cborHex) => decodeTitleDatum(fromCbor(cborHex)),
  encodeTitleAction: (action) => toCbor(encodeTitleAction(action)),
  encodeTitleMint: (redeemer) => toCbor(encodeTitleMint(redeemer)),
  canonicalTitleAction: (cborHex) => toCbor(encodeTitleAction(decodeTitleAction(fromCbor(cborHex)))),
  canonicalTitleMint: (cborHex) => toCbor(encodeTitleMint(decodeTitleMint(fromCbor(cborHex)))),
};

export type SlotClock = {
  /** When a slot begins, in POSIX milliseconds. Throws for a slot the network never had. */
  slotToMs(slot: bigint): bigint;
};

/** Cardano Preprod, with the conversion every builder uses (`@clearshade/cardano`). */
export const preprodSlotClock: SlotClock = {
  slotToMs: (slot) => {
    if (slot > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("the slot is out of range");
    return slotToPosixMs(Number(slot), PREPROD_SLOT_CONFIG);
  },
};

export type ChainOutput = {
  /** The address bytes, in hexadecimal. */
  address: string;
  lovelace: bigint;
  assets: Asset[];
  /** The inline datum's CBOR in hexadecimal, or null. */
  inlineDatum: string | null;
};

export type ChainReader = {
  /** What an output reference holds, read from the chain. Null if the chain has no such output. */
  output(ref: OutRef): Promise<ChainOutput | null>;
  /**
   * The unspent output that holds a title's token now, found by the token (never by address), or
   * null if the token does not exist or is burned.
   */
  titleUtxo(titleId: string): Promise<(ChainOutput & { ref: OutRef }) | null>;
};

export type WrappedKey = { wrapped: Buffer; iv: Buffer; tag: Buffer; version: number };

export type KeyWrapper = {
  /** The version of the wrapping key new data keys are wrapped with. */
  readonly version: number;
  wrap(dataKey: Buffer, aad: Buffer): WrappedKey;
  /** Throws if the wrapped key was made with another master key, or was changed. */
  unwrap(wrapped: WrappedKey, aad: Buffer): Buffer;
};
