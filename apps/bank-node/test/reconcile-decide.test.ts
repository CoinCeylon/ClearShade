/*
 * The decision function of reconciliation (#40), on its own: a snapshot in, actions and
 * findings out. No database, no clock, no chain.
 */
import { describe, expect, it } from "vitest";

import {
  ALERT_TYPES,
  CAP_WARNING_S,
  decide,
  RENEW_BEFORE_S,
  RENEW_EXTENSION_S,
  renewalTarget,
  roundUpToWeekSeconds,
  SAGA_WINDOW_MS,
  type Snapshot,
  type Subject,
} from "../src/reconcile/decide.js";

const DAY = 86_400n;
const WEEK = 7n * DAY;
const YEAR = 365n * DAY;
/** A block time on a week boundary, so that the expected values below are easy to read. */
const NOW = 2_900n * WEEK;
const NOW_MS = 1_797_000_000_000;
const LOAN = "11111111-1111-4111-8111-111111111111";
const CLAIM = "22222222-2222-4222-8222-222222222222";

type Over = {
  loan?: Partial<Subject["loan"]>;
  claim?: Partial<NonNullable<Subject["claim"]>> | null;
  pledgeHeld?: boolean;
  soldAndPaid?: boolean;
  burnDue?: boolean;
  saga?: Subject["saga"];
};

/** A pledged loan in good order: an active claim far from its expiry, the pledge on the chain. */
function subject(over: Over = {}): Subject {
  return {
    loan: {
      id: LOAN,
      status: "active",
      collateralMethod: "claim_and_pledge",
      enforceableAfter: BigInt(NOW_MS) + 90n * DAY * 1000n,
      ...over.loan,
    },
    claim:
      over.claim === null
        ? null
        : {
            id: CLAIM,
            status: "registered",
            onChain: { registeredAt: NOW - 10n * DAY, expiresAt: NOW + 120n * DAY },
            ...over.claim,
          },
    pledgeHeld: over.pledgeHeld ?? true,
    soldAndPaid: over.soldAndPaid ?? false,
    burnDue: over.burnDue ?? false,
    saga:
      over.saga === undefined ? { state: "completed", compensating: false, changedAtMs: NOW_MS } : over.saga,
  };
}

const snapshot = (subjects: Subject[], over: Partial<Snapshot> = {}): Snapshot => ({
  nowMn: NOW,
  nowMs: NOW_MS,
  localNowMs: NOW_MS,
  maxClaimLife: YEAR,
  subjects,
  unknownPledges: [],
  ...over,
});

const expiring = (inSeconds: bigint, registeredAgo = 10n * DAY) => ({
  onChain: { registeredAt: NOW - registeredAgo, expiresAt: NOW + inSeconds },
});
const types = (given: Snapshot) => decide(given).findings.map((finding) => finding.type);

