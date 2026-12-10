import { describe, expect, it } from "vitest";

import { checkMidnight, midnightConfig, type Fetch } from "../src/index.js";

const config = midnightConfig("undeployed");

/** A `fetch` that answers per service; a missing answer is a refused connection. */
function services(answers: {
  indexer?: () => Response;
  node?: () => Response;
  proofServer?: () => Response;
}) {
  const asked: { url: string; method: string; body?: unknown }[] = [];
  const fetch: Fetch = (url, init) => {
    asked.push({
      url,
      method: String(init.method),
      ...(init.body ? { body: JSON.parse(init.body as string) as unknown } : {}),
    });
    const answer =
      url === config.indexer ? answers.indexer : url === config.node ? answers.node : answers.proofServer;
    return answer ? Promise.resolve(answer()) : Promise.reject(new TypeError("fetch failed"));
  };
  return { fetch, asked };
}

const json =
  (body: unknown, status = 200) =>
  () =>
    new Response(JSON.stringify(body), { status });
const up = {
  indexer: json({ data: { block: { height: 42 } } }),
  node: json({ jsonrpc: "2.0", result: { peers: 1 } }),
  proofServer: () => new Response("ok", { status: 200 }),
};

describe("checkMidnight", () => {
  it("reports all three services reachable, with the indexer's block height", async () => {
    const { fetch, asked } = services(up);
    const health = await checkMidnight(config, { fetch });
    expect(health).toEqual({
      ok: true,
      indexer: { reachable: true, detail: "the indexer is at block 42", blockHeight: 42 },
      node: { reachable: true, detail: "the node answered (HTTP 200)" },
      proofServer: { reachable: true, detail: "the proof server answered (HTTP 200)" },
    });
    expect(asked.map(({ url, method }) => [url, method]).sort()).toEqual(
      [
        [config.indexer, "POST"],
        [config.node, "POST"],
        [config.proofServer, "GET"],
      ].sort(),
    );
    expect(asked.find(({ url }) => url === config.node)?.body).toMatchObject({ method: "system_health" });
  });

  it("is not ok when one service is down, and says which, without throwing", async () => {
    for (const down of ["indexer", "node", "proofServer"] as const) {
      const { fetch } = services({ ...up, [down]: undefined });
      const health = await checkMidnight(config, { fetch });
      expect(health.ok, down).toBe(false);
      expect(health[down]).toMatchObject({ reachable: false });
      expect(health[down].detail).toMatch(/no connection/);
      for (const other of (["indexer", "node", "proofServer"] as const).filter((name) => name !== down))
        expect(health[other].reachable).toBe(true);
    }
  });

  it("counts any HTTP answer from the node and the proof server, but needs a block from the indexer", async () => {
    const answering = services({
      indexer: json({ data: { block: { height: 7 } } }),
      node: json({ error: "method not found" }, 405),
      proofServer: () => new Response("not found", { status: 404 }),
    });
    expect((await checkMidnight(config, { fetch: answering.fetch })).ok).toBe(true);

    for (const indexer of [
      json({ data: { block: null } }),
      json({ errors: [{ message: "x" }] }),
      json({}, 502),
      // An HTTP error is an error, whatever its body says.
      json({ data: { block: { height: 7 } } }, 500),
    ]) {
      const health = await checkMidnight(config, { fetch: services({ ...up, indexer }).fetch });
      expect(health.ok).toBe(false);
      expect(health.indexer.reachable).toBe(false);
    }
  });

  it("reports a service that does not answer in time", async () => {
    const slow: Fetch = (url, init) =>
      url === config.proofServer
        ? new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
          })
        : services(up).fetch(url, init);
    const health = await checkMidnight(config, { fetch: slow, timeoutMs: 20 });
    expect(health.proofServer).toEqual({ reachable: false, detail: "the proof server: no answer in time" });
    expect(health.ok).toBe(false);
  });

  it("includes the wallet's sync state when asked, and only then", async () => {
    const { fetch } = services(up);
    expect("wallet" in (await checkMidnight(config, { fetch }))).toBe(false);
    expect(await checkMidnight(config, { fetch, walletSynced: () => Promise.resolve(true) })).toMatchObject({
      ok: true,
      wallet: { synced: true },
    });
    expect(await checkMidnight(config, { fetch, walletSynced: () => Promise.resolve(false) })).toMatchObject({
      ok: false,
      wallet: { synced: false, detail: "the wallet is still syncing" },
    });
    expect(
      await checkMidnight(config, { fetch, walletSynced: () => Promise.reject(new Error("seed 0123")) }),
    ).toMatchObject({ ok: false, wallet: { synced: false, detail: "the wallet's state could not be read" } });
  });
});
