import {
  canonicalJson,
  CheckReport,
  CompletedCheck,
  verifyCheckReport,
  type PendingCheck,
} from "@clearshade/shared";
import { describe, expect, it } from "vitest";

import { CheckNotReady, completeCheck, type CompleteCheckDeps } from "../../src/checks/complete-check.js";
import {
  CheckAlreadyCompleted,
  CheckNotFound,
  InMemoryCheckStore,
  type CheckCompletedEvent,
  type CheckStore,
} from "../../src/checks/store.js";
import {
  consistent,
  g,
  NOW,
  overAmount,
  refused,
  TEST_KEY,
  TITLE,
  TITLE_ID,
  withField,
  SANCTIONS,
} from "./fixtures.js";

const CHECK_ID = "5e7e0d1b-00c1-4000-8000-000000000001";
const SECOND_CHECK_ID = "5e7e0d1b-00c2-4000-8000-000000000002";
const EXPORTER_ORG = "5e7e0d1b-00e1-4000-8000-00000000000e";

const pending = (overrides: Partial<PendingCheck> = {}): PendingCheck => ({
  id: CHECK_ID,
  titleId: TITLE_ID,
  requestedByOrganisationId: EXPORTER_ORG,
  createdAt: "2026-12-12T07:59:30.000Z",
  status: "extracted",
  extraction: consistent(),
  ...overrides,
});

function setup(check: PendingCheck = pending(), now: Date = NOW) {
  const store = new InMemoryCheckStore();
  store.put(check);
  let clockReads = 0;
  const deps: CompleteCheckDeps = {
    store,
    key: TEST_KEY,
    sanctions: SANCTIONS,
    now: () => {
      clockReads += 1;
      return now;
    },
  };
  return { store, deps, clockReads: () => clockReads };
}

describe("completing a check", () => {
  it("applies the rules, signs the report and stores the check as completed", async () => {
    const { store, deps } = setup();
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });

    expect(completed.status).toBe("completed");
    expect(completed.outcome).toBe("pass");
    expect(completed.rulesetVersion).toBe("2026.12.1");
    expect(completed.model).toBe("claude-opus-5-5");
    expect(completed.publicKey).toBe(TEST_KEY.publicKeyHex);
    expect(completed.createdAt).toBe("2026-12-12T07:59:30.000Z");
    expect(completed.completedAt).toBe("2026-12-12T08:00:00.000Z");
    expect(completed.id).toBe(CHECK_ID);
    expect(completed.titleId).toBe(TITLE_ID);
    expect(completed.requestedByOrganisationId).toBe(EXPORTER_ORG);
    expect(CompletedCheck.safeParse(completed).success).toBe(true);
    expect(await store.get(CHECK_ID)).toEqual(completed);
  });

  it("stores the canonical text itself, and it verifies under the checker's public key", async () => {
    const { store, deps } = setup();
    await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const stored = await store.get(CHECK_ID);
    if (stored?.status !== "completed") throw new Error("not completed");

    expect(typeof stored.reportCanonical).toBe("string");
    expect(canonicalJson(JSON.parse(stored.reportCanonical))).toBe(stored.reportCanonical);
    const verdict = verifyCheckReport(
      { canonical: stored.reportCanonical, reportHash: stored.reportHash, signature: stored.signature },
      TEST_KEY.publicKeyHex,
    );
    expect(verdict.ok).toBe(true);
    const report = CheckReport.parse(JSON.parse(stored.reportCanonical));
    expect(report.titleId).toBe(TITLE_ID);
    expect(report.createdAt).toBe(stored.completedAt);
    expect(report.outcome).toBe(stored.outcome);
    expect(report.model).toBe(stored.model);
    expect(report.rulesetVersion).toBe(stored.rulesetVersion);
  });

  it("tells the exporter, and only the exporter, with check.completed", async () => {
    const { store, deps } = setup();
    await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    expect(store.events()).toEqual([
      {
        audienceOrgId: EXPORTER_ORG,
        type: "check.completed",
        titleId: TITLE_ID,
        subjectId: CHECK_ID,
        data: { checkId: CHECK_ID, titleId: TITLE_ID, outcome: "pass" },
      },
    ]);
  });

  it("the event carries no text from the documents", async () => {
    const { store, deps } = setup(pending({ extraction: overAmount() }));
    await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const text = JSON.stringify(store.events());
    expect(store.events()[0]?.data).toEqual({ checkId: CHECK_ID, titleId: TITLE_ID, outcome: "fail" });
    for (const quoted of ["Demo", "USD", "51,500", "CS-DOL"]) expect(text).not.toContain(quoted);
  });

  it("also takes a check the extraction left as needs_review", async () => {
    const { deps } = setup(
      pending({ status: "needs_review", extraction: refused(consistent(), "packing_list") }),
    );
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    expect(completed.status).toBe("completed");
    expect(completed.outcome).toBe("needs_review");
  });
});

