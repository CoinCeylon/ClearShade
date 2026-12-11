/*
 * The saga's view of Cardano, read from Koios (#31). The issue names Blockfrost; the design and
 * the rest of the project read Cardano through Koios (DESIGN §15.1), so this does too.
 *
 * Nothing here is taken from the platform. Titles and the registry are found by their policy
 * tokens, never by an address alone: anyone can put a forged datum at a script address, but
 * only the validator can put the token there.
 *
 * Koios answers used here (API v1): POST /asset_utxos, POST /utxo_info, POST /tx_status and
 * GET /tip. Their shapes are read with zod and anything unexpected is an error, not a guess.
 */
import {
  decodeRegistryDatum,
  decodeTitleDatum,
  fromCbor,
  REGISTRY_ASSET_NAME,
  type RegistryDatum,
  type TitleDatum,
} from "@clearshade/cardano/codecs";
import { z } from "zod";

import { addressHex } from "./address.js";
import type { ChainReader, ChainUtxo, TitleUtxo } from "./reader.js";
import type { OutRef } from "./tx-decode.js";

/** The token exists but is not what it should be: wrong address, no datum, a datum that is not one. */
export class NotATitle extends Error {
  readonly code = "not_a_title";
  constructor(what: string) {
    super(`not a title: ${what}`);
    this.name = "NotATitle";
  }
}

export class ChainReadError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`the chain could not be read: ${code}`);
    this.name = "ChainReadError";
    this.code = code;
  }
}

const quantity = z
  .union([z.string().regex(/^\d+$/), z.number().int().nonnegative()])
  .transform((value) => BigInt(value));
const hash32 = z.string().regex(/^[0-9a-f]{64}$/);

const KoiosUtxo = z.looseObject({
  tx_hash: hash32,
  tx_index: z.number().int().nonnegative(),
  address: z.string().min(1),
  value: quantity,
  inline_datum: z
    .looseObject({ bytes: z.string().regex(/^(?:[0-9a-f]{2})+$/) })
    .nullable()
    .optional(),
  asset_list: z
    .array(
      z.looseObject({
        policy_id: z.string().regex(/^[0-9a-f]{56}$/),
        asset_name: z
          .string()
          .regex(/^(?:[0-9a-f]{2})*$/)
          .nullable(),
        quantity,
      }),
    )
    .nullable()
    .optional(),
  is_spent: z.boolean().optional(),
});
type KoiosUtxo = z.infer<typeof KoiosUtxo>;

const TxStatus = z.array(z.looseObject({ tx_hash: hash32, num_confirmations: z.number().int().nullable() }));
const Tip = z
  .array(z.looseObject({ abs_slot: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]) }))
  .min(1);

export type KoiosFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type CardanoReaderOptions = {
  koiosUrl: string;
  koiosApiToken?: string | undefined;
  /** The title validator's hash, which is the title policy ID. */
  titlePolicyId: string;
  /** The title script's address, as bech32 text. */
  titleAddress: string;
  registryPolicyId: string;
  registryAddress: string;
  fetch?: KoiosFetch;
  timeoutMs?: number;
};

function toUtxo(utxo: KoiosUtxo): ChainUtxo & { spent: boolean } {
  const assets = new Map<string, bigint>();
  for (const asset of utxo.asset_list ?? [])
    assets.set(asset.policy_id + (asset.asset_name ?? ""), asset.quantity);
  return {
    ref: { txHash: utxo.tx_hash, outputIndex: utxo.tx_index },
    address: addressHex(utxo.address),
    lovelace: utxo.value,
    assets,
    spent: utxo.is_spent ?? false,
  };
}

