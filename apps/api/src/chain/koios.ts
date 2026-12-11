/*
 * `ChainReader` over Koios's REST interface (https://preprod.koios.rest/api/v1).
 *
 * This file was written from Koios's published interface and is tested against hand-written
 * answers in that shape (test/chain/koios-hand-written). On 11 December 2026 each of the five
 * reads below was run once against Preprod, by hand, on the deployed title validator: the field
 * names held, and the datums it returned decoded. That run found one fault, since corrected:
 * `tx_info` sends an inline datum's bytes only when `_bytecode` is true. Paging past 1,000 rows
 * and the retries have not been seen against Koios.
 *
 *   tip()            GET  /tip
 *   policyAssets()   GET  /policy_asset_list?_asset_policy=…
 *   scriptUtxos()    POST /address_utxos      { _addresses: […], _extended: true }
 *   assetTxs()       GET  /asset_txs?_asset_policy=…&_asset_name=…&_history=true
 *   txUtxos(), tx()  POST /tx_info            { _tx_hashes: […], _assets: true, _bytecode: true, … }
 *
 * Every answer is checked field by field; one that does not have the expected form is a
 * `ChainReadError` and nothing is taken from it. HTTP 429 and 5xx, and a request that gets no
 * answer, are tried again with a growing pause; any other status is an error at once. Lists are
 * read page by page (Koios gives at most 1,000 rows per request).
 */
import { z } from "zod";

import {
  ChainReadError,
  type AssetTx,
  type ChainOutput,
  type ChainReader,
  type ChainTip,
  type ChainTx,
  type PolicyAsset,
} from "./reader.js";

export type Fetch = (
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ status: number; headers: { get(name: string): string | null }; text(): Promise<string> }>;

export type KoiosOptions = {
  /** `https://preprod.koios.rest/api/v1`. */
  baseUrl: string;
  /** A Koios token, sent as a bearer token. Never logged. */
  token?: string;
  /** The HTTP client. Tests pass their own; nothing here opens a connection by itself. */
  fetch: Fetch;
  /** How many times one request is sent at most. Default 4. */
  attempts?: number;
  /** The first pause between tries, in milliseconds; it doubles each time. Default 500. */
  backoffMs?: number;
  /** Waits. Tests pass one that does not. */
  sleep?: (ms: number) => Promise<void>;
  /** How long one request may take, in milliseconds. Default 15,000. */
  timeoutMs?: number;
};

const PAGE = 1000;
/** A pause the server asks for is honoured up to this long. */
const MAX_PAUSE_MS = 30_000;

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const hash32 = hex(32);
const hash28 = hex(28);
const anyHex = z.string().regex(/^(?:[0-9a-f]{2})*$/);
const count = z.number().int().nonnegative();
/** Koios writes amounts as decimal text. */
const amount = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,29})$/)
  .transform((text) => BigInt(text));

const Asset = z.object({ policy_id: hash28, asset_name: anyHex.nullable(), quantity: amount });
const InlineDatum = z.object({ bytes: anyHex.min(2) }).nullable();

const Tip = z.array(z.object({ hash: hash32, block_height: count, abs_slot: count })).length(1);
const PolicyAssets = z.array(z.object({ asset_name: anyHex.nullable(), total_supply: amount }));
const AddressUtxos = z.array(
  z.object({
    tx_hash: hash32,
    tx_index: count,
    address: z.string().min(1),
    value: amount,
    inline_datum: InlineDatum,
    asset_list: z.array(Asset).nullable(),
    is_spent: z.boolean().optional(),
  }),
);
const AssetTxs = z.array(z.object({ tx_hash: hash32, block_height: count }));
const TxInfo = z.array(
  z.object({
    tx_hash: hash32,
    block_hash: hash32,
    block_height: count,
    absolute_slot: count,
    tx_block_index: count,
    /** Seconds since 1970. */
    tx_timestamp: count,
    outputs: z.array(
      z.object({
        payment_addr: z.object({ bech32: z.string().min(1) }),
        tx_hash: hash32,
        tx_index: count,
        value: amount,
        inline_datum: InlineDatum,
        asset_list: z.array(Asset).nullable(),
      }),
    ),
  }),
);

type RawOutput = {
  tx_hash: string;
  tx_index: number;
  value: bigint;
  inline_datum: { bytes: string } | null;
  asset_list: { policy_id: string; asset_name: string | null; quantity: bigint }[] | null;
};

const output = (raw: RawOutput, address: string): ChainOutput => ({
  txHash: raw.tx_hash,
  outputIndex: raw.tx_index,
  address,
  lovelace: raw.value,
  assets: (raw.asset_list ?? []).map((asset) => ({
    policyId: asset.policy_id,
    assetName: asset.asset_name ?? "",
    quantity: asset.quantity,
  })),
  inlineDatum: raw.inline_datum?.bytes ?? null,
});

const HASH = /^[0-9a-f]{64}$/;
const POLICY = /^[0-9a-f]{56}$/;
const NAME = /^(?:[0-9a-f]{2}){0,32}$/;

