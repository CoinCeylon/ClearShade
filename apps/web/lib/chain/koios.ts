import { z } from "zod";

/*
 * A minimal client for the four Koios calls the verify page needs: the chain tip, the unspent
 * outputs that hold given tokens, the transactions that moved one token, and what those
 * transactions spent and made.
 *
 * Koios's public API does not answer browsers (its responses carry no CORS header; checked on
 * 9 Dec 2026, DESIGN §17), so the calls go through this site's read-only relay at /api/chain,
 * which forwards exactly these four calls and nothing else. No key, token or cookie is involved:
 * the requests are sent without credentials.
 */

const BASE = "/api/chain";

export type ChainFailure = "unreachable" | "rate-limited" | "bad-response";

export class ChainError extends Error {
  override name = "ChainError";
  constructor(
    readonly reason: ChainFailure,
    message: string,
  ) {
    super(message);
  }
}

const TipSchema = z
  .array(z.object({ hash: z.string(), block_height: z.number().int(), block_time: z.number().int() }))
  .length(1);

const UtxoSchema = z.object({
  tx_hash: z.string().regex(/^[0-9a-f]{64}$/),
  tx_index: z.number().int().nonnegative(),
  address: z.string(),
  block_height: z.number().int().nullable(),
  is_spent: z.boolean().optional(),
  // The datum is decoded and checked by the datum readers, not here.
  inline_datum: z.object({ value: z.unknown() }).nullable(),
  asset_list: z
    .array(z.object({ policy_id: z.string(), asset_name: z.string().nullable(), quantity: z.string() }))
    .nullable(),
});

export type Tip = { blockHeight: number; /** Seconds since 1970. */ blockTime: number };

export type AssetUtxo = {
  txHash: string;
  txIndex: number;
  address: string;
  assets: { policyId: string; assetName: string; quantity: string }[];
  /** Plutus data in Koios's JSON form, or null when the output has no inline datum. */
  inlineDatum: unknown;
};

/** One answer from the relay, with the moment the data was read from Koios. */
export type Read<T> = { data: T; readAt: number };

async function call<T>(
  path: string,
  schema: z.ZodType<T>,
  init: RequestInit,
  signal: AbortSignal | undefined,
): Promise<Read<T>> {
  let response: Response;
  try {
    response = await fetch(`${BASE}/${path}`, {
      ...init,
      // No cookie goes to the relay, and the browser's own cache is skipped so `readAt` is true.
      credentials: "omit",
      cache: "no-store",
      headers: { accept: "application/json", ...init.headers },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new ChainError("unreachable", "the chain relay did not answer");
  }
  if (response.status === 429) throw new ChainError("rate-limited", "too many chain requests");
  if (!response.ok) throw new ChainError("unreachable", `the chain relay answered ${response.status}`);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new ChainError("bad-response", "the chain answer was not JSON");
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new ChainError("bad-response", "the chain answer had an unexpected shape");

  // The relay keeps an answer for 20 seconds and says how old it is in the Age header.
  const age = Number(response.headers.get("age") ?? "0");
  return { data: parsed.data, readAt: Date.now() - (Number.isFinite(age) && age > 0 ? age * 1000 : 0) };
}

export async function tip(signal?: AbortSignal): Promise<Read<Tip>> {
  const { data, readAt } = await call("tip", TipSchema, { method: "GET" }, signal);
  const [latest] = data;
  if (!latest) throw new ChainError("bad-response", "the chain answer had no tip");
  return { data: { blockHeight: latest.block_height, blockTime: latest.block_time }, readAt };
}

/** The unspent outputs that hold any of the given tokens, each given as [policy ID, asset name]. */
export async function assetUtxos(
  assets: readonly (readonly [policyId: string, assetName: string])[],
  signal?: AbortSignal,
): Promise<Read<AssetUtxo[]>> {
  const { data, readAt } = await call(
    "asset_utxos",
    z.array(UtxoSchema),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ _asset_list: assets, _extended: true }),
    },
    signal,
  );
  return {
    readAt,
    data: data
      .filter((utxo) => utxo.is_spent !== true)
      .map((utxo) => ({
        txHash: utxo.tx_hash,
        txIndex: utxo.tx_index,
        address: utxo.address,
        assets: (utxo.asset_list ?? []).map((asset) => ({
          policyId: asset.policy_id,
          assetName: asset.asset_name ?? "",
          quantity: asset.quantity,
        })),
        inlineDatum: utxo.inline_datum?.value ?? null,
      })),
  };
}

