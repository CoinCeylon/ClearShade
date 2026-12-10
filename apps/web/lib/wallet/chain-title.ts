import { z } from "zod";

import { api } from "../api/client";
import { ApiError } from "../api/problem";
import { CborError, decodeCbor, hexToBytes } from "../cardano/cbor";
import { plutusJson } from "../cardano/plutus-data";
import type { TxInput } from "../cardano/tx";
import { deployments as configured, type PublicDeployments } from "../chain/deployments";
import { ChainError } from "../chain/koios";
import { DatumError } from "../chain/plutus-json";
import { readTitle } from "../chain/read";
import { decodeTitleDatum, type TitleDatum } from "../chain/title-datum";
import { config } from "../config";

/*
 * The title as Cardano has it, for the checks the importer's wallet depends on (issue #47).
 *
 * This is the half of a check that does not come from the platform. With a real API configured it
 * is read from Cardano Preprod, by the same reader as the public verify page: the token is found
 * by its policy, and its datum is believed only on the one output that holds it (DESIGN §5.6).
 *
 * While no API is configured, the web app's stand-in API answers, and its titles are not on any
 * chain. Then, and only then, the stand-in is asked what Cardano would hold. A page that shows the
 * result says so (`source: "stand-in"`): nothing has been compared with Cardano in that case, and
 * the stand-in's transactions spend outputs that do not exist.
 */

export type ChainTitle = {
  source: "cardano" | "stand-in";
  /** The title contract and tUSD-D of this deployment. */
  title: { policyId: string; address: string };
  deposit: { policyId: string; assetName: string };
  /** The one output that holds the title token. */
  utxo: TxInput;
  datum: TitleDatum;
};

export type ChainTitleRead =
  | ({ state: "ok" } & ChainTitle)
  /** The title contract or tUSD-D is not deployed on Preprod. */
  | { state: "not-deployed" }
  /** No output on Cardano holds this title: never issued, or surrendered. */
  | { state: "not-found" }
  /** An output holds the token, but not in the way a title is held, so its datum is not believed. */
  | { state: "rejected" };

const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`));
const StandInChainTitle = z.object({
  title: z.object({ policyId: hex(28), address: z.string().regex(/^addr_test1[02-9ac-hj-np-z]{50,110}$/) }),
  deposit: z.object({ policyId: hex(28), assetName: z.string().regex(/^(?:[0-9a-f]{2}){0,32}$/) }),
  utxo: z.object({ txHash: hex(32), index: z.number().int().min(0) }),
  /** Plutus data: CBOR, in hexadecimal. */
  datum: z.string().regex(/^(?:[0-9a-f]{2})+$/),
});

async function fromStandIn(titleId: string, signal?: AbortSignal): Promise<ChainTitleRead> {
  let answer: unknown;
  try {
    answer = await api<unknown>(`/v1/demo/chain/titles/${titleId}`, signal ? { signal } : {});
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return { state: "not-found" };
    // A caller that cancels its own request should see the cancellation.
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    // No answer is no answer, whoever was asked: the caller treats it as it treats Cardano not answering.
    throw new ChainError("unreachable", "The stand-in's record of the title could not be read.");
  }
  const parsed = StandInChainTitle.safeParse(answer);
  if (!parsed.success) return { state: "rejected" };
  try {
    const datum = decodeTitleDatum(plutusJson(decodeCbor(hexToBytes(parsed.data.datum))));
    const { title, deposit, utxo } = parsed.data;
    return { state: "ok", source: "stand-in", title, deposit, utxo, datum };
  } catch (error) {
    if (error instanceof DatumError || error instanceof CborError) return { state: "rejected" };
    throw error;
  }
}

/**
 * Reads the title for a check. Throws `ChainError` when Cardano could not be asked: then nothing is
 * known, and nothing may be signed.
 */
export async function readChainTitle(
  titleId: string,
  signal?: AbortSignal,
  deployments: PublicDeployments = configured,
  standIn: boolean = config.standIn,
): Promise<ChainTitleRead> {
  if (!/^[0-9a-f]{64}$/.test(titleId)) return { state: "not-found" };
  if (standIn) return fromStandIn(titleId, signal);

  const { title, deposit } = deployments;
  if (!title || !deposit) return { state: "not-deployed" };
  const read = (await readTitle(titleId, signal, deployments)).title;
  if (read.state === "ok")
    return {
      state: "ok",
      source: "cardano",
      title: { policyId: title.policyId, address: title.address },
      deposit,
      utxo: { txHash: read.txHash, index: read.txIndex },
      datum: read.datum,
    };
  return read.state === "rejected" ? { state: "rejected" } : { state: read.state };
}
