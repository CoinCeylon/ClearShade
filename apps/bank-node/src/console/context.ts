/*
 * What the console's routes work with (#39): the saga's dependencies, the full key manager and
 * platform client, the other banks' nodes, and a few settings. Tests give fakes for all of it.
 */
import type { OutRef } from "../chain/tx-decode.js";
import type { BankId } from "../config.js";
import type { KeyManager } from "../keys/key-manager.js";
import type { Fetch, PlatformClient } from "../platform/client.js";
import type { SagaRunner } from "../saga/runner.js";
import type { SagaDeps } from "../saga/types.js";
import type { ReconcileDeps } from "../reconcile/snapshot.js";

/** Another bank's node, for Mode A terms. The secret is shared by the two banks and nobody else. */
export type Peer = {
  /** The other bank's ID in this deployment, such as `bank-c`. */
  id: string;
  /** Its name, as an officer reads it. */
  name: string;
  /** Its Cardano member key hash, when it has one: how a listing names its `buyer_bank`. */
  keyHash?: string;
  /** Where its node answers. */
  url: string;
  /** 32 bytes, for the HMAC of every message between the two nodes. */
  secret: Uint8Array;
};

export type ConsoleDeps = {
  bankId: BankId;
  saga: SagaDeps;
  runner: Pick<SagaRunner, "runSaga">;
  keys: KeyManager;
  platform: PlatformClient;
  peers: readonly Peer[];
  /** How a peer node is reached. Left out: the system's fetch. */
  peerFetch?: Fetch;
  /** Whether the node's last read of the platform's event feed worked. */
  feedReachable: () => boolean;
  demoMode: boolean;
  /** The web app's origin: the one other origin the demo faucet answers. */
  webOrigin?: string | undefined;
  /** The key of the bank's own loan system for the loan-booking API. Left out: that API is off. */
  loanSystemKey?: string | undefined;
  /** The tUSD-D token and the output that holds its script, for the demo faucet. */
  deposit?: { unit: string; scriptRef: OutRef } | null;
  /** What the reconciliation job (#40) needs beyond the above. Left out: it does without. */
  reconcile?: Omit<ReconcileDeps, "console"> | undefined;
};

/** An amount in minor units as a decimal with two places: 1234567n is "12345.67". */
export function toMoney(minor: bigint): string {
  const whole = minor / 100n;
  return `${whole}.${(minor % 100n).toString().padStart(2, "0")}`;
}

/** A decimal with up to two places as minor units: "12345.6" is 1234560n. Throws when it is not one. */
export function fromMoney(text: string): bigint {
  const match = /^(\d{1,18})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) throw new RangeError("not an amount with up to two decimal places");
  return BigInt(match[1] ?? "0") * 100n + BigInt((match[2] ?? "").padEnd(2, "0") || "0");
}

export const iso = (ms: number | bigint): string => new Date(Number(ms)).toISOString();
/** A Midnight block time, in seconds, as an ISO date. */
export const isoOfBlockTime = (seconds: bigint): string => iso(seconds * 1000n);

const HASH = /^[0-9a-f]{64}$/;
/** A transaction hash for the console, which takes 64 hexadecimal characters or nothing. */
export const hashOrNull = (value: string | null | undefined): string | null =>
  typeof value === "string" && HASH.test(value) ? value : null;
