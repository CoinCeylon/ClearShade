/*
 * The transaction service (issue #32): what every on-chain action shares once a builder has built
 * its transaction.
 *
 *   createTransaction   stores the unsigned transaction, who must sign it and what it reserved
 *   addExternalWitness  takes a witness set from outside, checks every witness in it, stores them
 *   finalise            when every outside witness is there: custody signs for the keys the
 *                       platform holds (each for its own approved intent), the fee sponsor signs
 *                       last, and the row becomes `signed`
 *   submitTransaction   the worker's part: submits the stored body with the stored witnesses
 *
 * The platform submits the body it built and nothing else. A caller sends witnesses, never a
 * transaction; a witness is accepted only if it is a real signature over the stored transaction
 * ID by a key that is expected from outside; and the stored body's bytes are never re-encoded.
 * No path here signs for a caller: custody signs behind its policy, the sponsor behind its own.
 */
import type { SignerRole, TxView } from "@clearshade/cardano";
import { and, eq, inArray, sql } from "drizzle-orm";

import { assertSafeDetails, type AuditDetails } from "../auth/audit.js";
import { CustodyRefusal, type Custody } from "../custody/index.js";
import type { Db, DbTransaction } from "../db/client.js";
import { auditLog, transactions } from "../db/schema.js";
import { appendEvent } from "../events/append.js";
import { sponsorWitness, SponsorError, type FeeSponsor } from "../sponsor/sponsor.js";
import {
  isFinal,
  nextStatus,
  type TransactionEvent,
  type TransactionStatus,
  type Transition,
} from "./state.js";
import {
  bodyHashOf,
  keyHashOf,
  readWitnessSet,
  TxBytesError,
  verifyWitness,
  withWitnesses,
  type KeyWitness,
} from "./tx-bytes.js";

export type SignerSource = "custody" | "external" | "sponsor";

/** One key that must sign, as the row keeps it. */
export type StoredSigner = {
  keyHash: string;
  role: SignerRole;
  source: SignerSource;
  /** For a custody signer: the approved intent its signature is for. */
  intentId?: string;
  /** For an outside signer: the organisation whose callers may send this witness. */
  organisationId?: string;
};

export type TransactionRow = typeof transactions.$inferSelect;
type Witnesses = Record<string, KeyWitness>;

const witnessesOfRow = (row: TransactionRow): Witnesses => (row.witnesses ?? {}) as Witnesses;
export const signersOfRow = (row: TransactionRow): StoredSigner[] => (row.signers ?? []) as StoredSigner[];

/** What the service reads of the chain. */
export type TransactionChain = {
  tipSlot(): Promise<number>;
  /** The outputs of a transaction (one of them when `index` is given), as Mesh reports them. */
  fetchUTxOs(
    hash: string,
    index?: number,
  ): Promise<
    {
      input: { txHash: string; outputIndex: number };
      output: { address: string; amount: { unit: string; quantity: string }[] };
    }[]
  >;
};

export type TransactionDeps = {
  db: Db;
  chain: TransactionChain;
  custody: Pick<Custody, "sign">;
  sponsor: FeeSponsor;
  /** The title script's address. */
  titleAddress: string;
  /** Reads a transaction's own bytes (`readTransaction` of @clearshade/cardano). */
  readTransaction(txCbor: string): TxView;
  now: () => Date;
  /**
   * Runs one piece of signing work at a time in this process. Signing holds a database connection
   * (the row's lock) while custody uses others; many at once would each hold one and wait for a
   * second that never comes free. Left out, work runs as it arrives.
   */
  exclusive?<T>(work: () => Promise<T>): Promise<T>;
};

/** A queue that runs one piece of work at a time, in the order it was given. */
export function oneAtATime(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => undefined);
    return run;
  };
}

export class TransactionError extends Error {
  override name = "TransactionError";
  constructor(
    readonly code: "not-found" | "not-signable" | "expired" | "invalid-witness",
    message: string,
  ) {
    super(message);
  }
}

/** A built transaction as a builder returns it, as far as this service stores it. */
export type BuiltForStorage = {
  purpose: string;
  titleId: string | null;
  unsignedTx: string;
  txHash: string;
  validity: { fromSlot: number; toSlot: number };
};

