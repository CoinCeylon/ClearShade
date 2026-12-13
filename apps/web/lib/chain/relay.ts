import { z } from "zod";

/*
 * The read-only chain relay behind /api/chain (server only).
 *
 * Why it exists: Koios's public API does not answer browsers. Its preflight says any origin is
 * welcome, but the real GET and POST answers carry no Access-Control-Allow-Origin header, so the
 * browser discards them (checked on 9 Dec 2026, DESIGN §17).
 *
 * What it will do, and nothing more:
 *   - forward four chain reads to one fixed Koios address: `tip`, `asset_utxos` (who holds a
 *     token now), `asset_txs` (the transactions that moved one token) and `tx_info` (what those
 *     transactions spent and made);
 *   - rebuild the request from validated values, so nothing the caller typed is passed on as-is;
 *   - send no cookie, no authorisation and no caller header upstream, and return none of the
 *     upstream's headers;
 *   - keep each answer for 20 seconds and limit how often one address may ask.
 *
 * It holds no key and reads no session, so it can do nothing a browser could not do itself if
 * Koios allowed it. It is not the platform API: the verify page still takes no facts from the
 * platform.
 */

const DEFAULT_UPSTREAM = "https://preprod.koios.rest/api/v1";
/** Koios's mainnet hosts. This project runs on test networks only. */
const MAINNET_HOSTS = new Set(["api.koios.rest", "koios.rest"]);

/** The fixed Koios address, from the server's KOIOS_URL. A wrong value stops the server at start. */
export function upstreamBase(env: Record<string, string | undefined>): string {
  const raw = env.KOIOS_URL === undefined || env.KOIOS_URL === "" ? DEFAULT_UPSTREAM : env.KOIOS_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Invalid configuration. KOIOS_URL: must be a URL");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:"))
    throw new Error("Invalid configuration. KOIOS_URL: must use https");
  if (url.username || url.password || url.search || url.hash)
    throw new Error("Invalid configuration. KOIOS_URL: must not carry credentials or a query");
  if (MAINNET_HOSTS.has(url.hostname))
    throw new Error("Invalid configuration. KOIOS_URL: must be a test network, not mainnet");
  return url.href.replace(/\/+$/, "");
}

const policyId = z.string().regex(/^[0-9a-fA-F]{56}$/);
const assetName = z.string().regex(/^(?:[0-9a-fA-F]{2}){0,32}$/);

/** The only body `asset_utxos` accepts: one or two tokens. A title view asks for exactly two. */
const AssetUtxosBody = z.strictObject({
  _asset_list: z
    .array(z.tuple([policyId, assetName]))
    .min(1)
    .max(2),
  _extended: z.literal(true).optional(),
});

const txHash = z.string().regex(/^[0-9a-fA-F]{64}$/);

/** How many transactions one `tx_info` call may ask for: one page of a title's history. */
export const MAX_TX_HASHES = 10;

/** The only body `tx_info` accepts: the transactions to read. The relay chooses what is read of each. */
const TxInfoBody = z.strictObject({
  _tx_hashes: z.array(txHash).min(1).max(MAX_TX_HASHES),
});

/** The parts of a transaction the history needs. Asking for these only keeps the answer small. */
const TX_INFO_FIELDS = "tx_hash,block_height,tx_timestamp,tx_block_index,inputs,outputs,assets_minted";

/** Which method each chain read takes. Anything not named here does not exist. */
const ENDPOINTS: Record<string, "GET" | "POST"> = {
  tip: "GET",
  asset_utxos: "POST",
  asset_txs: "GET",
  tx_info: "POST",
};

export type RelayOptions = {
  upstream: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** Requests one address may make per minute. */
  perClientPerMinute?: number;
  /** Requests the relay as a whole may send to Koios per minute, whoever asks. */
  upstreamPerMinute?: number;
  /** Optional Koios token. Sent only upstream, never back to the browser. */
  koiosToken?: string;
};

