import { MAX_CLAIM_LIFE, pureCircuits, toHex, withClaimSecret } from "@clearshade/financing-registry";
import { FinancingRegistrySimulator } from "@clearshade/financing-registry/simulator";
import { describe, expect, it } from "vitest";

import {
  createClaimsReader,
  indexerLedgerSource,
  MidnightError,
  MidnightNetworkError,
  type Fetch,
} from "../src/index.js";
import { memberLeafOf } from "../src/registry-entry.js";
import { SIMULATED_START } from "../src/testing.js";
import { ADMIN_SECRET, BANK_A, CLAIM_SECRET_A, filled, KEY, OTHER_KEY, rejection, WEEK } from "./fixtures.js";

/*
 * The reader against an indexer that is not there: `fetch` is replaced, and the contract state
 * it serves is the real serialised state of a simulated registry, hex-encoded as the indexer's
 * `contractAction.state` is. So the decoding path is the real one; the HTTP exchange is not.
 */

const INDEXER = "http://127.0.0.1:8088/api/v4/graphql";
const ADDRESS = "02".repeat(34);

type Sent = { url: string; query: string; variables?: Record<string, unknown> };

/** A registry with bank A as a member and one claim on KEY, as serialised state. */
async function registryState(): Promise<{ hex: string; registeredAt: bigint }> {
  const simulator = await FinancingRegistrySimulator.deploy({
    admin: { adminSecret: ADMIN_SECRET, claimSecrets: {} },
    parties: { "bank-a": withClaimSecret({ memberSecret: BANK_A, claimSecrets: {} }, KEY, CLAIM_SECRET_A) },
    blockTime: SIMULATED_START,
  });
  await simulator.addMember(memberLeafOf(BANK_A));
  await simulator.as("bank-a").registerClaim(KEY, SIMULATED_START, SIMULATED_START + WEEK);
  return { hex: toHex(simulator.serializedState()), registeredAt: SIMULATED_START };
}

/** A `fetch` that answers GraphQL queries from `answer` and records what it was sent. */
function indexer(answer: (sent: Sent) => unknown, status = 200): { fetch: Fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  return {
    sent,
    fetch: (url, init) => {
      const body = JSON.parse(init.body as string) as { query: string; variables?: Record<string, unknown> };
      const request = { url, ...body };
      sent.push(request);
      expect(init.method).toBe("POST");
      return Promise.resolve(
        new Response(JSON.stringify(answer(request)), {
          status,
          headers: { "content-type": "application/json" },
        }),
      );
    },
  };
}

describe("read_claim_without_wallet", () => {
  it("decodes the indexer's contract state and finds the claim, with nothing but an HTTP query", async () => {
    const { hex, registeredAt } = await registryState();
    const { fetch, sent } = indexer(() => ({ data: { contractAction: { state: hex } } }));
    const reader = createClaimsReader(indexerLedgerSource({ indexer: INDEXER }, { fetch }), ADDRESS);

    const claim = await reader.readClaim(KEY);
    expect(claim).toMatchObject({ registeredAt, expiresAt: registeredAt + WEEK });
    expect(toHex(claim?.ownerCommitment ?? filled(0))).toBe(
      toHex(pureCircuits.ownerCommitment(CLAIM_SECRET_A)),
    );
    expect(await reader.readClaim(OTHER_KEY)).toBeNull();
    expect(await reader.readRegistry()).toMatchObject({
      maxClaimLife: MAX_CLAIM_LIFE,
      memberCount: 1n,
      claimCount: 1n,
    });
    expect(await reader.memberIndex(memberLeafOf(BANK_A))).toBe(0n);

    // What was asked: the latest contract action of that address, at the indexer's v4 endpoint.
    expect(sent[0]).toEqual({
      url: INDEXER,
      query: "query ($address: HexEncoded!) { contractAction(address: $address) { state } }",
      variables: { address: ADDRESS },
    });
  });

  it("accepts the state with a 0x prefix and in upper case", async () => {
    const { hex } = await registryState();
    const { fetch } = indexer(() => ({ data: { contractAction: { state: `0x${hex.toUpperCase()}` } } }));
    const source = indexerLedgerSource({ indexer: INDEXER }, { fetch });
    expect((await source.snapshot(ADDRESS))?.claim(KEY)).not.toBeNull();
  });

  it("reports no contract at the address as null, which the reader turns into an error", async () => {
    const { fetch } = indexer(() => ({ data: { contractAction: null } }));
    const source = indexerLedgerSource({ indexer: INDEXER }, { fetch });
    expect(await source.snapshot(ADDRESS)).toBeNull();
    await expect(createClaimsReader(source, ADDRESS).readClaim(KEY)).rejects.toThrow(/no financing registry/);
  });
});