/** Stores a built transaction. Call it in the database transaction that reserved the sponsor's outputs. */
export async function createTransaction(
  tx: DbTransaction,
  built: BuiltForStorage,
  input: { signers: StoredSigner[]; sponsorInputs: string[]; createdByOrg: string | null; now: Date },
): Promise<TransactionRow> {
  // The ID is the hash of the body's own bytes. A builder that reports another is not believed.
  if (bodyHashOf(built.unsignedTx) !== built.txHash)
    throw new Error("the built transaction's ID is not the hash of its body");
  const [row] = await tx
    .insert(transactions)
    .values({
      purpose: built.purpose,
      titleId: built.titleId,
      cborUnsigned: built.unsignedTx,
      bodyHash: built.txHash,
      txHash: built.txHash,
      requiredSigners: input.signers.map((signer) => signer.keyHash),
      signers: input.signers,
      sponsorInputs: input.sponsorInputs,
      validFromSlot: BigInt(built.validity.fromSlot),
      validToSlot: BigInt(built.validity.toSlot),
      status: "built",
      createdByOrg: input.createdByOrg,
      createdAt: input.now,
      updatedAt: input.now,
    })
    .returning();
  if (row === undefined) throw new Error("the transaction was not stored");
  return row;
}

export async function findTransaction(
  db: Db | DbTransaction,
  id: string,
): Promise<TransactionRow | undefined> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) return undefined;
  const [row] = await db.select().from(transactions).where(eq(transactions.id, id));
  return row;
}

/** Moves a row along the state machine and records the step. Returns the row as it is afterwards. */
async function move(
  tx: DbTransaction,
  row: TransactionRow,
  event: TransactionEvent,
  now: Date,
  set: Partial<typeof transactions.$inferInsert> = {},
): Promise<TransactionRow> {
  const from = row.status;
  const to = nextStatus(from, event);
  const step: Transition = { from, to, event, at: now.toISOString() };
  const [moved] = await tx
    .update(transactions)
    .set({ ...set, status: to, history: [...((row.history ?? []) as Transition[]), step], updatedAt: now })
    .where(and(eq(transactions.id, row.id), eq(transactions.status, from)))
    .returning();
  if (moved === undefined) throw new Error("the transaction changed while it was being moved");
  if (row.createdByOrg !== null && to !== "signed")
    await appendEvent(tx, {
      audienceOrgId: row.createdByOrg,
      type: `transaction.${to}`,
      titleId: null,
      subjectId: row.id,
      data: { transactionId: row.id, status: to, txHash: row.txHash },
    });
  return moved;
}

async function serviceAudit(
  db: Db | DbTransaction,
  entry: {
    action: string;
    outcome: "success" | "denied" | "error";
    transactionId: string;
    details: AuditDetails;
  },
  now: Date,
  requestId?: string,
): Promise<void> {
  assertSafeDetails(entry.details);
  await db.insert(auditLog).values({
    at: now,
    actorType: "system",
    actorId: null,
    organisationId: null,
    action: entry.action,
    targetType: "transaction",
    targetId: entry.transactionId,
    requestId: requestId ?? null,
    outcome: entry.outcome,
    details: entry.details,
  });
}

/** The row, locked until the caller's database transaction ends. */
async function lock(tx: DbTransaction, id: string): Promise<TransactionRow | undefined> {
  if ((await findTransaction(tx, id)) === undefined) return undefined;
  const [row] = await tx.select().from(transactions).where(eq(transactions.id, id)).for("update");
  return row;
}

/**
 * Takes a witness set sent from outside. Every witness in it must be a signature over the stored
 * transaction ID by a key that is expected from outside, from an organisation that may send it.
 * One bad witness refuses the whole set, and nothing is stored. Sending a witness again changes
 * nothing. Then `finalise` runs.
 * @throws TransactionError `not-found`, `not-signable`, `expired`, `invalid-witness`
 */
