/*
 * The financing saga's vocabulary (#31; DESIGN §7.1 and §7.4).
 *
 * A saga is one financing case: a row in `sagas` with a step (1 to 11), a state, and `data`.
 * A step is a function that looks at the case and the two chains and returns a `Transition`:
 * what the row becomes. Steps are idempotent: run twice, a step finds what the first run did
 * (in the database or on a chain) and does not do it again. The runner (runner.ts) writes the
 * transition, a `saga_events` row and an `audit_log` row in one database transaction.
 *
 * `data` holds public facts only: out-refs, transaction IDs, hashes, dates. The bill number,
 * its salt, the shipment key, the claim secret, the nonce and the loan's amount are never in
 * it; they stay in their own tables.
 */
import type { SlotConfig } from "@clearshade/cardano/codecs";
import type { ClaimsReader } from "@clearshade/midnight";
import type { FinancingRegistryClient } from "@clearshade/midnight/registry";

import type { Audit } from "../audit.js";
import type { ChainReader } from "../chain/reader.js";
import type { OutRef } from "../chain/tx-decode.js";
import type { CoreBankingClient } from "../core-banking.js";
import type { Db } from "../db/client.js";
import type { KeyManager } from "../keys/key-manager.js";
import type { PlatformClient } from "../platform/client.js";
import type { ReleaseGuard } from "../policy/release-guard.js";
import type { Scrubber } from "../scrubber.js";

export const SAGA_STATES = [
  "running",
  "awaiting_approval",
  "completed",
  "refused",
  "compensated",
  "alert",
] as const;
export type SagaState = (typeof SAGA_STATES)[number];

/** States in which a saga still has work to do. */
export const OPEN_STATES: readonly SagaState[] = ["running", "awaiting_approval"];

export type CollateralMethod = "claim_only" | "claim_and_pledge";

/** A transaction this saga decided to sign. Stored before the witness leaves the node. */
export type SignedTx = {
  txHash: string;
  /** The transaction is valid in slots before this one. */
  ttlSlot: number;
  platformTxId: string;
  /** The title output the transaction spends. */
  titleRef: OutRef;
};

export type SagaData = {
  source: "platform" | "loan_system";
  titleId?: string;
  /** The carrier's registry code: from the registry datum, or as the loan system gave it. */
  carrierCode?: string;
  /** "title": checked against the chain. "no_title": the bank's own examination vouches for the bill. */
  verified?: "title" | "no_title";
  /** The title as the chain showed it at step 2. */
  title?: { ref: OutRef; datumCbor: string; holder: string };
  /** The AI report's hash, once its signature was verified. */
  reportHash?: string;
  loanId?: string;
  collateralMethod?: CollateralMethod;
  /** The claim's expiry, in block-time seconds, as a decimal string. */
  expiresAt?: string;
  /** POSIX milliseconds, as a decimal string. Claim-and-pledge loans only. */
  enforceableAfter?: string;
  oneTimeKey?: { accountIndex: number; keyHash: string };
  claimTx?: { txId: string; explorerUrl: string; txHash?: string };
  /** The `releaseClaim` transaction, when the saga gave its claim up (step 10). */
  releaseTx?: { txId: string; txHash: string };
  /** How many blocks were on top of the pledge when the saga last looked. */
  confirmations?: number;
  /** The Pledge transaction the platform built for this attempt, unsigned. */
  pledge?: { attempt: number; platformTxId: string; cbor: string };
  /** Every transaction this saga decided to sign, newest last. */
  signed?: SignedTx[];
  witnessSent?: boolean;
  pledgeTx?: { txHash: string; explorerUrl: string };
  /** Why the case ended without a loan. A code, and for the signing policy its reasons. */
  refusal?: { code: string; reasons?: string[] };
  /** The step the case was at when it turned to compensation. */
  compensatingFrom?: number;
};