describe("the latest block time", () => {
  it("is asked for with one query and converted to seconds", async () => {
    const { fetch, sent } = indexer(() => ({
      data: { block: { height: 42, timestamp: 1_796_903_942_587 } },
    }));
    const source = indexerLedgerSource({ indexer: INDEXER }, { fetch });
    expect(await source.latestBlockTime()).toBe(1_796_903_942n);
    expect(sent).toEqual([{ url: INDEXER, query: "query { block { height timestamp } }" }]);
  });

  it("is right whether the indexer reports milliseconds or seconds", async () => {
    const { fetch } = indexer(() => ({ data: { block: { height: 42, timestamp: 1_796_903_942 } } }));
    expect(await indexerLedgerSource({ indexer: INDEXER }, { fetch }).latestBlockTime()).toBe(1_796_903_942n);
  });

  it("fails when the indexer has no latest block", async () => {
    for (const data of [{ block: null }, { block: {} }, { block: { timestamp: "1796903942" } }]) {
      const { fetch } = indexer(() => ({ data }));
      await expect(
        indexerLedgerSource({ indexer: INDEXER }, { fetch }).latestBlockTime(),
      ).rejects.toBeInstanceOf(MidnightNetworkError);
    }
  });
});

describe("an indexer that does not answer as it should", () => {
  const source = (fetch: Fetch) => indexerLedgerSource({ indexer: INDEXER }, { fetch, timeoutMs: 50 });

  it("is a network error when nothing answers", async () => {
    const error = await rejection(
      source(() => Promise.reject(new TypeError("fetch failed"))).snapshot(ADDRESS),
    );
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error).toMatchObject({ submitted: false, message: "the Midnight indexer did not answer" });
  });

  it("is a network error on an HTTP error", async () => {
    const { fetch } = indexer(() => ({ message: "upstream" }), 503);
    const error = await rejection(source(fetch).snapshot(ADDRESS));
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error.message).toBe("the Midnight indexer answered HTTP 503");
  });

  it("is a network error when the query is refused", async () => {
    const { fetch } = indexer(() => ({
      errors: [{ message: "Query has too many fields: 20. Max fields: 10." }],
    }));
    const error = await rejection(source(fetch).latestBlockTime());
    expect(error).toBeInstanceOf(MidnightNetworkError);
    expect(error.message).toMatch(/refused the query: Query has too many fields/);
  });

  it("is a network error when the answer is not JSON or carries no data", async () => {
    const notJson: Fetch = () => Promise.resolve(new Response("<html>gateway</html>", { status: 200 }));
    expect(await rejection(source(notJson).snapshot(ADDRESS))).toBeInstanceOf(MidnightNetworkError);
    const { fetch } = indexer(() => ({ data: null }));
    expect((await rejection(source(fetch).snapshot(ADDRESS))).message).toBe(
      "the Midnight indexer answered without data",
    );
  });

  it("gives up on a query that takes too long", async () => {
    const slow: Fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
      });
    const error = await rejection(source(slow).latestBlockTime());
    expect(error).toBeInstanceOf(MidnightNetworkError);
  });

  it("refuses a state that is not a financing registry, without calling it 'no claim'", async () => {
    for (const state of ["zz", "abc", "00", "deadbeef".repeat(8), ""]) {
      const { fetch } = indexer(() => ({ data: { contractAction: { state } } }));
      const error = await rejection(source(fetch).snapshot(ADDRESS));
      expect(error, state).toBeInstanceOf(MidnightError);
      expect(error).not.toBeInstanceOf(MidnightNetworkError);
    }
    const { fetch } = indexer(() => ({ data: { contractAction: {} } }));
    expect((await rejection(source(fetch).snapshot(ADDRESS))).message).toMatch(/without its state/);
  });

  it("asks nothing for an address that is not hexadecimal", async () => {
    const { fetch, sent } = indexer(() => ({ data: { contractAction: null } }));
    for (const address of ["", "xyz", "abc", "sim-contract-1", '02" } evil'])
      await expect(source(fetch).snapshot(address)).rejects.toThrow(/a contract address is hexadecimal/);
    expect(sent).toHaveLength(0);
  });
});
