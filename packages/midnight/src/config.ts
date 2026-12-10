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

export const MidnightNetworkConfigSchema = z.strictObject({
  /** The network ID string Midnight.js and the wallet are given. */
  networkId: z.enum(MIDNIGHT_NETWORKS),
  node: httpUrl,
  nodeWS: wsUrl,
  /** The indexer's GraphQL endpoint, API v4. */
  indexer: httpUrl,
  indexerWS: wsUrl,
  /**
   * The proof server. It receives the witnesses' output (member secret, claim secret), so it
   * must run on this machine: only a loopback address is accepted.
   */
  proofServer: httpUrl.refine((url) => ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname), {
    message: "the proof server sees private inputs and must be on this machine (127.0.0.1)",
  }),
  /** The compiled contract: keys, ZKIR and the manifest. */
  zkConfigPath: z.string().min(1),
  /** The faucet for test tokens, or "" when the network has none. */
  faucet: z.union([z.literal(""), httpUrl]),
  /** An explorer link for a transaction, with `{hash}` for its hash; "" when there is no explorer. */
  explorerTxUrl: z.union([z.literal(""), httpUrl.refine((url) => url.includes("{hash}"), "needs {hash}")]),
});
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

/** The preset of `network`, with `overrides` laid over it, validated. */
export function midnightConfig(
  network: MidnightNetwork,
  overrides: Partial<Omit<MidnightNetworkConfig, "networkId">> = {},
): MidnightNetworkConfig {
  const defined = Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
  return MidnightNetworkConfigSchema.parse({ ...PRESETS[network], zkConfigPath: MANAGED_DIR, ...defined });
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
      | "PROOF_SERVER_URL",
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
  return midnightConfig(network, {
    ...(node ? { node, nodeWS: toWebSocket(node) } : {}),
    ...(own && env.MIDNIGHT_INDEXER_URL ? { indexer: env.MIDNIGHT_INDEXER_URL } : {}),
    ...(own && env.MIDNIGHT_INDEXER_WS_URL ? { indexerWS: env.MIDNIGHT_INDEXER_WS_URL } : {}),
    ...(env.PROOF_SERVER_URL ? { proofServer: env.PROOF_SERVER_URL } : {}),
  });
}

/** The explorer link of a transaction, or "" when the network has no explorer. */
export function explorerUrl(config: Pick<MidnightNetworkConfig, "explorerTxUrl">, txHash: string): string {
  return config.explorerTxUrl === ""
    ? ""
    : config.explorerTxUrl.replace("{hash}", encodeURIComponent(txHash));
}
