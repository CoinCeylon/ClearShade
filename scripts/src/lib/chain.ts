import { KoiosProvider, YaciProvider, type UTxO } from "@meshsdk/core";

import type { Network } from "./env.js";

/*
 * The chain each network is reached through. Preprod goes through Koios, which needs no account
 * (Blockfrost closed to new accounts on 1 December 2026 and shuts Preprod on 30 December). The
 * devnet is the local Yaci DevKit from infra/docker-compose.yml (#5).
 */

export type Chain = KoiosProvider | YaciProvider;

export function chainFor(network: Network): Chain {
  if (network === "preprod") {
    // Always https://preprod.koios.rest/api/v1. Mesh sends an Authorization header only when a
    // token is given (its URL form would send "Bearer undefined"). The token is optional: it only
    // raises Koios's request limits.
    const token = process.env.KOIOS_API_TOKEN?.trim() || undefined;
    return new KoiosProvider("preprod", token as string);
  }
  return new YaciProvider(
    process.env.YACI_STORE_URL?.trim() || "http://localhost:8080/api/v1/",
    process.env.YACI_ADMIN_URL?.trim() || "http://localhost:10000",
  );
}

/** Where a person can see a transaction. */
export function txLink(network: Network, txHash: string): string {
  return network === "preprod"
    ? `https://preprod.cardanoscan.io/transaction/${txHash}`
    : `devnet transaction ${txHash}`;
}

/** Waits until the transaction is in a block. Fails after `timeoutMs`. */
export function waitForTx(
  chain: Pick<Chain, "onTxConfirmed">,
  txHash: string,
  timeoutMs = 10 * 60_000,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`transaction ${txHash} was not confirmed within ${timeoutMs / 60_000} minutes`)),
      timeoutMs,
    );
    chain.onTxConfirmed(
      txHash,
      () => {
        clearTimeout(timer);
        resolvePromise();
      },
      Math.ceil(timeoutMs / 5_000),
    );
  });
}

export const lovelaceOf = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((asset) => asset.unit === "lovelace")?.quantity ?? "0");

/** Holds only ADA: no tokens, no datum, no script. */
export const isPureAda = (utxo: UTxO): boolean =>
  utxo.output.amount.every((asset) => asset.unit === "lovelace") &&
  !utxo.output.plutusData &&
  !utxo.output.dataHash &&
  !utxo.output.scriptRef;

export const sameRef = (utxo: UTxO, txHash: string, outputIndex: number): boolean =>
  utxo.input.txHash === txHash && utxo.input.outputIndex === outputIndex;

export const ada = (lovelace: bigint): string => `${(Number(lovelace) / 1_000_000).toFixed(6)} tADA`;
