import { MANAGED_DIR } from "@clearshade/financing-registry/public";
import { z } from "zod";

/*
 * Where a Midnight network is reached (#29). Two presets, both test networks: the local
 * `undeployed` network of infra/docker-compose.yml and Midnight Preview. There is no preset
 * for any other network, and none can be configured.
 */

export const MIDNIGHT_NETWORKS = ["undeployed", "preview"] as const;
export type MidnightNetwork = (typeof MIDNIGHT_NETWORKS)[number];

const httpUrl = z.url({ protocol: /^https?$/ });
const wsUrl = z.url({ protocol: /^wss?$/ });

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
const PROOF_SERVER_RULE =
  "the proof server sees private inputs and must be on this machine (127.0.0.1), or on a host named in PROOF_SERVER_ALLOWED_HOSTS";

/**
 * Whether a host can only be reached inside a network its operator controls: a private IPv4 or
 * IPv6 address, or a name with no dot (a container or service name, which no public resolver
 * answers). A public address and a dotted DNS name are never private, whatever a list says.
 */
export function isPrivateHost(host: string): boolean {
  if (LOOPBACK_HOSTS.has(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number) as [number, number];
    if (ipv4.slice(1).some((part) => Number(part) > 255)) return false;
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  // Unique local addresses, fc00::/7, in the bracketed form a URL uses.
  if (host.startsWith("[")) return /^\[f[cd][0-9a-f]{2}:[0-9a-f:]+\]$/i.test(host);
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(host) && !/^\d+$/.test(host);
}

/**
 * The extra proof-server hosts a deployment allows, from PROOF_SERVER_ALLOWED_HOSTS: host names
 * separated by commas, empty by default. For a bank node in a container, whose proof server is
 * another container beside it. An entry that is not private is refused, never ignored.
 */
export function parseProofServerHosts(value: string | undefined): string[] {
  const hosts = (value ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => host !== "");
  for (const host of hosts)
    if (!isPrivateHost(host))
      throw new Error(
        "PROOF_SERVER_ALLOWED_HOSTS may list only container host names (no dot) and private addresses: the proof server sees private inputs",
      );
  return [...new Set(hosts)];
}

/** The proof-server rule: this machine, or a private host the deployment named. Never a public address. */
const proofServerUrl = (allowedHosts: readonly string[]) =>
  httpUrl.refine(
    (url) => {
      const host = new URL(url).hostname.toLowerCase();
      return LOOPBACK_HOSTS.has(host) || (allowedHosts.includes(host) && isPrivateHost(host));
    },
    { message: PROOF_SERVER_RULE },
  );

/** The configuration schema for a deployment that allows `proofServerHosts` beside loopback. */
export const midnightNetworkConfigSchema = (proofServerHosts: readonly string[] = []) =>
  z.strictObject({
    /** The network ID string Midnight.js and the wallet are given. */
    networkId: z.enum(MIDNIGHT_NETWORKS),
    node: httpUrl,
    nodeWS: wsUrl,
    /** The indexer's GraphQL endpoint, API v4. */
    indexer: httpUrl,
    indexerWS: wsUrl,
    /**
     * The proof server. It receives the witnesses' output (member secret, claim secret), so it
     * must run beside its caller on a network the bank controls: this machine by default, or a
     * private host the deployment allows by name.
     */
    proofServer: proofServerUrl(proofServerHosts),
    /** The compiled contract: keys, ZKIR and the manifest. */
    zkConfigPath: z.string().min(1),
    /** The faucet for test tokens, or "" when the network has none. */
    faucet: z.union([z.literal(""), httpUrl]),
    /** An explorer link for a transaction, with `{hash}` for its hash; "" when there is no explorer. */
    explorerTxUrl: z.union([z.literal(""), httpUrl.refine((url) => url.includes("{hash}"), "needs {hash}")]),
  });

/** The schema with no extra proof-server host: loopback only. */
export const MidnightNetworkConfigSchema = midnightNetworkConfigSchema();
export type MidnightNetworkConfig = z.infer<typeof MidnightNetworkConfigSchema>;

const LOCAL_PROOF_SERVER = "http://127.0.0.1:6300";

const PRESETS: Record<MidnightNetwork, Omit<MidnightNetworkConfig, "zkConfigPath">> = {
  // infra/docker-compose.yml (`pnpm infra:up`)
  undeployed: {
    networkId: "undeployed",
    node: "http://127.0.0.1:9944",
    nodeWS: "ws://127.0.0.1:9944",
    indexer: "http://127.0.0.1:8088/api/v4/graphql",
    indexerWS: "ws://127.0.0.1:8088/api/v4/graphql/ws",
    proofServer: LOCAL_PROOF_SERVER,
    faucet: "",
    explorerTxUrl: "",
  },
  preview: {
    networkId: "preview",
    node: "https://rpc.preview.midnight.network",
    nodeWS: "wss://rpc.preview.midnight.network",
    indexer: "https://indexer.preview.midnight.network/api/v4/graphql",
    indexerWS: "wss://indexer.preview.midnight.network/api/v4/graphql/ws",
    proofServer: LOCAL_PROOF_SERVER,
    faucet: "https://faucet.preview.midnight.network/",
    // The host is from the Midnight docs; the path is still to be confirmed with a real
    // Preview transaction (the same note stands in .env.example).
    explorerTxUrl: "https://preview.midnightexplorer.com/transactions/{hash}",
  },
};

/** `value` as one of the two test networks. Anything else is refused, mainnet included. */
export function parseMidnightNetwork(
  value: string | undefined,
  fallback: string = "undeployed",
): MidnightNetwork {
  const network = value ?? fallback;
  if (!(MIDNIGHT_NETWORKS as readonly string[]).includes(network))
    throw new Error(
      `--network must be one of ${MIDNIGHT_NETWORKS.join(", ")} (test networks only), not "${network}"`,
    );
  return network as MidnightNetwork;
}

/**
 * The preset of `network`, with `overrides` laid over it, validated. `proofServerHosts` are the
 * private hosts, beside this machine, that the proof server may be on (see `parseProofServerHosts`).
 */
export function midnightConfig(
  network: MidnightNetwork,
  overrides: Partial<Omit<MidnightNetworkConfig, "networkId">> = {},
  options: { proofServerHosts?: readonly string[] } = {},
): MidnightNetworkConfig {
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  return midnightNetworkConfigSchema(options.proofServerHosts ?? []).parse({
    ...PRESETS[network],
    zkConfigPath: MANAGED_DIR,
    ...defined,
  });
}

const toWebSocket = (url: string) => url.replace(/^http/, "ws");

/** The settings this package reads. Each name is documented in .env.example. */
export type MidnightEnv = Readonly<
  Partial<
    Record<
      | "MIDNIGHT_NETWORK_ID"
      | "MIDNIGHT_NODE_URL"
      | "MIDNIGHT_INDEXER_URL"
      | "MIDNIGHT_INDEXER_WS_URL"
      | "PROOF_SERVER_URL"
      | "PROOF_SERVER_ALLOWED_HOSTS",
      string
    >
  >
>;

/**
 * The configuration of `network` with the MIDNIGHT_* settings applied. They override the preset
 * only when MIDNIGHT_NETWORK_ID names the same network, so a .env written for the local network
 * never points Preview at localhost. PROOF_SERVER_URL applies to both: it is always local.
 */
export function midnightConfigFromEnv(network: MidnightNetwork, env: MidnightEnv): MidnightNetworkConfig {
  const own = env.MIDNIGHT_NETWORK_ID === network;
  const node = (own && env.MIDNIGHT_NODE_URL) || undefined;
  return midnightConfig(
    network,
    {
      ...(node ? { node, nodeWS: toWebSocket(node) } : {}),
      ...(own && env.MIDNIGHT_INDEXER_URL ? { indexer: env.MIDNIGHT_INDEXER_URL } : {}),
      ...(own && env.MIDNIGHT_INDEXER_WS_URL ? { indexerWS: env.MIDNIGHT_INDEXER_WS_URL } : {}),
      ...(env.PROOF_SERVER_URL ? { proofServer: env.PROOF_SERVER_URL } : {}),
    },
    { proofServerHosts: parseProofServerHosts(env.PROOF_SERVER_ALLOWED_HOSTS) },
  );
}

/** The explorer link of a transaction, or "" when the network has no explorer. */
export function explorerUrl(config: Pick<MidnightNetworkConfig, "explorerTxUrl">, txHash: string): string {
  return config.explorerTxUrl === ""
    ? ""
    : config.explorerTxUrl.replace("{hash}", encodeURIComponent(txHash));
}