export function koiosChainReader(options: KoiosOptions): ChainReader {
  const base = options.baseUrl.replace(/\/+$/, "");
  const attempts = options.attempts ?? 4;
  const backoffMs = options.backoffMs ?? 500;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  /** One request, tried again on 429, 5xx and no answer. The endpoint is named in errors; the answer is not. */
  async function request(endpoint: string, query: string, body: unknown): Promise<unknown> {
    const url = `${base}/${endpoint}${query}`;
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    let pause = backoffMs;
    for (let attempt = 1; ; attempt += 1) {
      const last = attempt >= attempts;
      let response: Awaited<ReturnType<Fetch>> | undefined;
      try {
        response = await options.fetch(url, {
          method: body === undefined ? "GET" : "POST",
          headers,
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        if (last) throw new ChainReadError(`Koios ${endpoint}: no answer after ${attempts} tries`);
      }
      if (response !== undefined) {
        const { status } = response;
        if (status >= 200 && status < 300) {
          try {
            return JSON.parse(await response.text()) as unknown;
          } catch {
            throw new ChainReadError(`Koios ${endpoint}: the answer is not JSON`, status);
          }
        }
        const again = status === 429 || status >= 500;
        if (!again || last) throw new ChainReadError(`Koios ${endpoint}: HTTP ${status}`, status);
        const asked = Number(response.headers.get("retry-after"));
        if (Number.isFinite(asked) && asked > 0)
          pause = Math.max(pause, Math.min(asked * 1000, MAX_PAUSE_MS));
      }
      await sleep(pause);
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
    }
  }

  function read<T>(endpoint: string, schema: z.ZodType<T>, answer: unknown): T {
    const parsed = schema.safeParse(answer);
    if (!parsed.success) {
      const where = parsed.error.issues[0]?.path.join(".") ?? "";
      throw new ChainReadError(
        `Koios ${endpoint}: the answer is not in the expected form (at ${where || "the top"})`,
      );
    }
    return parsed.data;
  }

  /** Every row of a list, a page at a time. */
  async function pages<T>(
    endpoint: string,
    query: string,
    body: unknown,
    schema: z.ZodType<T[]>,
  ): Promise<T[]> {
    const rows: T[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const separator = query === "" ? "?" : "&";
      const page = read(
        endpoint,
        schema,
        await request(endpoint, `${query}${separator}offset=${offset}&limit=${PAGE}`, body),
      );
      rows.push(...page);
      if (page.length < PAGE) return rows;
    }
  }

  const must = (value: string, pattern: RegExp, what: string): string => {
    if (!pattern.test(value)) throw new ChainReadError(`${what} is not in the expected form`);
    return value;
  };

  async function tx(hash: string): Promise<ChainTx | null> {
    must(hash, HASH, "a transaction hash");
    const answer = await request("tx_info", "", {
      _tx_hashes: [hash],
      _inputs: false,
      _metadata: false,
      _assets: true,
      _withdrawals: false,
      _certs: false,
      _scripts: true,
      // Without `_bytecode` Koios leaves an inline datum's bytes out (`"bytes": null`) and sends only
      // its JSON form. The datum is decoded from its CBOR, so the bytes are asked for.
      _bytecode: true,
    });
    const [found, ...more] = read("tx_info", TxInfo, answer);
    // Koios answers an unknown transaction with an empty list.
    if (found === undefined) return null;
    if (more.length > 0 || found.tx_hash !== hash)
      throw new ChainReadError("Koios tx_info: the answer is not about the transaction that was asked for");
    return {
      hash: found.tx_hash,
      blockHash: found.block_hash,
      blockHeight: found.block_height,
      slot: found.absolute_slot,
      txIndex: found.tx_block_index,
      blockTime: new Date(found.tx_timestamp * 1000),
      outputs: found.outputs.map((raw) => {
        if (raw.tx_hash !== hash)
          throw new ChainReadError("Koios tx_info: an output belongs to another transaction");
        return output(raw, raw.payment_addr.bech32);
      }),
    };
  }

  return {
    async tip(): Promise<ChainTip> {
      const [tip] = read("tip", Tip, await request("tip", "", undefined));
      if (tip === undefined) throw new ChainReadError("Koios tip: no tip in the answer");
      return { hash: tip.hash, height: tip.block_height, slot: tip.abs_slot };
    },

    async policyAssets(policyId: string): Promise<PolicyAsset[]> {
      must(policyId, POLICY, "a policy ID");
      const rows = await pages("policy_asset_list", `?_asset_policy=${policyId}`, undefined, PolicyAssets);
      return rows.map((row) => ({ assetName: row.asset_name ?? "", quantity: row.total_supply }));
    },

    async scriptUtxos(address: string): Promise<ChainOutput[]> {
      must(address, /^addr_test1[02-9ac-hj-np-z]{50,110}$/, "a test-network address");
      const rows = await pages("address_utxos", "", { _addresses: [address], _extended: true }, AddressUtxos);
      return rows
        .filter((row) => row.is_spent !== true)
        .map((row) => {
          if (row.address !== address)
            throw new ChainReadError("Koios address_utxos: an output is at another address");
          return output(row, row.address);
        });
    },

    async assetTxs(policyId: string, assetName: string): Promise<AssetTx[]> {
      must(policyId, POLICY, "a policy ID");
      must(assetName, NAME, "an asset name");
      const rows = await pages(
        "asset_txs",
        `?_asset_policy=${policyId}&_asset_name=${assetName}&_history=true`,
        undefined,
        AssetTxs,
      );
      // Oldest block first, whatever order Koios sends. Within a block, `tx()` gives the order.
      return rows
        .map((row) => ({ txHash: row.tx_hash, blockHeight: row.block_height }))
        .sort((a, b) => a.blockHeight - b.blockHeight);
    },

    tx,

    async txUtxos(hash: string): Promise<ChainOutput[] | null> {
      return (await tx(hash))?.outputs ?? null;
    },
  };
}
