import { deployments as configured, type PublicDeployments } from "./deployments";
import { assetUtxos, tip, type AssetUtxo } from "./koios";
import { DatumError } from "./plutus-json";
import { decodeRegistryDatum, type Carrier, type RegistryDatum } from "./registry-datum";
import { decodeTitleDatum, type TitleDatum } from "./title-datum";
import { TITLE_ID } from "./title-id";

/*
 * Reads a title and the consortium registry from the chain, and decides whether what came back
 * can be trusted.
 *
 * The rule (DESIGN §5.6): anyone can put an output with any datum at a script address, so a datum
 * is believed only on the one output that holds the token. The token is found by its policy ID,
 * never by address; the address is then checked, not searched.
 */

/** Why something that was found on-chain is not accepted. */
export type Rejection = "several-outputs" | "wrong-address" | "wrong-quantity" | "no-datum" | "bad-datum";

type Location = { txHash: string; txIndex: number };

export type RegistryRead =
  | { state: "not-deployed" }
  | { state: "not-found" }
  | { state: "rejected"; why: Rejection }
  | ({ state: "ok"; datum: RegistryDatum } & Location);

export type TitleRead =
  | { state: "not-deployed" }
  | { state: "not-found" }
  | { state: "rejected"; why: Rejection }
  | ({
      state: "ok";
      datum: TitleDatum;
      /** Null when the carrier is no longer in the registry. */ carrier: Carrier | null;
    } & Location);

/** Which block the answer is as of, and when it was read. */
export type ChainSource = { blockHeight: number; readAt: number };

type Token = { policyId: string; assetName: string; address: string };

function holding(utxos: AssetUtxo[], token: Token): AssetUtxo[] {
  return utxos.filter((utxo) =>
    utxo.assets.some((asset) => asset.policyId === token.policyId && asset.assetName === token.assetName),
  );
}

/** The one output that holds the token, decoded; or the reason it is not accepted. */
function accept<T>(
  utxos: AssetUtxo[],
  token: Token,
  decode: (datum: unknown) => T,
): { state: "not-found" } | { state: "rejected"; why: Rejection } | ({ state: "ok"; datum: T } & Location) {
  const found = holding(utxos, token);
  const [utxo] = found;
  if (!utxo) return { state: "not-found" };
  if (found.length > 1) return { state: "rejected", why: "several-outputs" };
  if (utxo.address !== token.address) return { state: "rejected", why: "wrong-address" };
  const held = utxo.assets.filter((a) => a.policyId === token.policyId && a.assetName === token.assetName);
  if (held.length !== 1 || held[0]?.quantity !== "1") return { state: "rejected", why: "wrong-quantity" };
  if (utxo.inlineDatum === null || utxo.inlineDatum === undefined)
    return { state: "rejected", why: "no-datum" };
  try {
    return { state: "ok", datum: decode(utxo.inlineDatum), txHash: utxo.txHash, txIndex: utxo.txIndex };
  } catch (error) {
    if (error instanceof DatumError) return { state: "rejected", why: "bad-datum" };
    throw error;
  }
}

export type RegistryResult = { registry: RegistryRead; source: ChainSource | null };

export async function readRegistry(
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
): Promise<RegistryResult> {
  const token = deployments.registry;
  if (!token) return { registry: { state: "not-deployed" }, source: null };
  const [utxos, latest] = await Promise.all([
    assetUtxos([[token.policyId, token.assetName]], signal),
    tip(signal),
  ]);
  return {
    registry: accept(utxos.data, token, decodeRegistryDatum),
    source: { blockHeight: latest.data.blockHeight, readAt: Math.min(utxos.readAt, latest.readAt) },
  };
}

export type TitleResult = { title: TitleRead; registry: RegistryRead; source: ChainSource | null };

/** One title view costs two chain requests: the title and registry tokens together, and the tip. */
export async function readTitle(
  titleId: string,
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
): Promise<TitleResult> {
  if (!TITLE_ID.test(titleId)) throw new Error("readTitle needs a 64-character hexadecimal title ID");
  const { title, registry } = deployments;
  if (!title) return { title: { state: "not-deployed" }, registry: { state: "not-deployed" }, source: null };

  const titleToken: Token = { policyId: title.policyId, assetName: titleId, address: title.address };
  const wanted: [string, string][] = [[titleToken.policyId, titleToken.assetName]];
  if (registry) wanted.push([registry.policyId, registry.assetName]);
  const [utxos, latest] = await Promise.all([assetUtxos(wanted, signal), tip(signal)]);

  const registryRead: RegistryRead = registry
    ? accept(utxos.data, registry, decodeRegistryDatum)
    : { state: "not-deployed" };
  const accepted = accept(utxos.data, titleToken, decodeTitleDatum);
  const titleRead: TitleRead =
    accepted.state === "ok"
      ? {
          ...accepted,
          carrier:
            registryRead.state === "ok"
              ? (registryRead.datum.carriers.find((c) => c.key === accepted.datum.carrier) ?? null)
              : null,
        }
      : accepted;

  return {
    title: titleRead,
    registry: registryRead,
    source: { blockHeight: latest.data.blockHeight, readAt: Math.min(utxos.readAt, latest.readAt) },
  };
}
