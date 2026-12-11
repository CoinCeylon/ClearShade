import { AI_CHECK_JOB, AI_CHECK_RETRY } from "@clearshade/shared";
import { describe, expect, it, vi } from "vitest";

import { AiCheckRetry, type AiCheckDeps } from "../../src/checks/ai-check.job.js";
import { ModelCallError } from "../../src/checks/extract.js";
import {
  registerAiCheckJob,
  type AiCheckJobLog,
  type JobQueue,
  type QueuedJob,
  type RetryOptions,
} from "../../src/checks/register.js";
import { CHECK_ID, consistentFiles, consistentModel, ORG_ID, setUp } from "./extraction-fixtures.js";
import { TITLE_ID } from "./fixtures.js";
import { paintUnhurried, SLOW_MACHINE_MS } from "./slow-machine.js";

// Some tests here run a whole check, which paints pages: see slow-machine.ts.
vi.setConfig({ testTimeout: SLOW_MACHINE_MS });

/* No queue and no model: the queue is the few lines below, and every answer is a hand-written stand-in. */

/** A queue that keeps what was registered, so that a test can deliver a job as pg-boss would. */
function fakeQueue() {
  const registered: { name: string; options: RetryOptions; handler: (job: QueuedJob) => Promise<void> }[] =
    [];
  const queue: JobQueue = {
    work: (name, options, handler) => {
      registered.push({ name, options, handler });
      return Promise.resolve();
    },
  };
  const deliver = (data: unknown, retryCount = 0, id = "job-1") => {
    const handler = registered[0]?.handler;
    if (handler === undefined) throw new Error("no handler was registered");
    return handler({ id, data, retryCount });
  };
  return { queue, registered, deliver };
}

async function registered(deps: AiCheckDeps) {
  const made = fakeQueue();
  const log: AiCheckJobLog[] = [];
  await registerAiCheckJob(made.queue, deps, (entry) => log.push(entry));
  return { ...made, log };
}

/** Deps whose store must not be touched: any use of it fails the test. */
const untouchable = (): AiCheckDeps => {
  const { deps } = setUp(consistentFiles(), consistentModel());
  const refuse = (): never => {
    throw new Error("the store was used");
  };
  const store: AiCheckDeps["store"] = {
    get: refuse,
    documentsOf: refuse,
    markExtracting: refuse,
    saveExtraction: refuse,
    fail: refuse,
    complete: refuse,
  };
  return { ...deps, store };
};

const world = (model = consistentModel()) => {
  const made = setUp(consistentFiles(), model);
  made.deps.paintPage = paintUnhurried;
  return made;
};

