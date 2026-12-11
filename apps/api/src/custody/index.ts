/*
 * Custody (demo): holds the carrier's and the exporter's Cardano keys and signs only what an
 * approved intent allows (DESIGN §8.4, threats T15 and T23). See README, "Custody".
 *
 * This file is the whole of what the rest of the API may use. Nothing here returns a private key, a
 * data key or the master key: a key is made (ID and key hash come back), an intent is recorded (its
 * ID comes back), a transaction is signed (a witness comes back) or refused (a code is thrown).
 * No other file outside this folder may import from inside it or read `custody_keys`; a test holds that.
 */
import { randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { RandomBytes } from "../auth/api-keys.js";
import type { Db } from "../db/client.js";
import { custodyKeys } from "../db/schema.js";
import { addressToHex } from "./address.js";
import { writeCustodyAudit } from "./audit.js";
import {
  createIntent,
  createPledgeIntent,
  expireIntents,
  revokeIntent,
  type PledgeIntentRequest,
  type RecordedIntent,
  type UserIntentRequest,
} from "./intents.js";
import { envKeyWrapper, generateKey, type KeyPurpose, type NewKey } from "./keystore.js";
import {
  preprodSlotClock,
  realDatumCodec,
  type ChainReader,
  type DatumCodec,
  type KeyWrapper,
  type SlotClock,
  type TxDecoder,
} from "./ports.js";
import { CustodyRefusal } from "./refusal.js";
import { sign, type SignRequest, type Witness } from "./sign.js";
import { strictTxDecoder } from "./tx-decoder.js";

export { addressToHex } from "./address.js";
export { CustodyRefusal, type RefusalCode } from "./refusal.js";
export { REFUSALS, type PolicyRefusal } from "./policy.js";
export { seedCustodyKeys, SEED_CUSTODY_KEYS } from "./seed.js";
export type {
  ChainOutput,
  ChainReader,
  DatumCodec,
  KeyWrapper,
  OutRef,
  SlotClock,
  TxDecoder,
} from "./ports.js";
export type { PledgeIntentRequest, RecordedIntent, UserIntentRequest } from "./intents.js";
export type { KeyPurpose, NewKey } from "./keystore.js";
export type { SignRequest, Witness } from "./sign.js";

/** The most a custody transaction may pay in fees: far above any real fee, far below a drained wallet. */
export const DEFAULT_MAX_FEE_LOVELACE = 5_000_000n;

export type CustodyOptions = {
  db: Db;
  /** The 32-byte master key (CUSTODY_MASTER_KEY) and its version, or a wrapper of another kind (a KMS). */
  masterKey: { key: Uint8Array; version: number } | KeyWrapper;
  /** Reads the chain. Custody never takes a transaction's word for what its inputs are. */
  chain: ChainReader;
  /** The title policy ID, which is also the title script's hash. */
  titlePolicyId: string;
  /** The fee sponsor's address (`addr_test1…`): the only party besides the title a transaction may involve. */
  feeSponsorAddress: string;
  demoMode: boolean;
  maxFeeLovelace?: bigint;
  now?: () => Date;
  random?: RandomBytes;
  decoder?: TxDecoder;
  datumCodec?: DatumCodec;
  slotClock?: SlotClock;
};

export type Custody = {
  /** Makes a key for an organisation and returns its ID and key hash. There is no way to get the key itself. */
  generateKey(owner: { organisationId: string; purpose: KeyPurpose }): Promise<NewKey>;
  /** The key hash of an organisation's key, or undefined. */
  keyHash(organisationId: string, purpose: KeyPurpose): Promise<string | undefined>;
  /** Records the intent of an action a user approved. Throws `CustodyRefusal`. */
  createIntent(request: UserIntentRequest): Promise<RecordedIntent>;
  /** Records the intent to sign a pledge for an open financing request. Throws `CustodyRefusal`. */
  createPledgeIntent(request: PledgeIntentRequest): Promise<RecordedIntent>;
  /** Withdraws an unused intent. */
  revokeIntent(intentId: string): Promise<boolean>;
  /** Marks intents whose time has passed as expired. */
  expireIntents(): Promise<number>;
  /** A witness for a transaction that matches an approved intent. Throws `CustodyRefusal`. */
  sign(request: SignRequest): Promise<Witness>;
};

const isWrapper = (value: CustodyOptions["masterKey"]): value is KeyWrapper => "wrap" in value;

/**
 * The organisation a custody key belongs to, by the key's hash, or undefined. Reads the key hash
 * and the organisation and nothing else: the event feed uses it to find whom a holder's events are for.
 */
export async function organisationOfKeyHash(db: Db, keyHash: string): Promise<string | undefined> {
  const [row] = await db
    .select({ organisationId: custodyKeys.organisationId })
    .from(custodyKeys)
    .where(eq(custodyKeys.keyHash, keyHash));
  return row?.organisationId;
}

/**
 * The key hash of an organisation's key, or undefined. A key hash is public (it is what the chain
 * knows the key by) and reading it needs no master key, so an endpoint that only has to know whether
 * the caller's organisation holds a title can ask this without a `Custody`.
 */
export async function keyHashOf(
  db: Db,
  organisationId: string,
  purpose: KeyPurpose,
): Promise<string | undefined> {
  const [row] = await db
    .select({ keyHash: custodyKeys.keyHash })
    .from(custodyKeys)
    .where(and(eq(custodyKeys.organisationId, organisationId), eq(custodyKeys.purpose, purpose)));
  return row?.keyHash;
}

/**
 * Every carrier member key's hash and the organisation it belongs to. A key hash is public.
 * The sealed columns are not read. This is how a route outside custody may name those keys.
 */
export async function carrierMemberKeys(db: Db): Promise<{ keyHash: string; organisationId: string }[]> {
  return db
    .select({ keyHash: custodyKeys.keyHash, organisationId: custodyKeys.organisationId })
    .from(custodyKeys)
    .where(eq(custodyKeys.purpose, "carrier_member"));
}

export function createCustody(options: CustodyOptions): Custody {
  const { db, chain } = options;
  if (!/^[0-9a-f]{56}$/.test(options.titlePolicyId))
    throw new RangeError("the title policy ID is 28 bytes in hexadecimal");
  const random = options.random ?? randomBytes;
  const now = options.now ?? (() => new Date());
  const wrapper = isWrapper(options.masterKey)
    ? options.masterKey
    : envKeyWrapper(options.masterKey.key, options.masterKey.version, random);
  const datumCodec = options.datumCodec ?? realDatumCodec;
  const feeSponsorAddress = addressToHex(options.feeSponsorAddress);
  const intentContext = () => ({
    db,
    chain,
    datumCodec,
    titlePolicyId: options.titlePolicyId,
    demoMode: options.demoMode,
    now: now(),
  });

  /** Records a refusal to record an intent, then lets it through to the caller. */
  async function audited<T>(
    target: { type: "financing_request"; id: string } | null,
    organisationId: string | null,
    work: () => Promise<T>,
  ): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof CustodyRefusal)
        await writeCustodyAudit(
          db,
          {
            action: "custody.refused",
            outcome: "denied",
            organisationId,
            target,
            details: { reason: error.code, stage: "intent" },
          },
          now(),
        );
      throw error;
    }
  }

  return {
    generateKey: async (owner) => {
      const made = await generateKey(db, wrapper, random, owner, now());
      await writeCustodyAudit(
        db,
        {
          action: "custody.key_created",
          outcome: "success",
          organisationId: owner.organisationId,
          target: { type: "custody_key", id: made.keyId },
          details: { keyHash: made.keyHash, purpose: owner.purpose },
        },
        now(),
      );
      return made;
    },
    keyHash: (organisationId, purpose) => keyHashOf(db, organisationId, purpose),
    createIntent: (request) =>
      audited(null, request.organisationId, () => createIntent(intentContext(), request)),
    createPledgeIntent: (request) =>
      audited({ type: "financing_request", id: request.financingRequestId }, null, () =>
        createPledgeIntent(intentContext(), request),
      ),
    revokeIntent: (intentId) => revokeIntent(db, intentId),
    expireIntents: () => expireIntents(db, now()),
    sign: (request) =>
      sign(
        {
          db,
          wrapper,
          chain,
          decoder: options.decoder ?? strictTxDecoder,
          datumCodec,
          slotClock: options.slotClock ?? preprodSlotClock,
          titlePolicyId: options.titlePolicyId,
          feeSponsorAddress,
          maxFeeLovelace: options.maxFeeLovelace ?? DEFAULT_MAX_FEE_LOVELACE,
          now: now(),
        },
        request,
      ),
  };
}
