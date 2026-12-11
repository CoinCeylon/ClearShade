/*
 * A Cardano chain and a deployer wallet for the deploy tests. Both hold what a test puts in them
 * and send nothing anywhere: the chain records every submitted transaction, reads its outputs
 * straight from the CBOR, and "confirms" it only when the test lets it. The wallet "signs" by
 * handing the transaction back unchanged, so no key exists here at all.
 *
 * Every hash is a made-up constant (the same byte repeated).
 */
import {
  DEFAULT_PROTOCOL_PARAMETERS,
  pubKeyAddress,
  resolveTxHash,
  serializeAddressObj,
  type Protocol,
  type UTxO,
} from "@meshsdk/core";

import type { DeployChain, DeployWallet } from "../src/lib/reference-script.js";

// --- CBOR, read just far enough to see a transaction's outputs ----------------------------------

export type Cbor =
  | { kind: "uint"; value: bigint }
  | { kind: "nint"; value: bigint }
  | { kind: "bytes"; hex: string }
  | { kind: "text"; hex: string }
  | { kind: "array"; items: Cbor[] }
  | { kind: "map"; entries: [Cbor, Cbor][] }
  | { kind: "tag"; tag: bigint; item: Cbor }
  | { kind: "simple"; value: bigint };

/** Decodes one CBOR item given in hexadecimal. Indefinite lengths are read too. */
export function decodeCbor(hex: string): Cbor {
  const bytes = Buffer.from(hex, "hex");
  let at = 0;
  const BREAK = Symbol("break");

  const argument = (info: number): bigint => {
    if (info < 24) return BigInt(info);
    const width = { 24: 1, 25: 2, 26: 4, 27: 8 }[info];
    if (width === undefined) throw new Error(`CBOR additional information ${info} is not read here`);
    let value = 0n;
    for (let index = 0; index < width; index += 1) value = (value << 8n) | BigInt(bytes[at + index] ?? 0);
    at += width;
    return value;
  };
  const take = (length: number): string => {
    const slice = bytes.subarray(at, at + length).toString("hex");
    at += length;
    return slice;
  };

  const item = (): Cbor | typeof BREAK => {
    const head = bytes[at];
    if (head === undefined) throw new Error("CBOR ends early");
    at += 1;
    const major = head >> 5;
    const info = head & 31;
    if (major === 7 && info === 31) return BREAK;
    const indefinite = info === 31;
    const many = (): Cbor[] => {
      const items: Cbor[] = [];
      if (indefinite) for (let next = item(); next !== BREAK; next = item()) items.push(next);
      else for (let count = argument(info); count > 0n; count -= 1n) items.push(must());
      return items;
    };
    switch (major) {
      case 0:
        return { kind: "uint", value: argument(info) };
      case 1:
        return { kind: "nint", value: -1n - argument(info) };
      case 2:
      case 3: {
        const hexOf = indefinite
          ? many()
              .map((chunk) => (chunk.kind === "bytes" || chunk.kind === "text" ? chunk.hex : ""))
              .join("")
          : take(Number(argument(info)));
        return major === 2 ? { kind: "bytes", hex: hexOf } : { kind: "text", hex: hexOf };
      }
      case 4:
        return { kind: "array", items: many() };
      case 5: {
        const entries: [Cbor, Cbor][] = [];
        if (indefinite) for (let key = item(); key !== BREAK; key = item()) entries.push([key, must()]);
        else for (let count = argument(info); count > 0n; count -= 1n) entries.push([must(), must()]);
        return { kind: "map", entries };
      }
      case 6:
        return { kind: "tag", tag: argument(info), item: must() };
      default:
        return { kind: "simple", value: argument(info) };
    }
  };
  const must = (): Cbor => {
    const next = item();
    if (next === BREAK) throw new Error("CBOR break where an item was expected");
    return next;
  };
  return must();
}

/** The value under an unsigned-integer key of a CBOR map. */
export function field(map: Cbor, key: number): Cbor | undefined {
  if (map.kind !== "map") throw new Error("not a CBOR map");
  return map.entries.find(([k]) => k.kind === "uint" && k.value === BigInt(key))?.[1];
}

export type TxOutputSeen = {
  /** The address bytes in hexadecimal: header byte, then the payment credential. */
  addressHex: string;
  lovelace: bigint;
  /** The script language tag and the script bytes of a reference script, when the output has one. */
  referenceScript: { language: bigint; scriptHex: string } | null;
};

/** The outputs of a transaction given in hexadecimal, in order. */
export function outputsOf(txHex: string): TxOutputSeen[] {
  const tx = decodeCbor(txHex);
  if (tx.kind !== "array" || !tx.items[0]) throw new Error("not a transaction");
  const outputs = field(tx.items[0], 1);
  if (outputs?.kind !== "array") throw new Error("the transaction body has no outputs");
  return outputs.items.map((output) => {
    // An output is a map, or (the older form, which builders still write for plain outputs) an array.
    const legacy = output.kind === "array";
    const address = legacy ? output.items[0] : field(output, 0);
    const value = legacy ? output.items[1] : field(output, 1);
    const scriptRef = legacy ? undefined : field(output, 3);
    if (address?.kind !== "bytes" || !value) throw new Error("an output in a form this reader does not know");
    const coin = value.kind === "array" ? value.items[0] : value;
    if (coin?.kind !== "uint") throw new Error("an output without a lovelace amount");
    let referenceScript: TxOutputSeen["referenceScript"] = null;
    if (scriptRef) {
      // script_ref = #6.24(bytes .cbor [language, script bytes])
      if (scriptRef.kind !== "tag" || scriptRef.tag !== 24n || scriptRef.item.kind !== "bytes")
        throw new Error("a reference script in a form this reader does not know");
      const inner = decodeCbor(scriptRef.item.hex);
      const [language, script] = inner.kind === "array" ? inner.items : [];
      if (language?.kind !== "uint" || script?.kind !== "bytes")
        throw new Error("a reference script in a form this reader does not know");
      referenceScript = { language: language.value, scriptHex: script.hex };
    }
    return { addressHex: address.hex, lovelace: coin.value, referenceScript };
  });
}