export function createCardanoReader(options: CardanoReaderOptions): ChainReader {
  const fetcher = options.fetch ?? fetch;
  const base = options.koiosUrl.replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 15_000;
  const titleAddress = addressHex(options.titleAddress);
  const registryAddress = addressHex(options.registryAddress);

  async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
    let response;
    try {
      response = await fetcher(`${base}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(options.koiosApiToken ? { authorization: `Bearer ${options.koiosApiToken}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ChainReadError("koios_unreachable");
    }
    if (!response.ok) throw new ChainReadError(`koios_http_${response.status}`);
    return response.json();
  }

  const parse = <T>(schema: z.ZodType<T>, value: unknown, what: string): T => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ChainReadError(`koios_unexpected_${what}`);
    return parsed.data;
  };

  /** The one unspent output holding one unit of a token, with its inline datum. */
  async function tokenHolder(
    policyId: string,
    assetName: string,
  ): Promise<(KoiosUtxo & { datum: string | null }) | null> {
    const found = parse(
      z.array(KoiosUtxo),
      await call("POST", "/asset_utxos", { _asset_list: [[policyId, assetName]], _extended: true }),
      "asset_utxos",
    ).filter((utxo) => utxo.is_spent !== true);
    if (found.length === 0) return null;
    // A token minted once sits in one output. Two would mean the policy is not what it should be.
    const [utxo] = found;
    if (found.length !== 1 || utxo === undefined) throw new NotATitle("the token is in more than one output");
    const held = (utxo.asset_list ?? []).find(
      (asset) => asset.policy_id === policyId && (asset.asset_name ?? "") === assetName,
    );
    if (held?.quantity !== 1n) throw new NotATitle("the output does not hold exactly one of the token");
    return { ...utxo, datum: utxo.inline_datum?.bytes ?? null };
  }

  return {
    async titleByToken(titleId): Promise<TitleUtxo | null> {
      if (!/^[0-9a-f]{64}$/.test(titleId)) throw new NotATitle("the title ID is not 32 bytes");
      const holder = await tokenHolder(options.titlePolicyId, titleId);
      if (holder === null) return null;
      const utxo = toUtxo(holder);
      if (utxo.address !== titleAddress)
        throw new NotATitle("the token is not at the title script's address");
      if (holder.datum === null) throw new NotATitle("the output has no inline datum");
      let datum: TitleDatum;
      try {
        datum = decodeTitleDatum(fromCbor(holder.datum));
      } catch {
        throw new NotATitle("the datum is not a title datum");
      }
      return {
        ref: utxo.ref,
        address: utxo.address,
        lovelace: utxo.lovelace,
        assets: utxo.assets,
        datum,
        datumCbor: holder.datum,
      };
    },

    async registry(): Promise<{ ref: OutRef; datum: RegistryDatum }> {
      const holder = await tokenHolder(options.registryPolicyId, REGISTRY_ASSET_NAME);
      if (holder === null) throw new ChainReadError("registry_not_found");
      const utxo = toUtxo(holder);
      if (utxo.address !== registryAddress || holder.datum === null)
        throw new ChainReadError("registry_not_at_its_script");
      try {
        return { ref: utxo.ref, datum: decodeRegistryDatum(fromCbor(holder.datum)) };
      } catch {
        throw new ChainReadError("registry_datum_unreadable");
      }
    },

    async confirmations(txHash) {
      const [status] = parse(
        TxStatus,
        await call("POST", "/tx_status", { _tx_hashes: [txHash] }),
        "tx_status",
      ).filter((entry) => entry.tx_hash === txHash);
      return status?.num_confirmations ?? null;
    },

    async outputs(refs) {
      if (refs.length === 0) return [];
      const wanted = new Set(refs.map((ref) => `${ref.txHash}#${ref.outputIndex}`));
      return parse(
        z.array(KoiosUtxo),
        await call("POST", "/utxo_info", { _utxo_refs: [...wanted], _extended: true }),
        "utxo_info",
      )
        .filter((utxo) => wanted.has(`${utxo.tx_hash}#${utxo.tx_index}`))
        .map(toUtxo);
    },

    async tipSlot() {
      const [tip] = parse(Tip, await call("GET", "/tip"), "tip");
      const slot = Number(tip?.abs_slot);
      if (!Number.isSafeInteger(slot) || slot < 0) throw new ChainReadError("koios_unexpected_tip");
      return slot;
    },
  };
}