describe("a signed report is immutable", () => {
  it("running the step again returns the stored report: not signed again, no second event, no clock read", async () => {
    const { store, deps, clockReads } = setup();
    const first = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    expect(clockReads()).toBe(1);

    const later: CompleteCheckDeps = {
      ...deps,
      now: () => {
        throw new Error("the clock must not be read for a completed check");
      },
    };
    const second = await completeCheck(later, { checkId: CHECK_ID, title: { ...TITLE, vessel: "Changed" } });
    expect(second).toEqual(first);
    expect(store.events()).toHaveLength(1);
  });

  it("the store refuses a second report for the same check", async () => {
    const { store, deps } = setup();
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const event = store.events()[0] as CheckCompletedEvent;
    await expect(store.complete({ ...completed, outcome: "fail" }, event)).rejects.toBeInstanceOf(
      CheckAlreadyCompleted,
    );
    expect(await store.get(CHECK_ID)).toEqual(completed);
    expect(store.events()).toHaveLength(1);
  });

  it("when another run completes the check first, its report is returned and nothing is written", async () => {
    const { store, deps } = setup();
    const winner = await completeCheck(
      { ...deps, now: () => new Date("2026-12-12T07:59:59.000Z") },
      { checkId: CHECK_ID, title: TITLE },
    );
    // This run read the check while it was still `extracted`.
    let reads = 0;
    const racing: CheckStore = {
      get: (id) => {
        reads += 1;
        return reads === 1 ? Promise.resolve(pending()) : store.get(id);
      },
      complete: (check, event) => store.complete(check, event),
    };
    const result = await completeCheck({ ...deps, store: racing }, { checkId: CHECK_ID, title: TITLE });
    expect(result).toEqual(winner);
    expect(result.completedAt).toBe("2026-12-12T07:59:59.000Z");
    expect(store.events()).toHaveLength(1);
  });

  it("what the store returns is a copy: changing it does not change the stored check", async () => {
    const { store, deps } = setup();
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const copy = await store.get(CHECK_ID);
    if (copy?.status !== "completed") throw new Error("not completed");
    copy.reportCanonical = "{}";
    copy.outcome = "fail";
    completed.signature = "00".repeat(64);
    const again = await store.get(CHECK_ID);
    expect(again?.status === "completed" && again.outcome).toBe("pass");
    expect(again?.status === "completed" && again.reportCanonical).not.toBe("{}");
    expect(again?.status === "completed" && again.signature).not.toBe("00".repeat(64));
  });

  it("a re-run is a new check with its own report; the first stays as it was", async () => {
    const store = new InMemoryCheckStore();
    store.put(pending({ extraction: overAmount() }));
    const key = TEST_KEY;
    const first = await completeCheck(
      { store, key, sanctions: SANCTIONS, now: () => NOW },
      { checkId: CHECK_ID, title: TITLE },
    );
    expect(first.outcome).toBe("fail");
    expect(JSON.parse(first.reportCanonical)).toMatchObject({
      rules: expect.arrayContaining([
        { id: "R02", result: "fail", detail: "Invoice USD 51,500.00 exceeds the LC amount USD 48,500.00" },
      ]) as unknown,
    });

    // The exporter uploads the corrected invoice and starts a new check.
    store.put(pending({ id: SECOND_CHECK_ID, createdAt: "2026-12-12T08:04:30.000Z" }));
    const second = await completeCheck(
      { store, key, sanctions: SANCTIONS, now: () => new Date("2026-12-12T08:05:00.000Z") },
      { checkId: SECOND_CHECK_ID, title: TITLE },
    );
    expect(second.outcome).toBe("pass");
    expect(second.reportHash).not.toBe(first.reportHash);
    expect(await store.get(CHECK_ID)).toEqual(first);
    expect(store.events().map((event) => [event.subjectId, event.data.outcome])).toEqual([
      [CHECK_ID, "fail"],
      [SECOND_CHECK_ID, "pass"],
    ]);
  });
});