export async function addExternalWitness(
  deps: TransactionDeps,
  input: { transactionId: string; witnessSet: string; callerOrganisationId: string; requestId?: string },
): Promise<TransactionRow> {
  const { db } = deps;
  const stored = await db.transaction(async (tx) => {
    const row = await lock(tx, input.transactionId);
    if (row === undefined) throw new TransactionError("not-found", "no such transaction");
    const signers = signersOfRow(row);
    const mayKnow =
      row.createdByOrg === input.callerOrganisationId ||
      signers.some((signer) => signer.organisationId === input.callerOrganisationId);
    // To anyone else the transaction does not exist.
    if (!mayKnow) throw new TransactionError("not-found", "no such transaction");

    let offered: KeyWitness[];
    try {
      offered = readWitnessSet(input.witnessSet);
    } catch (error) {
      if (!(error instanceof TxBytesError)) throw error;
      throw new TransactionError("invalid-witness", "the witness set cannot be read");
    }
    const have = witnessesOfRow(row);
    // The same witnesses again: the answer is the current state, whatever it is now.
    const repeated = offered.every((witness) => {
      const known = have[keyHashOf(witness.publicKey)];
      return known?.publicKey === witness.publicKey && known.signature === witness.signature;
    });
    if (repeated) return row;

    if (row.status !== "built")
      throw new TransactionError("not-signable", "the transaction no longer takes witnesses");
    if (row.validToSlot !== null && BigInt(await deps.chain.tipSlot()) >= row.validToSlot)
      throw new TransactionError("expired", "the transaction's validity window has passed");

    const accepted: Witnesses = { ...have };
    for (const witness of offered) {
      const keyHash = keyHashOf(witness.publicKey);
      const signer = signers.find((candidate) => candidate.keyHash === keyHash);
      // An unknown key, a key custody or the sponsor signs with, a key of another organisation, a bad signature.
      if (
        signer === undefined ||
        signer.source !== "external" ||
        signer.organisationId !== input.callerOrganisationId ||
        !verifyWitness(witness, row.txHash ?? "")
      )
        throw new TransactionError("invalid-witness", "a witness is not valid for this transaction");
      accepted[keyHash] = witness;
    }
    const [updated] = await tx
      .update(transactions)
      .set({ witnesses: accepted, updatedAt: deps.now() })
      .where(eq(transactions.id, row.id))
      .returning();
    return updated ?? row;
  });
  return stored.status === "built" ? finalise(deps, stored.id, input.requestId) : stored;
}

/**
 * Finishes a transaction whose outside witnesses are all there: custody signs for its keys, the
 * fee sponsor signs last, the row becomes `signed`. If a witness from outside is still missing,
 * nothing happens. If custody or the sponsor refuses, the row becomes `failed`: the transaction
 * was not what was approved, and it will never be signed.
 */
export function finalise(
  deps: TransactionDeps,
  transactionId: string,
  requestId?: string,
): Promise<TransactionRow> {
  const work = () => finaliseNow(deps, transactionId, requestId);
  return deps.exclusive === undefined ? work() : deps.exclusive(work);
}

async function finaliseNow(
  deps: TransactionDeps,
  transactionId: string,
  requestId?: string,
): Promise<TransactionRow> {
  const { db, now } = deps;
  return db.transaction(async (tx) => {
    let row = await lock(tx, transactionId);
    if (row === undefined) throw new TransactionError("not-found", "no such transaction");
    if (row.status !== "built") return row;
    const signers = signersOfRow(row);
    const witnesses: Witnesses = { ...witnessesOfRow(row) };
    if (signers.some((signer) => signer.source === "external" && witnesses[signer.keyHash] === undefined))
      return row;
    // A custody key signs for an approval. Where none has been given yet, the transaction waits.
    if (
      signers.some(
        (signer) =>
          signer.source === "custody" &&
          signer.intentId === undefined &&
          witnesses[signer.keyHash] === undefined,
      )
    )
      return row;

    const fail = async (current: TransactionRow, reason: string) =>
      move(tx, current, "rejected", now(), { error: reason });

    for (const signer of signers.filter((candidate) => candidate.source === "custody")) {
      if (witnesses[signer.keyHash] !== undefined) continue;
      try {
        const witness = await deps.custody.sign({
          txCbor: row.cborUnsigned,
          intentId: signer.intentId ?? "",
          keyHash: signer.keyHash,
          requestId,
        });
        // Custody signed the hash of the bytes it was given. It must be the stored transaction's.
        if (witness.bodyHash !== row.txHash || !verifyWitness(witness, row.txHash))
          return fail(row, "custody-refused:body-changed");
        witnesses[signer.keyHash] = { publicKey: witness.publicKey, signature: witness.signature };
      } catch (error) {
        if (!(error instanceof CustodyRefusal)) throw error;
        // Custody wrote its own audit row, with the reason.
        return fail(row, `custody-refused:${error.code}`);
      }
    }

    const sponsor = signers.find((candidate) => candidate.source === "sponsor");
    if (sponsor !== undefined && witnesses[sponsor.keyHash] === undefined) {
      const view = deps.readTransaction(row.cborUnsigned);
      const inputs = [];
      for (const ref of view.inputs) {
        const [found] = await deps.chain.fetchUTxOs(ref.txHash, ref.outputIndex);
        inputs.push({
          ref: `${ref.txHash}#${ref.outputIndex}`,
          address: found?.output.address ?? null,
          lovelace: BigInt(found?.output.amount.find((held) => held.unit === "lovelace")?.quantity ?? "0"),
        });
      }
      try {
        const witness = await sponsorWitness(deps.sponsor, {
          status: row.status,
          txCbor: row.cborUnsigned,
          txHash: row.txHash ?? "",
          bodyHash: bodyHashOf(row.cborUnsigned),
          others: signers
            .filter((candidate) => candidate.source !== "sponsor")
            .map((candidate) => ({
              keyHash: candidate.keyHash,
              present: witnesses[candidate.keyHash] !== undefined,
            })),
          reserved: row.sponsorInputs,
          inputs,
          outputs: view.outputs.map((output) => ({ address: output.address, lovelace: output.lovelace })),
          fee: view.fee,
          titleAddress: deps.titleAddress,
        });
        if (keyHashOf(witness.publicKey) !== sponsor.keyHash || !verifyWitness(witness, row.txHash ?? ""))
          throw new SponsorError("key-file-mismatch", "the fee sponsor's witness is not its key's");
        witnesses[sponsor.keyHash] = witness;
        await serviceAudit(
          tx,
          {
            action: "sponsor.signed",
            outcome: "success",
            transactionId: row.id,
            details: { purpose: row.purpose, bodyHash: row.txHash ?? "" },
          },
          now(),
          requestId,
        );
      } catch (error) {
        if (!(error instanceof SponsorError)) throw error;
        await serviceAudit(
          tx,
          {
            action: "sponsor.refused",
            outcome: "denied",
            transactionId: row.id,
            details: { purpose: row.purpose, reason: error.code },
          },
          now(),
          requestId,
        );
        return fail(row, `sponsor-refused:${error.code}`);
      }
    }

    row = await move(tx, row, "allWitnessed", now(), { witnesses });
    return row;
  });
}