// --- bech32, to compare an address as text with address bytes ----------------------------------

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

/** The bytes of a bech32 address, in hexadecimal. The checksum is not checked: the fixtures are made here. */
export function addressHex(bech32: string): string {
  const data = bech32.slice(bech32.lastIndexOf("1") + 1, -6);
  let buffer = 0;
  let bits = 0;
  const bytes: number[] = [];
  for (const character of data) {
    const word = CHARSET.indexOf(character);
    if (word < 0) throw new Error(`"${bech32}" is not bech32`);
    buffer = (buffer << 5) | word;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 255);
    }
  }
  return Buffer.from(bytes).toString("hex");
}

// --- The chain and the wallet -------------------------------------------------------------------

/** The deployer of the tests: an enterprise key address made from a constant, with no key behind it. */
export const DEPLOYER_ADDRESS = serializeAddressObj(pubKeyAddress("d0".repeat(28)), 0);

export function adaUtxo(lovelace: bigint, index = 0, address = DEPLOYER_ADDRESS): UTxO {
  return {
    input: { txHash: "e1".repeat(32), outputIndex: index },
    output: { address, amount: [{ unit: "lovelace", quantity: lovelace.toString() }] },
  };
}

export type FakeChain = DeployChain & {
  /** Every transaction given to `submitTx`, in order. */
  submitted: string[];
  /** What happened, in order: `submit <hash>`, `confirmed <hash>`. A test adds its own entries. */
  events: string[];
  /** Whether a submitted transaction ever gets into a block. */
  confirms: boolean;
  /** The outputs on the chain, by address bytes. */
  ledger: Map<string, { txHash: string; outputIndex: number; lovelace: bigint }[]>;
  /** Fetcher methods that were called, by name. */
  calls: string[];
};

/** A chain that holds what was submitted to it and confirmed, and nothing else. */
export function fakeChain(protocol: Protocol = DEFAULT_PROTOCOL_PARAMETERS): FakeChain {
  const pending = new Map<string, TxOutputSeen[]>();
  const notServed = (name: string) => () => {
    chain.calls.push(name);
    return Promise.reject(new Error(`the fake chain does not serve ${name}`));
  };
  const chain: FakeChain = {
    submitted: [],
    events: [],
    confirms: true,
    ledger: new Map(),
    calls: [],

    fetchProtocolParameters: () => {
      chain.calls.push("fetchProtocolParameters");
      return Promise.resolve(protocol);
    },
    fetchAddressUTxOs: (address) => {
      chain.calls.push("fetchAddressUTxOs");
      const held = chain.ledger.get(addressHex(address)) ?? [];
      return Promise.resolve(
        held.map(({ txHash, outputIndex, lovelace }) => ({
          input: { txHash, outputIndex },
          output: { address, amount: [{ unit: "lovelace", quantity: lovelace.toString() }] },
        })),
      );
    },
    submitTx: (tx) => {
      const txHash = resolveTxHash(tx);
      chain.submitted.push(tx);
      chain.events.push(`submit ${txHash}`);
      pending.set(txHash, outputsOf(tx));
      return Promise.resolve(txHash);
    },
    onTxConfirmed: (txHash, callback) => {
      const outputs = pending.get(txHash);
      if (!chain.confirms || !outputs) return;
      setTimeout(() => {
        outputs.forEach((output, outputIndex) => {
          const held = chain.ledger.get(output.addressHex) ?? [];
          held.push({ txHash, outputIndex, lovelace: output.lovelace });
          chain.ledger.set(output.addressHex, held);
        });
        pending.delete(txHash);
        chain.events.push(`confirmed ${txHash}`);
        callback();
      }, 0);
    },

    fetchAccountInfo: notServed("fetchAccountInfo"),
    fetchAddressTxs: notServed("fetchAddressTxs"),
    fetchAssetAddresses: notServed("fetchAssetAddresses"),
    fetchAssetMetadata: notServed("fetchAssetMetadata"),
    fetchBlockInfo: notServed("fetchBlockInfo"),
    fetchCollectionAssets: notServed("fetchCollectionAssets"),
    fetchCostModels: notServed("fetchCostModels"),
    fetchTxInfo: notServed("fetchTxInfo"),
    fetchUTxOs: notServed("fetchUTxOs"),
    fetchGovernanceProposal: notServed("fetchGovernanceProposal"),
    get: notServed("get"),
  };
  return chain;
}

export type FakeWallet = DeployWallet & {
  /** Every transaction given to `signTx`, in order. */
  signed: string[];
};

/** A deployer that holds the given UTxOs and "signs" by returning the transaction unchanged. */
export function fakeWallet(utxos: UTxO[] = [adaUtxo(500_000_000n)]): FakeWallet {
  const signed: string[] = [];
  return {
    address: DEPLOYER_ADDRESS,
    signed,
    wallet: {
      getUtxos: () => Promise.resolve(utxos),
      signTx: (unsignedTx) => {
        signed.push(unsignedTx);
        return Promise.resolve(unsignedTx);
      },
    },
  };
}
