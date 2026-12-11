/*
 * The saga runner (#31): one loop per bank node.
 *
 * Each turn it locks one saga that is due (`FOR UPDATE SKIP LOCKED`, so a second process skips
 * it), runs that saga's current step, and writes the step's transition, its event and its
 * audit row in the same database transaction that holds the lock. A step that throws is a
 * retry: the saga stays where it is and is looked at again later, with backoff.
 *
 * Steps write what must survive a crash (the claim secret, the nonce, the one-time key) through
 * the pool, outside this transaction, so those rows are committed before the step does anything
 * that cannot be undone. That is why every step first looks for what an earlier run left.
 */
import { MidnightError } from "@clearshade/midnight";

import { MidnightNotReady } from "../midnight/client.js";
import { PlatformProblem, PlatformUnavailable } from "../platform/client.js";
import { pollIntake } from "./steps/01-intake.js";
import { verify } from "./steps/02-verify.js";
import { checkNotFinanced } from "./steps/03-already-financed.js";
import { awaitApproval } from "./steps/04-approval.js";
import { persistSecrets } from "./steps/05-persist-secrets.js";
import { registerClaim } from "./steps/06-register-claim.js";
import { requestPledge } from "./steps/07-request-pledge.js";
import { checkPledge } from "./steps/08-signing-policy.js";
import { signAndConfirm } from "./steps/09-sign-and-confirm.js";
import { compensate } from "./steps/10-compensate.js";
import { disburse } from "./steps/11-disburse.js";
import { applyTransition, lockNextDue } from "./store.js";
import type { SagaDeps, Step, Transition } from "./types.js";

/** Step 1 is the intake, which makes sagas; a saga itself starts at step 2. */
export const STEPS: Readonly<Record<number, Step>> = {
  2: verify,
  3: checkNotFinanced,
  4: awaitApproval,
  5: persistSecrets,
  6: registerClaim,
  7: requestPledge,
  8: checkPledge,
  9: signAndConfirm,
  10: compensate,
  11: disburse,
};

/** What goes in the saga's record about a failure: a code or a class name, never a message. */
export function failureReason(error: unknown): string {
  if (error instanceof MidnightError) return `midnight:${error.code}`;
  if (error instanceof MidnightNotReady) return "midnight:wallet_not_ready";
  if (error instanceof PlatformUnavailable) return "platform:unavailable";
  if (error instanceof PlatformProblem) return `platform:http_${error.status}`;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Za-z0-9_:-]{1,40}$/.test(code)) return code;
  return error instanceof Error ? error.name : "error";
}

export type SagaRunner = {
  /** Runs one step of one saga that is due. False when none was due. */
  runOne(): Promise<boolean>;
  /** Runs steps until no saga is due now. Returns how many steps ran. */
  runDue(limit?: number): Promise<number>;
  /** Reads the platform's event feed once. Returns how many new cases it opened. */
  pollIntake(): Promise<number>;
  /** Starts the loop: intake and due sagas, every `intervalMs`. */
  start(intervalMs?: number): void;
  stop(): Promise<void>;
};

export function createSagaRunner(deps: SagaDeps): SagaRunner {
  const { db, audit, log } = deps;
  let timer: NodeJS.Timeout | undefined;
  let turn: Promise<void> = Promise.resolve();
  let stopped = false;

  const runOne = (): Promise<boolean> =>
    db.transaction(async (tx) => {
      const now = new Date(deps.clock());
      const saga = await lockNextDue(tx, now);
      if (saga === null) return false;

      let transition: Transition;
      const step = STEPS[saga.step];
      if (step === undefined) {
        transition = { to: "alert", reason: "unknown_step" };
      } else {
        try {
          transition = await step(deps, saga);
        } catch (error) {
          transition = { to: "retry", reason: failureReason(error) };
        }
      }
      const applied = await applyTransition(tx, audit, saga, transition, new Date(deps.clock()));
      const fields = { sagaId: saga.id, fromStep: saga.step, step: applied.step, state: applied.state };
      if (transition.to === "alert")
        log.error({ ...fields, reason: transition.reason }, "saga needs an operator");
      else if (transition.to === "retry")
        log.warn({ ...fields, reason: transition.reason }, "saga step will be retried");
      else log.info({ ...fields, to: transition.to }, "saga step");
      return true;
    });

  const runDue = async (limit = 200): Promise<number> => {
    let ran = 0;
    while (ran < limit && (await runOne())) ran += 1;
    return ran;
  };

  const once = async () => {
    try {
      await pollIntake(deps);
    } catch (error) {
      log.warn({ reason: failureReason(error) }, "the event feed could not be read");
    }
    try {
      await runDue();
    } catch (error) {
      log.error({ reason: failureReason(error) }, "the saga runner failed a turn");
    }
  };

  return {
    runOne,
    runDue,
    pollIntake: () => pollIntake(deps),
    start(intervalMs = 5_000) {
      const schedule = () => {
        if (stopped) return;
        timer = setTimeout(() => {
          turn = once().finally(schedule);
        }, intervalMs);
      };
      turn = once().finally(schedule);
    },
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await turn;
    },
  };
}