/**
 * Records the approval a custody signer was waiting for: the intent its signature will be checked
 * against. Only for a transaction that is still unsigned, and only where no intent was named.
 * Returns whether a signer was waiting.
 */
export async function approveCustodySigner(
  db: Db,
  transactionId: string,
  keyHash: string,
  intentId: string,
): Promise<boolean> {
  return db.transaction(async (tx) => {
    const row = await lock(tx, transactionId);
    if (row === undefined || row.status !== "built") return false;
    const signers = signersOfRow(row);
    const waiting = signers.find(
      (signer) => signer.source === "custody" && signer.keyHash === keyHash && signer.intentId === undefined,
    );
    if (waiting === undefined) return false;
    await tx
      .update(transactions)
      .set({ signers: signers.map((signer) => (signer === waiting ? { ...signer, intentId } : signer)) })
      .where(eq(transactions.id, transactionId));
    return true;
  });
}

/** The stored transaction with every stored witness: what is submitted. The sponsor's witness is last. */
export function signedTransaction(row: TransactionRow): string {
  const witnesses = witnessesOfRow(row);
  const ordered = signersOfRow(row)
    .slice()
    .sort((a, b) => Number(a.source === "sponsor") - Number(b.source === "sponsor"))
    .flatMap((signer) => {
      const witness = witnesses[signer.keyHash];
      return witness === undefined ? [] : [witness];
    });
  return withWitnesses(row.cborUnsigned, ordered);
}

export type SubmitDeps = {
  db: Db;
  /** Hands a signed transaction to a node. Resolves with the transaction ID, rejects with the node's or the network's error. */
  submitTx(txCbor: string): Promise<string>;
  tipSlot(): Promise<number>;
  /** Whether a failed submission was the provider being down (try again) and not the node's refusal (final). */
  isOutage(error: unknown): boolean;
  now: () => Date;
};

export type SubmitOutcome = "submitted" | "failed" | "expired" | "retry" | "not-signed";

/** The node's own words about a refused transaction, kept short. They are about the transaction, not about anyone. */
function nodeMessage(error: unknown): string {
  let text = "the node refused the transaction";
  if (error instanceof Error) text = error.message;
  else if (typeof error === "string") text = error;
  else if (typeof error === "object" && error !== null) {
    // Some providers throw the node's answer as plain data.
    try {
      text = JSON.stringify(error);
    } catch {
      // Not writable as JSON: the fixed text stands.
    }
  }
  return text.replace(/\s+/g, " ").slice(0, 1000);
}

