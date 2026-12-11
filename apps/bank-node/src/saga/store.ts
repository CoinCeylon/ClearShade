/*
 * Reading and writing sagas (#31, step 1 of "How to do it").
 *
 * Every change of a saga is one database transaction that writes four things together: the
 * saga row (with an optimistic `version` check), a `saga_events` row for the console's stepper,
 * and an `audit_log` row. Either all of it is written or none.
 */
import { and, eq, sql } from "drizzle-orm";

import type { Audit } from "../audit.js";
import type { Tx } from "../db/client.js";
import { sagaEvents, sagas } from "../db/schema.js";
import type { Detail, Saga, SagaData, SagaState, Transition } from "./types.js";

/** Another writer changed the saga since it was read. The caller reads it again. */
export class SagaVersionConflict extends Error {
  constructor(sagaId: string) {
    super(`saga ${sagaId} was changed by another writer`);
    this.name = "SagaVersionConflict";
  }
}

type Row = typeof sagas.$inferSelect;

export const toSaga = (row: Row): Saga => ({
  id: row.id,
  financingRequestId: row.financingRequestId,
  loanId: row.loanId,
  step: row.step,
  state: row.state as SagaState,
  data: row.data as SagaData,
  attempts: row.attempts,
  version: row.version,
});

/** Seconds to wait after `attempts` failures in a row: 5, 10, 20, ... up to 5 minutes. */
export const retryDelaySeconds = (attempts: number): number =>
  Math.min(5 * 2 ** Math.max(attempts - 1, 0), 300);

export type Applied = { step: number; state: SagaState; data: SagaData };

/**
 * Writes what a transition makes of a saga. `now` is the local time: it only schedules the next
 * look, it never decides anything about a chain.
 */
export async function applyTransition(
  tx: Tx,
  audit: Audit,
  saga: Saga,
  transition: Transition,
  now: Date,
  actor = "system",
): Promise<Applied> {
  let step = saga.step;
  let state: SagaState = saga.state;
  let attempts = 0;
  let lastError: string | null = null;
  let nextAttemptAt: Date | null = null;
  let detail: Detail = {};
  let data = saga.data;
  let kind: string = transition.to;

  switch (transition.to) {
    case "step":
      step = transition.step;
      state = transition.state ?? "running";
      break;
    case "wait":
      nextAttemptAt = new Date(now.getTime() + transition.seconds * 1000);
      break;
    case "retry":
      attempts = saga.attempts + 1;
      lastError = transition.reason;
      nextAttemptAt = new Date(now.getTime() + retryDelaySeconds(attempts) * 1000);
      detail = { reason: transition.reason, attempts };
      break;
    case "refuse":
      state = "refused";
      detail = { code: transition.code };
      kind = "refused";
      break;
    case "done":
      state = transition.state;
      kind = transition.state;
      break;
    case "alert":
      state = "alert";
      lastError = transition.reason;
      detail = { reason: transition.reason };
      break;
  }
  if ("data" in transition && transition.data) data = { ...data, ...transition.data };
  if (transition.to === "refuse") data = { ...data, refusal: { ...data.refusal, code: transition.code } };
  if ("detail" in transition && transition.detail) detail = { ...detail, ...transition.detail };

  const updated = await tx
    .update(sagas)
    .set({
      step,
      state,
      data,
      attempts,
      lastError,
      nextAttemptAt,
      loanId: data.loanId ?? saga.loanId,
      version: saga.version + 1,
      updatedAt: now,
    })
    .where(and(eq(sagas.id, saga.id), eq(sagas.version, saga.version)))
    .returning({ id: sagas.id });
  if (updated.length !== 1) throw new SagaVersionConflict(saga.id);

  await tx.insert(sagaEvents).values({
    sagaId: saga.id,
    step,
    fromState: `${saga.state}:${saga.step}`,
    toState: `${state}:${step}`,
    detail: { kind, ...detail },
    at: now,
  });
  await audit(
    {
      actor,
      action: `saga.${kind}`,
      subject: saga.id,
      detail: { fromStep: saga.step, step, state, ...detail },
    },
    tx,
  );
  return { step, state, data };
}

/** Locks one saga row for the rest of the transaction and returns it, or null. */
export async function lockSaga(tx: Tx, sagaId: string): Promise<Saga | null> {
  const rows = await tx.select().from(sagas).where(eq(sagas.id, sagaId)).for("update");
  const [row] = rows;
  return row ? toSaga(row) : null;
}

/**
 * Locks the next saga that is due, skipping any that another runner holds, so two processes of
 * one bank never run the same saga. Null when none is due.
 */
export async function lockNextDue(tx: Tx, now: Date): Promise<Saga | null> {
  const rows = await tx
    .select()
    .from(sagas)
    .where(
      sql`${sagas.state} = 'running' and (${sagas.nextAttemptAt} is null or ${sagas.nextAttemptAt} <= ${now})`,
    )
    .orderBy(sagas.updatedAt)
    .limit(1)
    .for("update", { skipLocked: true });
  const [row] = rows;
  return row ? toSaga(row) : null;
}