describe("the decision of a reconciliation run", () => {
  it("does nothing for a loan in good order", () => {
    expect(decide(snapshot([subject()]))).toEqual({ actions: [], findings: [] });
    // A claim-only loan with no pledge is not an error (#65).
    const claimOnly = subject({
      loan: { collateralMethod: "claim_only", enforceableAfter: null },
      pledgeHeld: false,
    });
    expect(decide(snapshot([claimOnly]))).toEqual({ actions: [], findings: [] });
  });

  it("renews_claim_expiring_within_window", () => {
    const { actions, findings } = decide(snapshot([subject({ claim: expiring(RENEW_BEFORE_S - 1n) })]));
    expect(findings).toEqual([]);
    expect(actions).toEqual([
      {
        do: "renew",
        loanId: LOAN,
        claimId: CLAIM,
        expiresAt: NOW + RENEW_BEFORE_S - 1n,
        // 30 days on from the expiry, rounded up to a whole week.
        newExpiresAt: roundUpToWeekSeconds(NOW + RENEW_BEFORE_S - 1n + RENEW_EXTENSION_S),
      },
    ]);
    const [renewal] = actions;
    expect(renewal?.do === "renew" && renewal.newExpiresAt % WEEK).toBe(0n);
    expect(renewal?.do === "renew" && renewal.newExpiresAt - NOW).toBe(7n * WEEK);
  });

  it("renews the claim of a claim-only loan, and of an enforced one: the loan would outlast it", () => {
    for (const loan of [
      { collateralMethod: "claim_only" as const, enforceableAfter: null },
      { status: "enforced" as const },
    ]) {
      const { actions } = decide(snapshot([subject({ loan, pledgeHeld: false, claim: expiring(DAY) })]));
      expect(actions.map((action) => action.do)).toEqual(["renew"]);
    }
  });

  it("does_not_renew_far_from_expiry", () => {
    expect(decide(snapshot([subject({ claim: expiring(RENEW_BEFORE_S) })])).actions).toEqual([]);
    expect(decide(snapshot([subject({ claim: expiring(200n * DAY) })])).actions).toEqual([]);
  });

  it("does_not_renew_without_live_pledge", () => {
    // Nothing needs the claim: the loan is repaid and no title is pledged to its key.
    const { actions } = decide(
      snapshot([subject({ loan: { status: "repaid" }, pledgeHeld: false, claim: expiring(DAY) })]),
    );
    expect(actions.some((action) => action.do === "renew")).toBe(false);
    // A case that never became a loan, still inside its window.
    const pending = subject({
      loan: { status: "approved" },
      pledgeHeld: false,
      claim: expiring(DAY),
      saga: { state: "running", compensating: false, changedAtMs: NOW_MS },
    });
    expect(decide(snapshot([pending]))).toEqual({ actions: [], findings: [] });
  });

  it("renewal_capped_at_lifetime", () => {
    // Registered 50 weeks ago: the cap is 15 days away, between two week boundaries.
    const registeredAgo = YEAR - 15n * DAY;
    const claim = expiring(10n * DAY, registeredAgo);
    const cap = claim.onChain.registeredAt + YEAR;
    expect(renewalTarget(claim.onChain, NOW, YEAR)).toBe(cap);
    const { actions, findings } = decide(snapshot([subject({ claim })]));
    expect(actions).toEqual([
      { do: "renew", loanId: LOAN, claimId: CLAIM, expiresAt: NOW + 10n * DAY, newExpiresAt: cap },
    ]);
    expect(cap % WEEK).not.toBe(0n);
    // And the officer is told the cap is near.
    expect(findings.map((finding) => finding.type)).toEqual(["cap_approaching"]);
  });

  it("renews from now, not from the expiry, when the claim has already run out under a pledge", () => {
    const lapsed = { registeredAt: NOW - 100n * DAY, expiresAt: NOW - 5n * DAY };
    expect(renewalTarget(lapsed, NOW, YEAR)).toBe(roundUpToWeekSeconds(NOW + RENEW_EXTENSION_S));
  });

  it("cap_reached_raises_critical_alert", () => {
    // The claim already runs to its cap: no renewal can move it.
    const registeredAgo = YEAR - 5n * DAY;
    const { actions, findings } = decide(snapshot([subject({ claim: expiring(5n * DAY, registeredAgo) })]));
    expect(actions).toEqual([]);
    expect(findings).toEqual([
      {
        type: "cap_reached",
        severity: "critical",
        loanId: LOAN,
        claimId: CLAIM,
        subject: LOAN,
        dedupeKey: `cap_reached:${LOAN}`,
      },
    ]);
  });

  it("alerts_30_days_before_cap", () => {
    const near = subject({ claim: expiring(CAP_WARNING_S - 1n, YEAR - CAP_WARNING_S + 1n) });
    // Not inside the renewal window in this case, so the alert is the whole answer.
    const far = { ...near.claim!.onChain!, expiresAt: NOW + 20n * DAY };
    const { actions, findings } = decide(snapshot([subject({ claim: { onChain: far } })]));
    expect(actions).toEqual([]);
    expect(findings.map((finding) => [finding.type, finding.severity])).toEqual([
      ["cap_approaching", "warning"],
    ]);
    // One second earlier there is no alert.
    const before = { registeredAt: NOW - (YEAR - CAP_WARNING_S), expiresAt: NOW + 20n * DAY };
    expect(types(snapshot([subject({ claim: { onChain: before } })]))).toEqual([]);
  });

  it("alerts_pledge_without_claim", () => {
    for (const claim of [null, { onChain: null }, expiring(0n), expiring(-DAY)]) {
      const { findings } = decide(snapshot([subject({ claim })]));
      expect(findings.map((finding) => [finding.type, finding.severity])).toEqual([
        ["pledge_without_claim", "critical"],
      ]);
    }
  });

  it("does_not_reregister_expired_claim", () => {
    // An expired claim under a live pledge, or under an open loan: an alert and nothing else.
    // Another bank may have registered the shipment in the gap.
    for (const pledgeHeld of [true, false]) {
      const { actions } = decide(
        snapshot([
          subject({
            loan: pledgeHeld ? {} : { collateralMethod: "claim_only", enforceableAfter: null },
            pledgeHeld,
            claim: expiring(-1n),
          }),
        ]),
      );
      expect(actions).toEqual([]);
    }
    expect(
      types(
        snapshot([
          subject({
            loan: { collateralMethod: "claim_only", enforceableAfter: null },
            pledgeHeld: false,
            claim: expiring(-1n),
          }),
        ]),
      ),
    ).toEqual(["loan_without_claim"]);
  });

  it("alerts_unknown_pledge_on_own_key", () => {
    const titleId = "ab".repeat(32);
    const { actions, findings } = decide(
      snapshot([], { unknownPledges: [{ titleId, keyHash: "cd".repeat(28) }] }),
    );
    expect(actions).toEqual([]);
    expect(findings).toEqual([
      {
        type: "unknown_pledge",
        severity: "critical",
        loanId: null,
        claimId: null,
        subject: titleId,
        dedupeKey: `unknown_pledge:${titleId}`,
      },
    ]);
  });

  it("ignores_claim_without_pledge_during_saga", () => {
    const during = (saga: NonNullable<Subject["saga"]>) =>
      decide(snapshot([subject({ loan: { status: "approved" }, pledgeHeld: false, saga })]));
    // Inside the window.
    expect(
      during({ state: "running", compensating: false, changedAtMs: NOW_MS - SAGA_WINDOW_MS + 1 }),
    ).toEqual({ actions: [], findings: [] });
    // Giving its claim up, however long that takes: the release waits for the chain.
    expect(
      during({ state: "running", compensating: true, changedAtMs: NOW_MS - 10 * SAGA_WINDOW_MS }),
    ).toEqual({ actions: [], findings: [] });
  });

  it("alerts_claim_without_pledge_after_saga_window", () => {
    // A case stuck between its claim and its pledge.
    const stuck = subject({
      loan: { status: "approved" },
      pledgeHeld: false,
      saga: { state: "running", compensating: false, changedAtMs: NOW_MS - SAGA_WINDOW_MS },
    });
    expect(decide(snapshot([stuck]))).toEqual({
      actions: [],
      findings: [expect.objectContaining({ type: "pledge_missing", severity: "critical", loanId: LOAN })],
    });
    // A loan that was disbursed against a pledge that is not there.
    expect(types(snapshot([subject({ pledgeHeld: false })]))).toEqual(["pledge_missing"]);
  });

  it("retries_failed_compensation_release", () => {
    // The case ended without a loan, and its claim is still in the registry.
    for (const state of ["compensated", "alert", "refused"] as const) {
      const { actions, findings } = decide(
        snapshot([
          subject({
            loan: { status: "refused" },
            pledgeHeld: false,
            saga: { state, compensating: false, changedAtMs: NOW_MS },
          }),
        ]),
      );
      expect(actions).toEqual([{ do: "release", loanId: LOAN, claimId: CLAIM, reason: "compensation" }]);
      expect(findings.map((finding) => finding.type)).toEqual(["claim_without_loan"]);
    }
    // A repaid loan whose release did not go through is tried again too.
    expect(decide(snapshot([subject({ loan: { status: "repaid" }, pledgeHeld: false })])).actions).toEqual([
      { do: "release", loanId: LOAN, claimId: CLAIM, reason: "loan_closed" },
    ]);
  });

  it("never asks for a release while a title is pledged to the loan's key, or once the claim is given up", () => {
    const pledged = decide(snapshot([subject({ loan: { status: "refused" }, pledgeHeld: true })]));
    expect(pledged.actions).toEqual([]);
    const released = decide(
      snapshot([
        subject({
          loan: { status: "repaid" },
          pledgeHeld: false,
          claim: { status: "released", onChain: null },
        }),
      ]),
    );
    expect(released).toEqual({ actions: [], findings: [] });
    // While the case is still running, the saga itself gives the claim up.
    const running = decide(
      snapshot([
        subject({
          loan: { status: "refused" },
          pledgeHeld: false,
          saga: { state: "running", compensating: true, changedAtMs: NOW_MS },
        }),
      ]),
    );
    expect(running.actions).toEqual([]);
  });

  it("alerts_enforce_available", () => {
    const at = BigInt(NOW_MS);
    expect(types(snapshot([subject({ loan: { enforceableAfter: at } })]))).toEqual(["enforce_available"]);
    expect(types(snapshot([subject({ loan: { enforceableAfter: at + 1n } })]))).toEqual([]);
    // Judged by the Cardano tip, not by the node's own time.
    expect(
      types(
        snapshot([subject({ loan: { enforceableAfter: at + 1n } })], { localNowMs: NOW_MS + 86_400_000 }),
      ),
    ).toEqual([]);
    // Not for a loan that is repaid, nor without the pledge.
    expect(
      types(
        snapshot([
          subject({
            loan: { status: "repaid", enforceableAfter: at },
            claim: { status: "released", onChain: null },
            pledgeHeld: false,
          }),
        ]),
      ),
    ).toEqual([]);
  });

  it("closes a loan whose title was bought and paid for, and decides nothing else about it", () => {
    const sold = subject({ pledgeHeld: false, soldAndPaid: true, burnDue: true, claim: expiring(DAY) });
    expect(decide(snapshot([sold]))).toEqual({
      actions: [
        { do: "repay", loanId: LOAN },
        { do: "burn", loanId: LOAN },
      ],
      findings: [],
    });
    // The burn is on its way, or done: only the loan is closed.
    expect(decide(snapshot([{ ...sold, burnDue: false }])).actions).toEqual([{ do: "repay", loanId: LOAN }]);
    // A repaid loan whose burn did not go through is burnt on a later run, and its claim released.
    const later = subject({
      loan: { status: "repaid" },
      pledgeHeld: false,
      soldAndPaid: true,
      burnDue: true,
    });
    expect(decide(snapshot([later])).actions).toEqual([
      { do: "burn", loanId: LOAN },
      { do: "release", loanId: LOAN, claimId: CLAIM, reason: "loan_closed" },
    ]);
    // Still pledged: the chain does not show a sale yet.
    expect(decide(snapshot([subject({ soldAndPaid: true })])).actions).toEqual([]);
  });

  it("gives the same answer for the same snapshot, and one key per condition", () => {
    const given = snapshot(
      [
        subject({ claim: expiring(-1n) }),
        subject({ loan: { id: "33333333-3333-4333-8333-333333333333" }, claim: null }),
      ],
      { unknownPledges: [{ titleId: "ef".repeat(32), keyHash: "01".repeat(28) }] },
    );
    expect(decide(given)).toEqual(decide(given));
    const keys = decide(given).findings.map((finding) => finding.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length);
    for (const finding of decide(given).findings) expect(ALERT_TYPES).toContain(finding.type);
  });
});