const CACHE_MS = 20_000;
const WINDOW_MS = 60_000;
// Koios answers most queries in under a second, but a query it has not seen lately can take
// about 20 seconds (measured on 9 Dec 2026), so the wait is longer than is usual for a relay.
const UPSTREAM_TIMEOUT_MS = 25_000;
const MAX_REQUEST_BYTES = 1024;
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_CACHE_ENTRIES = 500;
const MAX_CLIENTS = 10_000;

type Outcome = { status: 200; body: string } | { status: 429 | 502; title: string; retryAfter?: number };

function problem(status: number, title: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ title, status }), {
    status,
    headers: {
      "content-type": "application/problem+json",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...headers,
    },
  });
}

/** Reads a body up to a limit, and gives null when it is longer. */
async function readCapped(stream: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

/** The caller's address as the hosting proxy reports it. Used only to count requests. */
function clientOf(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (forwarded || request.headers.get("x-real-ip")?.trim() || "unknown").slice(0, 64);
}

export function createRelay(options: RelayOptions) {
  const upstream = options.upstream;
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const perClient = options.perClientPerMinute ?? 60;
  const perRelay = options.upstreamPerMinute ?? 240;
  const koiosToken = options.koiosToken?.trim() || undefined;

  const answers = new Map<string, { body: string; at: number }>();
  const inFlight = new Map<string, Promise<Outcome>>();
  const clients = new Map<string, { windowStart: number; count: number }>();
  const relayWindow = { windowStart: 0, count: 0 };

  /** Counts one request and says whether it is within the limit. */
  function allow(counter: { windowStart: number; count: number }, limit: number): boolean {
    if (now() - counter.windowStart >= WINDOW_MS) {
      counter.windowStart = now();
      counter.count = 0;
    }
    counter.count += 1;
    return counter.count <= limit;
  }

  function allowClient(client: string): boolean {
    let counter = clients.get(client);
    if (!counter) {
      // The header that names the caller can be forged; the table must not grow without limit.
      if (clients.size >= MAX_CLIENTS) clients.clear();
      counter = { windowStart: now(), count: 0 };
      clients.set(client, counter);
    }
    return allow(counter, perClient);
  }

  async function askUpstream(path: string, body: string | undefined): Promise<Outcome> {
    if (!allow(relayWindow, perRelay))
      return { status: 429, title: "The chain relay is busy", retryAfter: 20 };
    let response: Response;
    let text: string | null;
    try {
      // Fresh headers only: nothing from the caller's request is copied.
      response = await doFetch(`${upstream}/${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          accept: "application/json",
          ...(koiosToken ? { authorization: `Bearer ${koiosToken}` } : {}),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body }),
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
      });
      if (response.status === 429) {
        const wait = Number(response.headers.get("retry-after"));
        return {
          status: 429,
          title: "Koios is limiting requests",
          retryAfter: Number.isInteger(wait) && wait > 0 && wait <= 300 ? wait : 20,
        };
      }
      if (!response.ok) return { status: 502, title: "Koios did not answer the chain query" };
      text = await readCapped(response.body, MAX_ANSWER_BYTES);
    } catch {
      return { status: 502, title: "Koios could not be reached" };
    }
    if (text === null) return { status: 502, title: "Koios sent an answer that is too large" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 502, title: "Koios sent an answer that is not JSON" };
    }
    // Every call answers with a list. The browser checks every field it uses.
    if (!Array.isArray(parsed)) return { status: 502, title: "Koios sent an unexpected answer" };
    return { status: 200, body: JSON.stringify(parsed) };
  }

  async function answer(path: string, body: string | undefined): Promise<Response> {
    const key = `${path}\n${body ?? ""}`;
    let cached = answers.get(key);
    if (cached && now() - cached.at >= CACHE_MS) {
      answers.delete(key);
      cached = undefined;
    }
    if (!cached) {
      let pending = inFlight.get(key);
      if (!pending) {
        // Callers asking the same thing at the same moment share one upstream request.
        pending = askUpstream(path, body).finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      const outcome = await pending;
      if (outcome.status !== 200)
        return problem(
          outcome.status,
          outcome.title,
          outcome.retryAfter ? { "retry-after": String(outcome.retryAfter) } : {},
        );
      if (!answers.has(key)) {
        if (answers.size >= MAX_CACHE_ENTRIES) {
          const oldest = answers.keys().next();
          if (!oldest.done) answers.delete(oldest.value);
        }
        answers.set(key, { body: outcome.body, at: now() });
      }
      cached = answers.get(key) ?? { body: outcome.body, at: now() };
    }
    return new Response(cached.body, {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=20",
        age: String(Math.max(0, Math.floor((now() - cached.at) / 1000))),
        "x-content-type-options": "nosniff",
      },
    });
  }

  /** The JSON body of a POST, or the refusal to send instead. */
  async function readJson(request: Request): Promise<{ input: unknown } | { refusal: Response }> {
    if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
      return { refusal: problem(415, "The body must be JSON") };
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_REQUEST_BYTES) return { refusal: problem(413, "The body is too large") };
    const text = await readCapped(request.body, MAX_REQUEST_BYTES);
    if (text === null) return { refusal: problem(413, "The body is too large") };
    try {
      return { input: JSON.parse(text) as unknown };
    } catch {
      return { refusal: problem(400, "The body is not JSON") };
    }
  }

  async function handle(request: Request, endpoint: string): Promise<Response> {
    const method = Object.hasOwn(ENDPOINTS, endpoint) ? ENDPOINTS[endpoint] : undefined;
    if (!method) return problem(404, "Unknown chain query");
    if (request.method !== method) return problem(405, "Method not allowed", { allow: method });
    if (!allowClient(clientOf(request)))
      return problem(429, "Too many chain requests. Try again in a minute.", { "retry-after": "60" });

    if (endpoint === "tip") return answer("tip", undefined);

    if (endpoint === "asset_txs") {
      // One token, named in the address. Anything else in the query is refused, not passed on.
      const query = new URL(request.url).searchParams;
      const names = [...query.keys()].sort().join(",");
      const policy = policyId.safeParse(query.get("_asset_policy"));
      const name = assetName.safeParse(query.get("_asset_name"));
      if (names !== "_asset_name,_asset_policy" || !policy.success || !name.success)
        return problem(400, "The query must name one token: _asset_policy and _asset_name");
      return answer(
        `asset_txs?_asset_policy=${policy.data.toLowerCase()}&_asset_name=${name.data.toLowerCase()}&_history=true`,
        undefined,
      );
    }

    const read = await readJson(request);
    if ("refusal" in read) return read.refusal;

    if (endpoint === "tx_info") {
      const parsed = TxInfoBody.safeParse(read.input);
      if (!parsed.success)
        return problem(400, `The body must list one to ${MAX_TX_HASHES} transaction hashes`);
      // In one spelling and one order, so equal questions share a cache entry.
      const hashes = [...new Set(parsed.data._tx_hashes.map((hash) => hash.toLowerCase()))].sort();
      return answer(
        `tx_info?select=${TX_INFO_FIELDS}`,
        JSON.stringify({ _tx_hashes: hashes, _inputs: true, _assets: true, _scripts: true }),
      );
    }

    const parsed = AssetUtxosBody.safeParse(read.input);
    if (!parsed.success)
      return problem(400, "The body must list one or two tokens as [policy ID, asset name]");

    // Rebuilt from the validated values, in one spelling, so equal questions share a cache entry.
    const assets = parsed.data._asset_list.map(([policy, name]) => [
      policy.toLowerCase(),
      name.toLowerCase(),
    ]);
    return answer("asset_utxos", JSON.stringify({ _asset_list: assets, _extended: true }));
  }

  return { handle };
}