const hash64 = z.string().regex(/^[0-9a-f]{64}$/);

const AssetTxSchema = z.object({
  tx_hash: hash64,
  block_height: z.number().int().nullable(),
  block_time: z.number().int().nullable(),
});

/** One transaction that moved a token. */
export type AssetTx = { txHash: string; blockHeight: number };

/** Every transaction that minted, moved or burned one token, newest first. */
export async function assetTxs(
  policyId: string,
  assetName: string,
  signal?: AbortSignal,
): Promise<Read<AssetTx[]>> {
  const query = new URLSearchParams({ _asset_policy: policyId, _asset_name: assetName });
  const { data, readAt } = await call(
    `asset_txs?${query.toString()}`,
    z.array(AssetTxSchema),
    { method: "GET" },
    signal,
  );
  return {
    readAt,
    data: data
      // A transaction with no block yet is not history yet.
      .flatMap((tx) =>
        tx.block_height === null ? [] : [{ txHash: tx.tx_hash, blockHeight: tx.block_height }],
      )
      .sort((a, b) => b.blockHeight - a.blockHeight),
  };
}

const TxOutputSchema = z.object({
  tx_hash: hash64,
  tx_index: z.number().int().nonnegative(),
  payment_addr: z.object({ bech32: z.string() }),
  // The datum is decoded and checked by the datum readers, not here.
  inline_datum: z.object({ value: z.unknown() }).nullish(),
  asset_list: z
    .array(z.object({ policy_id: z.string(), asset_name: z.string().nullable(), quantity: z.string() }))
    .nullish(),
});

const TxInfoSchema = z.object({
  tx_hash: hash64,
  block_height: z.number().int(),
  tx_timestamp: z.number().int(),
  tx_block_index: z.number().int().nonnegative(),
  inputs: z.array(TxOutputSchema).nullish(),
  outputs: z.array(TxOutputSchema).nullish(),
  assets_minted: z
    .array(
      z.object({
        policy_id: z.string(),
        asset_name: z.string().nullable(),
        quantity: z.union([z.string(), z.number().int()]),
      }),
    )
    .nullish(),
});

/** An output a transaction spent or made. */
export type TxOutput = AssetUtxo;

export type TxInfo = {
  txHash: string;
  blockHeight: number;
  /** Its place in its block, to order two transactions in one block. */
  blockIndex: number;
  /** Seconds since 1970: the time of the block. */
  time: number;
  inputs: TxOutput[];
  outputs: TxOutput[];
  /** Tokens made (a positive quantity) or burned (a negative one), as whole-number text. */
  minted: { policyId: string; assetName: string; quantity: string }[];
};

function output(raw: z.infer<typeof TxOutputSchema>): TxOutput {
  return {
    txHash: raw.tx_hash,
    txIndex: raw.tx_index,
    address: raw.payment_addr.bech32,
    assets: (raw.asset_list ?? []).map((asset) => ({
      policyId: asset.policy_id,
      assetName: asset.asset_name ?? "",
      quantity: asset.quantity,
    })),
    inlineDatum: raw.inline_datum?.value ?? null,
  };
}

/** What each of up to ten transactions spent, made, minted and burned. */
export async function txInfo(hashes: readonly string[], signal?: AbortSignal): Promise<Read<TxInfo[]>> {
  const { data, readAt } = await call(
    "tx_info",
    z.array(TxInfoSchema),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ _tx_hashes: hashes }),
    },
    signal,
  );
  return {
    readAt,
    data: data.map((tx) => ({
      txHash: tx.tx_hash,
      blockHeight: tx.block_height,
      blockIndex: tx.tx_block_index,
      time: tx.tx_timestamp,
      inputs: (tx.inputs ?? []).map(output),
      outputs: (tx.outputs ?? []).map(output),
      minted: (tx.assets_minted ?? []).map((asset) => ({
        policyId: asset.policy_id,
        assetName: asset.asset_name ?? "",
        quantity: String(asset.quantity),
      })),
    })),
  };
}