/**
 * Submits a signed transaction (the worker's `tx-submit` job). A node's refusal is final: the row
 * becomes `failed` with the node's message and is never sent again. A provider that is down
 * leaves the row `signed` for the next run, for as long as the validity window is open; past it,
 * the row becomes `expired`. Submitting a transaction that is already submitted does nothing.
 */
export async function submitTransaction(deps: SubmitDeps, transactionId: string): Promise<SubmitOutcome> {
  const { db, now } = deps;
  const row = await findTransaction(db, transactionId);
  if (row?.status !== "signed") return "not-signed";
  const finish = (event: TransactionEvent, set: Partial<typeof transactions.$inferInsert>) =>
    db.transaction(async (tx) => {
      const current = await lock(tx, row.id);
      if (current?.status === "signed") await move(tx, current, event, now(), set);
    });

  if (row.validToSlot !== null && BigInt(await deps.tipSlot()) >= row.validToSlot) {
    await finish("windowPassed", {});
    return "expired";
  }
  try {
    await deps.submitTx(signedTransaction(row));
  } catch (error) {
    if (deps.isOutage(error)) return "retry";
    await finish("rejected", { error: nodeMessage(error) });
    return "failed";
  }
  await finish("accepted", { submittedAt: now() });
  return "submitted";
}

/** The signed transactions waiting to be submitted, oldest first. */
export async function signedTransactionIds(db: Db): Promise<string[]> {
  const rows = await db
    .select({ id: transactions.id })
    .from(transactions)
    .where(eq(transactions.status, "signed"))
    .orderBy(transactions.createdAt);
  return rows.map((row) => row.id);
}

/** The fee sponsor outputs that open transactions have reserved. Call it under the sponsor lock. */
export async function reservedSponsorOutputs(tx: DbTransaction): Promise<Set<string>> {
  const rows = await tx
    .select({ sponsorInputs: transactions.sponsorInputs })
    .from(transactions)
    .where(inArray(transactions.status, ["built", "signed", "submitted"]));
  return new Set(rows.flatMap((row) => row.sponsorInputs));
}

/** Takes the lock under which sponsor outputs are reserved, for the length of the database transaction. */
export async function lockSponsorPool(tx: DbTransaction): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fee-sponsor'))`);
}

// --- What a caller is shown ------------------------------------------------------------------------

export type PresentedTransaction = {
  id: string;
  purpose: string;
  status: TransactionStatus;
  txHash?: string;
  titleId?: string;
  /** The unsigned transaction, while it can still be signed. */
  cbor?: string;
  requiredSigners: { role: string; signed: boolean }[];
  /** When the validity window ends. */
  validTo?: string;
  error?: { title: string; detail?: string; nodeMessage?: string };
};

const ERROR_TITLES: Record<string, string> = {
  failed: "The transaction failed",
  expired: "The transaction expired before it was submitted",
};

/**
 * A transaction as a party sees it. No organisation is named: who asked for a transaction would
 * name the lender. A signer is shown by its role and whether it has signed, never by its key.
 */
export function presentTransaction(
  row: TransactionRow,
  slotToDate: (slot: bigint) => Date | undefined,
): PresentedTransaction {
  const witnesses = witnessesOfRow(row);
  const validTo = row.validToSlot === null ? undefined : slotToDate(row.validToSlot);
  const refusedInside =
    row.error?.startsWith("custody-refused:") || row.error?.startsWith("sponsor-refused:");
  return {
    id: row.id,
    purpose: row.purpose,
    status: row.status,
    ...(row.txHash === null ? {} : { txHash: row.txHash }),
    ...(row.titleId === null ? {} : { titleId: row.titleId }),
    ...(row.status === "built" ? { cbor: row.cborUnsigned } : {}),
    requiredSigners: signersOfRow(row).map((signer) => ({
      role: signer.role,
      signed: isFinal(row.status)
        ? row.status === "confirmed"
        : row.status !== "built" || witnesses[signer.keyHash] !== undefined,
    })),
    ...(validTo === undefined ? {} : { validTo: validTo.toISOString() }),
    ...(row.status === "failed" || row.status === "expired"
      ? {
          error: {
            title: ERROR_TITLES[row.status] ?? "The transaction did not go through",
            // A refusal inside the platform is shown as its code; a node's refusal in the node's own words.
            ...(row.error === null || row.error === undefined
              ? {}
              : refusedInside
                ? { detail: row.error }
                : { nodeMessage: row.error }),
          },
        }
      : {}),
  };
}