describe("registerAiCheckJob", () => {
  it("registers one handler, for `ai-check`, tried again twice with a wait that doubles from 30 seconds", async () => {
    const { registered: handlers } = await registered(untouchable());
    expect(handlers).toHaveLength(1);
    expect(handlers[0]?.name).toBe("ai-check");
    expect(handlers[0]?.name).toBe(AI_CHECK_JOB);
    expect(handlers[0]?.options).toEqual({ retryLimit: 2, retryDelaySeconds: 30, retryBackoff: true });
    // Its own copy: a queue that changes its options does not change the shared constant.
    expect(handlers[0]?.options).not.toBe(AI_CHECK_RETRY);
    expect(Object.isFrozen(AI_CHECK_RETRY)).toBe(true);
  });

  it("waits for the queue to take the handler, and passes on a queue that refuses", async () => {
    const order: string[] = [];
    const slow: JobQueue = {
      work: async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("taken");
      },
    };
    await registerAiCheckJob(slow, untouchable());
    order.push("returned");
    expect(order).toEqual(["taken", "returned"]);
    await expect(
      registerAiCheckJob({ work: () => Promise.reject(new Error("no queue")) }, untouchable()),
    ).rejects.toThrow("no queue");
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a string", CHECK_ID],
    ["an empty object", {}],
    ["an ID that is not one", { checkId: "not-a-check" }],
    ["a number", { checkId: 1 }],
    ["an ID with more beside it", { checkId: CHECK_ID, titleId: TITLE_ID }],
    ["a list", [{ checkId: CHECK_ID }]],
  ])("drops a job that carries %s: no check is read and the queue does not retry", async (_name, data) => {
    const { deliver, log } = await registered(untouchable());
    await expect(deliver(data)).resolves.toBeUndefined();
    expect(log).toEqual([{ event: "ai-check.job.refused", jobId: "job-1", reason: "bad-payload" }]);
  });

  it("drops a job for a check that does not exist", async () => {
    const { deps, store } = world();
    const { deliver, log } = await registered(deps);
    const absent = "5e7e0d1b-00c9-4000-8000-000000000009";
    await expect(deliver({ checkId: absent })).resolves.toBeUndefined();
    expect(log).toEqual([{ event: "ai-check.job.refused", jobId: "job-1", reason: "no-such-check" }]);
    expect(store.statusesOf(CHECK_ID)).toEqual(["queued"]);
  });

  it("runs the check a job names, to its signed report, and tells the exporter with the outcome only", async () => {
    const { deps, store } = world();
    const { deliver, log } = await registered(deps);
    await deliver({ checkId: CHECK_ID });
    expect(store.statusesOf(CHECK_ID)).toEqual(["queued", "extracting", "extracted", "completed"]);
    expect(log).toEqual([
      { event: "ai-check.job.done", jobId: "job-1", checkId: CHECK_ID, result: "completed" },
    ]);

    // `check.completed`: who it is for, the title, the check and the outcome.
    const events = store.events();
    expect(events).toEqual([
      {
        audienceOrgId: ORG_ID,
        type: "check.completed",
        titleId: TITLE_ID,
        subjectId: CHECK_ID,
        data: { checkId: CHECK_ID, titleId: TITLE_ID, outcome: "pass" },
      },
    ]);
    // Never a bill number, an amount, a party or a salt: nothing the documents say.
    const text = JSON.stringify(events);
    for (const quote of ["CS-DOL", "48,500", "48500", "Demo Tea", "Demo Importer", "Demo Voyager", "salt"])
      expect(text, quote).not.toContain(quote);
    expect(Object.keys(events[0] ?? {}).sort()).toEqual([
      "audienceOrgId",
      "data",
      "subjectId",
      "titleId",
      "type",
    ]);
    expect(Object.keys(events[0]?.data ?? {}).sort()).toEqual(["checkId", "outcome", "titleId"]);

    // The same job delivered again (a queue delivers at least once) signs nothing and tells nobody.
    await deliver({ checkId: CHECK_ID }, 0, "job-2");
    expect(store.events()).toHaveLength(1);
    expect(log.at(-1)).toEqual({
      event: "ai-check.job.done",
      jobId: "job-2",
      checkId: CHECK_ID,
      result: "completed",
    });
  });

  it("throws a transient failure to the queue, three times in all, and fails the check on the last", async () => {
    const model = consistentModel().set("lc-terms.pdf", () => {
      throw new ModelCallError(true, "overloaded_error", 529);
    });
    const { deps, store } = world(model);
    const { deliver, log } = await registered(deps);

    for (const retryCount of [0, 1]) {
      const thrown = await deliver({ checkId: CHECK_ID }, retryCount).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(AiCheckRetry);
      // What the queue stores of a failed job: the check's ID and an error type.
      expect((thrown as Error).message).toBe(`ai-check ${CHECK_ID}: overloaded_error`);
      expect(store.failureOf(CHECK_ID)).toBeUndefined();
      expect(log.at(-1)).toEqual({
        event: "ai-check.job.retry",
        jobId: "job-1",
        checkId: CHECK_ID,
        errorType: "overloaded_error",
        lastAttempt: false,
      });
    }
    // The queue's last delivery: `retryCount` has reached the limit.
    await expect(deliver({ checkId: CHECK_ID }, AI_CHECK_RETRY.retryLimit)).rejects.toBeInstanceOf(
      AiCheckRetry,
    );
    expect(log.at(-1)).toMatchObject({ event: "ai-check.job.retry", lastAttempt: true });
    expect(store.failureOf(CHECK_ID)).toBe("overloaded_error");
    expect(store.statusesOf(CHECK_ID).at(-1)).toBe("failed");
    expect(model.calls.filter((call) => call.docType === "lc_terms")).toHaveLength(3);

    // A failed check is done with: the job returns, and the queue has nothing to retry.
    await expect(deliver({ checkId: CHECK_ID }, 0, "job-9")).resolves.toBeUndefined();
    expect(log.at(-1)).toEqual({
      event: "ai-check.job.done",
      jobId: "job-9",
      checkId: CHECK_ID,
      result: "failed",
    });
    expect(model.calls.filter((call) => call.docType === "lc_terms")).toHaveLength(3);
  });

  it.each([
    [0, false],
    [1, false],
    [2, true],
    [3, true],
    [Number.NaN, false],
    [1.5, false],
    [-1, false],
  ])("a delivery with retryCount %s is the last attempt: %s", async (retryCount, last) => {
    const model = consistentModel().set("invoice.pdf", () => {
      throw new ModelCallError(true, "api_error", 500);
    });
    const { deps, store } = world(model);
    const { deliver, log } = await registered(deps);
    await expect(deliver({ checkId: CHECK_ID }, retryCount)).rejects.toBeInstanceOf(AiCheckRetry);
    expect(log.at(-1)).toMatchObject({ lastAttempt: last });
    expect(store.failureOf(CHECK_ID)).toBe(last ? "api_error" : undefined);
  });

  it("does not retry a check that cannot be done: the model refused for good", async () => {
    const model = consistentModel().set("invoice.pdf", () => {
      throw new ModelCallError(false, "invalid_request_error", 400);
    });
    const { deps, store } = world(model);
    const { deliver, log } = await registered(deps);
    await expect(deliver({ checkId: CHECK_ID })).resolves.toBeUndefined();
    expect(store.failureOf(CHECK_ID)).toBe("invalid_request_error");
    expect(log).toEqual([
      { event: "ai-check.job.done", jobId: "job-1", checkId: CHECK_ID, result: "failed" },
    ]);
  });

  it("gives the queue a message of its own when something unexpected is thrown, never the error's", async () => {
    const SECRET = "postgres://worker:hunter2@db/clearshade TOTAL USD 48,500.00";
    const { deps } = world();
    const broken: AiCheckDeps = {
      ...deps,
      store: Object.assign(Object.create(deps.store) as AiCheckDeps["store"], {
        get: () => Promise.reject(new Error(SECRET)),
      }),
    };
    const { deliver, log } = await registered(broken);
    const thrown = await deliver({ checkId: CHECK_ID }).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(AiCheckRetry);
    expect((thrown as Error).message).toBe(`ai-check ${CHECK_ID}: unexpected-error`);
    expect((thrown as Error).cause).toBeUndefined();
    expect(JSON.stringify(log)).not.toContain("hunter2");
    expect(JSON.stringify(log)).not.toContain("48,500");
    expect(log).toEqual([
      {
        event: "ai-check.job.retry",
        jobId: "job-1",
        checkId: CHECK_ID,
        errorType: "unexpected-error",
        lastAttempt: false,
      },
    ]);
  });
});