export type Saga = {
  id: string;
  financingRequestId: string | null;
  loanId: string | null;
  step: number;
  state: SagaState;
  data: SagaData;
  attempts: number;
  version: number;
};

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Detail = Record<string, Json>;

/** What a step decides. `data` is merged into the saga's data. */
export type Transition =
  /** Go on to `step`. `state` is "running" unless the step waits for a person. */
  | {
      to: "step";
      step: number;
      state?: "running" | "awaiting_approval";
      data?: Partial<SagaData>;
      detail?: Detail;
    }
  /** Nothing to do yet (confirmations, a validity window): look again in `seconds`. Not a failure. */
  | { to: "wait"; seconds: number; data?: Partial<SagaData>; detail?: Detail }
  /** A dependency failed (proof server, network): try this step again, with backoff. */
  | { to: "retry"; reason: string }
  /** The case ends without a loan. `code` goes to the stepper; nothing secret is in it. */
  | { to: "refuse"; code: string; data?: Partial<SagaData>; detail?: Detail }
  /** The case is finished. */
  | { to: "done"; state: "completed" | "compensated"; data?: Partial<SagaData>; detail?: Detail }
  /** The node cannot decide safely. A person must look; the saga stops here. */
  | { to: "alert"; reason: string; detail?: Detail };

export type SagaLog = {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
};

/** What the saga needs to know about the Cardano deployment. All of it is public. */
export type CardanoSettings = {
  /** The title validator's hash, which is the title policy ID. */
  titlePolicyId: string;
  /** The title script's address bytes, in hexadecimal. */
  titleAddress: string;
  /** The output that holds the title script, read by a Pledge as a reference input. */
  titleScriptRef: OutRef;
  /** The fee sponsor's address bytes, in hexadecimal. */
  feeSponsorAddress: string;
  slotConfig: SlotConfig;
  /** A link to a transaction, with {hash} for its hash. */
  explorerTxUrl: string;
};

/** How long a claim outlives its loan's tenor (DESIGN §6.5). */
export const CLAIM_GRACE_DAYS = 30;
/** Confirmations before a pledge counts and the loan is disbursed. */
export const CONFIRMATIONS_NEEDED = 3;

export type SagaDeps = {
  db: Db;
  audit: Audit;
  scrubber: Scrubber;
  keys: Pick<KeyManager, "allocateOneTimeKey" | "signWithOneTimeKey" | "pepper">;
  platform: Pick<
    PlatformClient,
    "getEvents" | "blLookup" | "requestPledgeTransaction" | "postWitness" | "declineFinancingRequest"
  >;
  chain: ChainReader;
  midnight: {
    reader: ClaimsReader;
    /** The bank's registry client. Throws until the wallet is synced. Only `registerClaim` is reachable here. */
    registry(): Pick<FinancingRegistryClient, "registerClaim">;
    /** The registry's lifetime cap for a claim, in seconds. */
    maxClaimLife(): Promise<bigint>;
  };
  /** The only way a claim is ever released (policy/release-guard.ts). */
  release: ReleaseGuard;
  coreBanking: CoreBankingClient;
  /** Null until the title contract is deployed: claim-only loans still work. */
  cardano: CardanoSettings | null;
  /** The AI checker's Ed25519 public key, as this bank was configured with it. */
  checkerPublicKey: string;
  enforceRounding: "week" | "hour";
  /** The local time, POSIX milliseconds. Never used to judge a transaction's window. */
  clock: () => number;
  /** Where claim secrets and nonces come from. */
  random: (bytes: number) => Uint8Array;
  log: SagaLog;
  /**
   * Told the type of every event in the platform's feed that the saga does not act on itself,
   * after the cursor has moved past it (#40: a sale may have repaid a loan).
   */
  onEvent?: ((type: string) => void) | undefined;
};

/** A step: looks, acts once, and says what the saga becomes. */
export type Step = (deps: SagaDeps, saga: Saga) => Promise<Transition>;