describe("a check that cannot be completed", () => {
  it("is not found", async () => {
    const { deps } = setup();
    await expect(completeCheck(deps, { checkId: SECOND_CHECK_ID, title: TITLE })).rejects.toBeInstanceOf(
      CheckNotFound,
    );
  });

  it.each(["queued", "extracting", "failed"] as const)(
    "is %s: there is nothing to decide on",
    async (status) => {
      const { store, deps, clockReads } = setup(
        pending({ status, extraction: status === "failed" ? consistent() : null }),
      );
      await expect(completeCheck(deps, { checkId: CHECK_ID, title: TITLE })).rejects.toBeInstanceOf(
        CheckNotReady,
      );
      expect(store.events()).toEqual([]);
      expect((await store.get(CHECK_ID))?.status).toBe(status);
      expect(clockReads()).toBe(0);
    },
  );

  it("says extracted but has no extraction", async () => {
    const { deps } = setup(pending({ extraction: null }));
    await expect(completeCheck(deps, { checkId: CHECK_ID, title: TITLE })).rejects.toBeInstanceOf(
      CheckNotReady,
    );
  });

  it("has title data that is not valid: nothing is stored and no event is sent", async () => {
    const { store, deps } = setup();
    await expect(
      completeCheck(deps, { checkId: CHECK_ID, title: { ...TITLE, docCommitment: "not hex" } }),
    ).rejects.toThrow();
    expect((await store.get(CHECK_ID))?.status).toBe("extracted");
    expect(store.events()).toEqual([]);
  });

  it("fails to store: the error is passed on and no event is left behind", async () => {
    const { store, deps } = setup();
    const failing: CheckStore = {
      get: (id) => store.get(id),
      complete: () => Promise.reject(new Error("database is down")),
    };
    await expect(
      completeCheck({ ...deps, store: failing }, { checkId: CHECK_ID, title: TITLE }),
    ).rejects.toThrow("database is down");
    expect(store.events()).toEqual([]);
    expect((await store.get(CHECK_ID))?.status).toBe("extracted");
  });
});

describe("the in-memory store", () => {
  it("refuses to complete a check it does not hold", async () => {
    const { store, deps } = setup();
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const other = new InMemoryCheckStore();
    const event = store.events()[0] as CheckCompletedEvent;
    await expect(other.complete(completed, event)).rejects.toBeInstanceOf(CheckNotFound);
    expect(other.events()).toEqual([]);
  });

  it("refuses a record that is not a completed check, and writes neither the record nor the event", async () => {
    const { store, deps } = setup();
    const completed = await completeCheck(deps, { checkId: CHECK_ID, title: TITLE });
    const other = new InMemoryCheckStore();
    other.put(pending());
    const event = store.events()[0] as CheckCompletedEvent;
    const broken = { ...completed, signature: "not a signature" };
    await expect(other.complete(broken, event)).rejects.toThrow("not a completed check");
    expect((await other.get(CHECK_ID))?.status).toBe("extracted");
    expect(other.events()).toEqual([]);
  });

  it("refuses two checks with one ID, and a pending check that is not valid", () => {
    const store = new InMemoryCheckStore();
    store.put(pending());
    expect(() => store.put(pending())).toThrow("already exists");
    expect(() => store.put(pending({ id: "not-a-uuid" }))).toThrow();
    const extraction = withField(consistent(), "invoice", "seller", g("X"));
    expect(() => store.put(pending({ id: SECOND_CHECK_ID, extraction }))).not.toThrow();
  });

  it("returns undefined for an unknown check", async () => {
    expect(await new InMemoryCheckStore().get(CHECK_ID)).toBeUndefined();
  });
});
