import { z } from "zod";

import { api } from "../api/client";
import { ApiError } from "../api/problem";
import { CborError, decodeCbor, hexToBytes } from "../cardano/cbor";
import { plutusJson } from "../cardano/plutus-data";
import type { TxInput } from "../cardano/tx";
import { deployments as configured, type PublicDeployments } from "../chain/deployments";
import { ChainError } from "../chain/koios";
import { DatumError } from "../chain/plutus-json";
import { readRegistry, type ChainSource } from "../chain/read";
import { decodeRegistryDatum, type RegistryDatum } from "../chain/registry-datum";
import { config } from "../config";

/*
 * The consortium registry as Cardano has it, for the admin's screens (issue #57).
 *
 * With a real API configured it is read from Cardano Preprod by the same reader as the public
 * verify page: the registry is the one output that holds the auth NFT, and no other output's datum
 * is believed (DESIGN §5.2). The platform is not asked.
 *
 * While no API is configured, the web app's stand-in API answers and nothing it shows is on a
 * chain. Then, and only then, the stand-in is asked what Cardano would hold. A page that shows the
 * result says so (`source: "stand-in"`).
 */

export type RegistryToken = { policyId: string; assetName: string; address: string };

export type AdminRegistry = {
  source: "cardano" | "stand-in";
  token: RegistryToken;
  /** The one output that holds the auth NFT. */
  utxo: TxInput;
  datum: RegistryDatum;
  /** Which block the answer is as of. Null for the stand-in, which has no blocks. */
  chain: ChainSource | null;
};

export type AdminRegistryRead =
  | ({ state: "ok" } & AdminRegistry)
  /** No registry is recorded for this deployment. */
  | { state: "not-deployed" }
  /** No output on Cardano holds the auth NFT. */
  | { state: "not-found" }
  /** An output holds the NFT, but not in the way the registry is held, so its datum is not believed. */
  | { state: "rejected" };

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const StandInRegistry = z.object({
  registry: z.object({
    policyId: hex(28),
    assetName: z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/),
    address: z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/),
  }),
  utxo: z.object({ txHash: hex(32), index: z.number().int().min(0) }),
  /** Plutus data: CBOR, in hexadecimal. */
  datum: z.string().regex(/^(?:[0-9a-f]{2})+$/),
});

async function fromStandIn(signal?: AbortSignal): Promise<AdminRegistryRead> {
  let answer: unknown;
  try {
    answer = await api<unknown>("/v1/demo/chain/registry", signal ? { signal } : {});
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { state: "not-found" };
    // A caller that cancels its own request should see the cancellation.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ChainError("unreachable", "The stand-in's record of the registry could not be read.");
  }
  const parsed = StandInRegistry.safeParse(answer);
  if (!parsed.success) return { state: "rejected" };
  try {
    const datum = decodeRegistryDatum(plutusJson(decodeCbor(hexToBytes(parsed.data.datum))));
    return {
      state: "ok",
      source: "stand-in",
      token: parsed.data.registry,
      utxo: parsed.data.utxo,
      datum,
      chain: null,
    };
  } catch (error) {
    if (error instanceof DatumError || error instanceof CborError) return { state: "rejected" };
    throw error;
  }
}

/** Reads the registry. Throws `ChainError` when Cardano could not be asked: then nothing is known. */
export async function readAdminRegistry(
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
  standIn: boolean = config.standIn,
): Promise<AdminRegistryRead> {
  if (standIn) return fromStandIn(signal);

  const token = deployments.registry;
  if (!token) return { state: "not-deployed" };
  const { registry, source } = await readRegistry(signal, deployments);
  if (registry.state === "ok")
    return {
      state: "ok",
      source: "cardano",
      token,
      utxo: { txHash: registry.txHash, index: registry.txIndex },
      datum: registry.datum,
      chain: source,
    };
  return registry.state === "rejected" ? { state: "rejected" } : { state: registry.state };
}

/** The cache key every admin screen reads the registry under, so one read serves them all. */
export const ADMIN_REGISTRY_KEY = ["admin", "registry"] as const;
