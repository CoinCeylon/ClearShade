import { ledger } from "@clearshade/financing-registry/public";
import { ContractState } from "@midnight-ntwrk/compact-runtime";

import type { MidnightNetworkConfig } from "./config.js";
import { MidnightError, MidnightNetworkError } from "./errors.js";
import { blockTimeFromIndexer, snapshotOf, type LedgerSource } from "./reader.js";

/*
 * The registry read from the Midnight indexer, GraphQL API v4, with two plain queries and no
 * wallet, no WebSocket and no Midnight.js provider:
 *
 *   contractAction(address) { state }   the latest contract state, hex-encoded
 *   block { height timestamp }          the latest block
 *
 * The state is decoded with compact-runtime's ContractState and the contract's generated
 * `ledger` function. Without an offset both queries return the latest (indexer 4.4.101).
 */

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export type IndexerOptions = {
  /** Injected in tests. */
  fetch?: Fetch;
  /** How long one query may take. */
  timeoutMs?: number;
};

const CONTRACT_STATE_QUERY = "query ($address: HexEncoded!) { contractAction(address: $address) { state } }";
const LATEST_BLOCK_QUERY = "query { block { height timestamp } }";

function bytesFromHex(hex: string): Uint8Array {
  const digits = hex.startsWith("0x") ? hex.slice(2) : hex;
  if (digits.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(digits))
    throw new MidnightError("midnight_failure", "the indexer's contract state is not hexadecimal");
  const bytes = new Uint8Array(digits.length / 2);
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(digits.slice(2 * i, 2 * i + 2), 16);
  return bytes;
}

/** One GraphQL query. Every way it can fail to answer is a MidnightNetworkError. */
async function query<T>(
  url: string,
  body: { query: string; variables?: Record<string, unknown> },
  { fetch: fetcher = fetch, timeoutMs = 30_000 }: IndexerOptions,
): Promise<T> {
  const failed = (message: string, cause?: unknown) =>
    new MidnightNetworkError(
      `the Midnight indexer ${message}`,
      false,
      cause instanceof Error ? [{ name: cause.name, message: cause.message.slice(0, 300) }] : [],
    );
  let response: Response;
  try {
    response = await fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw failed("did not answer", error);
  }
  if (!response.ok) throw failed(`answered HTTP ${response.status}`);
  let payload: { data?: T | null; errors?: { message?: unknown }[] };
  try {
    payload = (await response.json()) as typeof payload;
  } catch (error) {
    throw failed("answered with something that is not JSON", error);
  }
  if (payload.errors?.length) {
    const first = payload.errors[0]?.message;
    throw failed(`refused the query: ${typeof first === "string" ? first.slice(0, 300) : "no message"}`);
  }
  if (payload.data === undefined || payload.data === null) throw failed("answered without data");
  return payload.data;
}

/** The registry's public state and the block time, from the indexer of `config`. */
export function indexerLedgerSource(
  config: Pick<MidnightNetworkConfig, "indexer">,
  options: IndexerOptions = {},
): LedgerSource {
  return {
    async snapshot(contractAddress) {
      if (!/^(?:[0-9a-fA-F]{2})+$/.test(contractAddress))
        throw new MidnightError("midnight_failure", "a contract address is hexadecimal");
      const data = await query<{ contractAction?: { state?: unknown } | null }>(
        config.indexer,
        { query: CONTRACT_STATE_QUERY, variables: { address: contractAddress } },
        options,
      );
      if (data.contractAction === null || data.contractAction === undefined) return null;
      const state = data.contractAction.state;
      if (typeof state !== "string" || state.length === 0)
        throw new MidnightError("midnight_failure", "the indexer gave a contract action without its state");
      try {
        return snapshotOf(ledger(ContractState.deserialize(bytesFromHex(state)).data));
      } catch (error) {
        if (error instanceof MidnightError) throw error;
        // Another contract at this address, or a state this runtime cannot read.
        throw new MidnightError(
          "midnight_failure",
          `the state at ${contractAddress} could not be read as a financing registry`,
          error instanceof Error ? [{ name: error.name, message: error.message.slice(0, 300) }] : [],
        );
      }
    },

    async latestBlockTime() {
      const data = await query<{ block?: { timestamp?: unknown } | null }>(
        config.indexer,
        { query: LATEST_BLOCK_QUERY },
        options,
      );
      const timestamp = data.block?.timestamp;
      if (typeof timestamp !== "number")
        throw new MidnightNetworkError("the Midnight indexer gave no latest block", false);
      return blockTimeFromIndexer(timestamp);
    },
  };
}
