/*
 * The bank console's own calls against this node (#39, #36, #46).
 *
 * The console was built against a stand-in and this API from the issue's text; this test is
 * what shows that the two agree. It imports the console's client code, which has no React in
 * it (apps/bank-console/src/api/contract/), and calls the very functions the screens call. Each
 * one builds the request as the browser would and parses the answer with the console's own
 * schema, so a path, a body or an answer the two disagree on fails here. `fetch` is this node in
 * memory, behind a small browser that keeps cookies as a browser does.
 *
 * At the end every call of CONSOLE_CALLS must have been made, and every request must have met a
 * route of this node with the access the console expects.
 *
 * Everything outside the node is a fake (console-world.ts); only the databases are real.
 * TEST VALUES ONLY: every key, secret, password and reference here is a fixed pattern written
 * in a test file. The companies and amounts are made up.
 */
import { normaliseBlNumber } from "@clearshade/shared";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

import {
  acknowledgeAlert,
  ApiError,
  approveListing,
  approveRequest,
  cancelListing,
  checkShipment,
  confirmPayment,
  CONSOLE_CALLS,
  declineRequest,
  enforceLoan,
  explainError,
  fetchAlerts,
  fetchClaims,
  fetchConfig,
  fetchDueDiligence,
  fetchInbox,
  fetchListings,
  fetchLoan,
  fetchModeASales,
  fetchPortfolio,
  fetchSaga,
  fetchSession,
  releaseClaim,
  renewClaim,
  REQUEST_STATUSES,
  routeOf,
  setCsrfToken,
  signIn,
  signOut,
  signRelease,
  type Session,
} from "../../bank-console/src/api/contract/index.js";
import { browser, type Browser } from "../../bank-console/test/browser-fetch.js";
import type { Peer } from "../src/console/context.js";
import { tick } from "../src/console/flow.js";
import type { Fetch } from "../src/platform/client.js";
import { runReconciliation } from "../src/reconcile/job.js";
import { SIGN_IN_LIMITS } from "../src/routes/auth.js";
import {
  APPROVAL,
  APPROVER,
  consoleWorld,
  lastBuilt,
  LOAN_SYSTEM_KEY,
  OFFICER,
  PASSWORD,
  type ConsoleWorld,
} from "./console-world.js";
import { describeWithDatabase, useTestDatabase } from "./database.js";
import { TEST_MNEMONIC_KEY_HASH } from "./helpers.js";
import { slotAt, TITLE_ID } from "./pledge-fixture.js";
import { BL_NUMBER, CARRIER_CODE, TITLE_DATUM, titleOnChain } from "./saga-world.js";

// The whole story of a loan runs through two nodes on two databases: several seconds on a
// laptop, and the CI runner is 6 to 20 times slower.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const DAY_MS = 86_400_000;
/** TEST VALUE: the importer's key hash. */
const BUYER = "b0".repeat(28);
/** TEST VALUE: the secret Bank A and Bank C share for their nodes' messages, 32 bytes of 0x5c. */
const PEER_SECRET = Uint8Array.from(Buffer.alloc(32, 0x5c));
const BANK_C: Peer = {
  id: "bank-c",
  name: "Importer's Bank (Rotterdam)",
  keyHash: TEST_MNEMONIC_KEY_HASH,
  url: "http://bank-c.test",
  secret: PEER_SECRET,
};
const BANK_A: Peer = {
  id: "bank-a",
  name: "Lender (Colombo)",
  url: "http://bank-a.test",
  secret: PEER_SECRET,
};

/** A second financing request, for the decline. TEST VALUE. */
const SECOND_REQUEST = "6f1d2c3b-4a59-4e78-8b9a-0c1d2e3f4a5b";
/** An ID that is well formed and names nothing. */
const NOBODY = "3f0a9d52-7c1e-4b8a-9d2f-6e5c4b3a2f10";

/** A new key for each officer action, as the console makes one (`crypto.randomUUID()`). */
const key = () => crypto.randomUUID();

/** The ApiError a call fails with; fails the test if the call goes through. */
async function refusal(call: Promise<unknown>): Promise<ApiError> {
  try {
    await call;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected the node to refuse, and it answered");
}

describeWithDatabase("the bank console's calls against the real node", () => {
  const lenderDatabase = useTestDatabase("contract_lender");
  const importerDatabase = useTestDatabase("contract_importer");
  /** Bank A, the lender, and Bank C, the importer's bank: two nodes, one story. */
  let a: ConsoleWorld;
  let c: ConsoleWorld;
  /** One browser per node: its cookies are that host's alone. */
  let tabA: Browser;
  let tabC: Browser;

  beforeAll(async () => {
    const deliver: Fetch = async (url, init) => {
      const response = await c.node.app.inject({
        method: "POST",
        url: new URL(url).pathname,
        headers: init.headers as Record<string, string>,
        payload: typeof init.body === "string" ? init.body : "",
      });
      return new Response(response.statusCode === 204 ? null : response.body, {
        status: response.statusCode,
      });
    };
    a = await consoleWorld(lenderDatabase().db, { peers: [BANK_C], peerFetch: deliver });
    c = await consoleWorld(importerDatabase().db, { bank: "bank-c", shared: a, peers: [BANK_A] });
    tabA = browser((request) => a.node.app.inject(request), "http://bank-a.localhost:4101");
    tabC = browser((request) => c.node.app.inject(request), "http://bank-c.localhost:4103");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setCsrfToken(undefined);
  });
  afterAll(async () => {
    await a.close();
    await c.close();
  });

  /** Brings a tab to the front: the console's `fetch` is that tab's from here on. */
  const use = (tab: Browser) => vi.stubGlobal("fetch", tab.fetch);
  /**
   * Signs an officer in on a tab, as the sign-in page does. The CSRF token the console keeps is
   * the one of this session from here on.
   */
  const signInAs = async (tab: Browser, officer: { email: string }): Promise<Session> => {
    use(tab);
    return signIn({ email: officer.email, password: PASSWORD });
  };
  /** Lands the transaction the platform built last, and lets both nodes see it. */
  const landed = async () => {
    a.confirm(lastBuilt(a));
    await tick(a.console);
    await tick(c.console);
  };

  it("runs a loan from the inbox to its end through the console's own calls", async () => {
    /* ------------------------------ before anyone signs in ------------------------------ */
    use(tabA);
    const config = await fetchConfig();
    expect(config).toMatchObject({ bankId: "bank-a", roles: ["lender"] });
    // Nobody is signed in: the console reads that as an answer, not a failure.
    expect(await fetchSession()).toBeNull();
    // Every other call says 401, which the console turns into "sign in again".
    const signedOut = await refusal(fetchPortfolio());
    expect(signedOut.status).toBe(401);
    expect(explainError(signedOut).message).toBe("Your session has ended. Sign in again to continue.");
    expect((await refusal(approveRequest(NOBODY, APPROVAL, key()))).status).toBe(401);

    // A wrong password is a 401 the sign-in page shows as its own message; nothing is set.
    const wrong = await refusal(signIn({ email: OFFICER.email, password: "not-the-test-password" }));
    expect(wrong.status).toBe(401);
    expect(tabA.cookies.size).toBe(0);

    /* ------------------------------------ the officer ------------------------------------ */
    const officer = await signInAs(tabA, OFFICER);
    expect(officer.officer).toMatchObject({ email: OFFICER.email, name: OFFICER.name, role: "officer" });
    expect(await fetchSession()).toEqual(officer);

    // A financing request arrives through the platform's feed, and then a second one.
    a.financingRequest();
    await a.runner.pollIntake();
    await a.runner.runDue();
    const first = (await fetchInbox("all")).items;
    expect(first).toHaveLength(1);
    a.financingRequest({ id: SECOND_REQUEST, eventId: "evt-second" });
    await a.runner.pollIntake();
    await a.runner.runDue();

    const inbox = await fetchInbox("all");
    expect(inbox.feedReachable).toBe(true);
    expect(inbox.items).toHaveLength(2);
    // Each filter the inbox page offers is one the node takes.
    for (const status of REQUEST_STATUSES) {
      const filtered = await fetchInbox(status);
      expect(
        filtered.items.every((item) => item.status === status),
        status,
      ).toBe(true);
    }
    expect((await fetchInbox("awaiting_decision")).items).toHaveLength(2);
    const request = inbox.items.find((item) => item.id === first[0]?.id);
    const second = inbox.items.find((item) => item.id !== first[0]?.id);
    if (request === undefined || second === undefined)
      throw new Error("the inbox does not hold the requests");
    expect(request).toMatchObject({ status: "awaiting_decision", kind: "pledge", sagaId: null });

    const report = await fetchDueDiligence(request.id);
    expect(report.request.id).toBe(request.id);
    expect(report.registry.result).toBe("free");
    // The checks of a request that names its title: the lookup by bill number is not among them.
    expect(report.checks.map((check) => check.id).sort()).toEqual(
      [
        "bill_number_matches",
        "carrier_registered",
        "holder_matches",
        "report_signature",
        "title_active",
      ].sort(),
    );
    expect(report.checks.every((check) => check.result === "pass")).toBe(true);
    const missing = await refusal(fetchDueDiligence(NOBODY));
    expect(missing.status).toBe(404);
    // An address typed by hand, with an ID that cannot be one: the same "not found", not "not valid".
    expect((await refusal(fetchDueDiligence("no-such-request"))).status).toBe(404);
    expect((await refusal(fetchLoan("42"))).status).toBe(404);
    expect((await refusal(fetchSaga("no_such_saga"))).status).toBe(404);

    // An officer who is not an approver decides nothing: 403, and the console says so.
    const notAllowed = await refusal(approveRequest(request.id, APPROVAL, key()));
    expect(notAllowed.status).toBe(403);
    // The node says why, and that sentence is what the officer reads; the ID of the request with it.
    expect(explainError(notAllowed)).toMatchObject({
      message: "This action needs an approver.",
      retry: "never",
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
    });
    expect((await refusal(declineRequest(second.id, "Outside the bank's limits", key()))).status).toBe(403);

    /* ------------------------------------ the approver ------------------------------------ */
    const approver = await signInAs(tabA, APPROVER);
    expect(approver.officer.role).toBe("approver");

    // Declined, with a reason: the node answers 204 and the console reads nothing.
    expect(await declineRequest(second.id, "Outside the bank's limits", key())).toBeUndefined();
    expect((await fetchInbox("declined")).items.map((item) => item.id)).toEqual([second.id]);

    // Approved. The same key sent again gets the same answer and does nothing twice.
    const approvalKey = key();
    const approved = await approveRequest(request.id, APPROVAL, approvalKey);
    expect(approved.enforceableAfter).not.toBeNull();
    expect(await approveRequest(request.id, APPROVAL, approvalKey)).toEqual(approved);
    // Another key for the same request: it is decided already.
    const decided = await refusal(approveRequest(request.id, APPROVAL, key()));
    expect(decided.status).toBe(409);
    expect(explainError(decided).message).toBe("This request has already been decided.");

    // The saga, as the progress panel reads it every two seconds.
    await a.runner.runDue();
    const running = await fetchSaga(approved.sagaId);
    expect(running).toMatchObject({
      requestId: request.id,
      collateral: "claim_and_pledge",
      state: "running",
    });
    expect(running.pledge?.status).toMatch(/^(signed|submitted)$/);
    expect((await fetchInbox("in_progress")).items.map((item) => item.id)).toEqual([request.id]);
    expect((await refusal(fetchSaga(NOBODY))).status).toBe(404);

    // The Pledge lands with three blocks on top.
    const pledgeRequest = a.platform.pledgeRequests.at(-1)?.request as
      { lender: string; claimCommitment: string; reportHash: string; enforceableAfter: number } | undefined;
    const built = a.platform.built.get(lastBuilt(a));
    if (pledgeRequest === undefined || built === undefined) throw new Error("no Pledge was built");
    a.chain.land(built.txHash, 3);
    a.chain.setTitle(
      TITLE_ID,
      titleOnChain(
        {
          ...TITLE_DATUM,
          status: {
            kind: "Pledged",
            pledge: {
              lender: pledgeRequest.lender,
              claimCommitment: pledgeRequest.claimCommitment,
              reportHash: pledgeRequest.reportHash,
              enforceableAfter: BigInt(pledgeRequest.enforceableAfter),
            },
          },
        },
        { txHash: built.txHash, outputIndex: 0 },
      ),
    );
    a.clock.advance(31_000);
    await a.runner.runDue();
    const done = await fetchSaga(approved.sagaId);
    expect(done).toMatchObject({ state: "completed", pledge: { status: "confirmed" } });
    if (done.loanId === null) throw new Error("the saga made no loan");
    const loanId = done.loanId;
    expect((await fetchInbox("financed")).items.map((item) => item.id)).toEqual([request.id]);

    /* ------------------------------- loans, claims, the check ------------------------------- */
    const portfolio = await fetchPortfolio();
    expect(portfolio.items).toHaveLength(1);
    expect(portfolio.items[0]).toMatchObject({
      id: loanId,
      amount: APPROVAL.amount,
      currency: APPROVAL.currency,
      tenorDays: APPROVAL.tenorDays,
      clientRef: APPROVAL.clientRef,
      state: "active",
      titleState: "pledged",
      claimState: "live",
    });
    const loan = await fetchLoan(loanId);
    expect(loan.loan.id).toBe(loanId);
    expect(loan.sagaId).toBe(approved.sagaId);
    expect(loan.timeline.map((event) => event.kind)).toEqual(
      expect.arrayContaining(["approved", "claim_registered", "pledged"]),
    );
    expect((await refusal(fetchLoan(NOBODY))).status).toBe(404);

    const claims = await fetchClaims();
    expect(claims.items).toHaveLength(1);
    const claim = claims.items[0];
    if (claim === undefined) throw new Error("there is no claim");
    expect(claim).toMatchObject({ loanId, state: "live", pledgeHeld: true, lastRenewedAt: null });

    // "Is this shipment financed?": one word, and the title. The bill number is in the body.
    // (The platform's lookup by bill number is a fake here; it knows this one bill.)
    a.platform.titlesByBill.set(normaliseBlNumber(BL_NUMBER), TITLE_ID);
    const check = await checkShipment({ carrierCode: CARRIER_CODE, blNumber: BL_NUMBER });
    expect(check).toMatchObject({ carrierRegistered: true, registry: { result: "already_financed" } });
    expect(check.title).toMatchObject({ titleId: TITLE_ID, state: "pledged" });
    expect(tabA.requests.at(-1)?.path).toBe("/api/shipments/check");
    const free = await checkShipment({ carrierCode: CARRIER_CODE, blNumber: "DEMO-2026-999999" });
    expect(free.registry.result).toBe("free");

    // Renewing the claim, as the claims page sends it: midnight UTC of a chosen day.
    const day = new Date(Date.parse(claim.expiresAt) + 9 * DAY_MS).toISOString().slice(0, 10);
    const renewed = await renewClaim(claim.id, `${day}T00:00:00.000Z`, key());
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThanOrEqual(Date.parse(`${day}T00:00:00.000Z`));
    expect((await fetchClaims()).items[0]).toMatchObject({ expiresAt: renewed.expiresAt });
    expect((await fetchClaims()).items[0]?.lastRenewedAt).not.toBeNull();
    // The claim cannot be given up while the title is pledged to the bank.
    const held = await refusal(releaseClaim(claim.id, key()));
    expect(held.status).toBe(409);
    expect(explainError(held).message).toBe(
      "The title is still pledged to this loan. Release or enforce the pledge first.",
    );

    /* --------------------------- a listing: approved, then cancelled --------------------------- */
    a.platform.listings.push({
      id: "lst-1",
      titleId: TITLE_ID,
      mode: "atomic_swap",
      buyer: BUYER,
      expiresAt: a.clock.now() + DAY_MS,
      price: 30_000_000,
    });
    const proposed = (await fetchListings()).items;
    expect(proposed).toHaveLength(1);
    const swap = proposed[0];
    if (swap === undefined) throw new Error("the listing is not pending");
    expect(swap).toMatchObject({
      loanId,
      mode: "atomic_swap",
      state: "awaiting_approval",
      price: "300000.00",
      outstanding: "250000.00",
      loanCurrency: "USD",
      buyerBank: null,
    });
    const listing = await approveListing(swap.id, { mode: "atomic_swap", lenderAmount: "250000.00" }, key());
    expect(listing).toMatchObject({ id: swap.id, state: "listing", lenderAmount: "250000.00" });
    await landed();
    expect((await fetchListings()).items[0]).toMatchObject({
      state: "listed",
      listTx: { status: "confirmed" },
    });
    expect((await fetchPortfolio()).items[0]).toMatchObject({ state: "listed", titleState: "listed" });
    const cancelling = await cancelListing(swap.id, key());
    expect(cancelling.state).toBe("cancelling");
    await landed();

    /* ------------------- a bank-confirmed sale, on two banks' screens ------------------- */
    a.platform.listings.push({
      id: "lst-2",
      titleId: TITLE_ID,
      mode: "bank_confirmed",
      buyer: BUYER,
      expiresAt: a.clock.now() + DAY_MS,
      buyerBank: TEST_MNEMONIC_KEY_HASH,
    });
    const modeA = (await fetchListings()).items.find((item) => item.mode === "bank_confirmed");
    if (modeA === undefined) throw new Error("the bank-confirmed listing is not pending");
    expect(modeA).toMatchObject({ state: "awaiting_approval", price: null, buyerBank: BANK_C.name });
    const terms = {
      mode: "bank_confirmed",
      price: "310000.00",
      lenderAmount: "255000.00",
      currency: "EUR",
      remittanceAccount: "LK-REMIT-0042",
    } as const;
    const agreed = await approveListing(modeA.id, terms, key());
    expect(agreed.termsHash).toMatch(/^[0-9a-f]{64}$/);
    await landed();

    const lent = (await fetchModeASales()).items[0];
    if (lent === undefined) throw new Error("the lender does not see the sale");
    expect(lent).toMatchObject({ role: "lender", state: "awaiting_payment", loanId, termsVerified: true });

    // Bank C's console: its own host, its own cookie, its own officer.
    use(tabC);
    expect((await fetchConfig()).bankId).toBe("bank-c");
    expect(await fetchSession()).toBeNull();
    await signInAs(tabC, APPROVER);
    const incoming = (await fetchModeASales()).items[0];
    if (incoming === undefined) throw new Error("the importer's bank does not see the sale");
    expect(incoming).toMatchObject({
      role: "importer_bank",
      state: "awaiting_payment",
      termsHash: agreed.termsHash,
      terms: {
        price: "310000.00",
        lenderAmount: "255000.00",
        currency: "EUR",
        remittanceAccount: "LK-REMIT-0042",
      },
      termsVerified: true,
      // The importer's bank never learns the loan or the client behind the sale.
      loanId: null,
      exporter: null,
    });
    // Its other screens are empty: no loan, no listing to approve, no claim.
    expect((await fetchPortfolio()).items).toEqual([]);
    expect((await fetchListings()).items).toEqual([]);
    expect((await fetchClaims()).items).toEqual([]);
    const paid = await confirmPayment(incoming.id, "SWIFT-REF-2027-0099", key());
    expect(paid).toMatchObject({ state: "awaiting_signatures", signatures: { importerBank: true } });

    // Back on Bank A's console: the session there is still its own.
    use(tabA);
    expect((await fetchSession())?.officer.email).toBe(APPROVER.email);
    const signed = await signRelease(lent.id, key());
    expect(signed.signatures.lender).toBe(true);
    await landed();
    expect((await fetchModeASales()).items[0]?.state).toBe("released");
    expect((await fetchLoan(loanId)).loan).toMatchObject({ state: "repaid", claimState: "released" });
    expect((await fetchClaims()).items[0]?.state).toBe("released");
    use(tabC);
    await fetchSession();
    expect((await fetchModeASales()).items[0]?.state).toBe("released");

    /* --------------------------------------- sign-out --------------------------------------- */
    expect(await signOut()).toBeUndefined();
    expect(tabC.cookies.size).toBe(0);
    expect(await fetchSession()).toBeNull();
    expect((await refusal(fetchModeASales())).status).toBe(401);
  });

  it("takes the title on default, releases the claim, and shows the alerts", async () => {
    // Another loan on Bank A, from an empty book, made through the same calls.
    await lenderDatabase().pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    a.chain.setTitle(TITLE_ID, titleOnChain());
    a.platform.listings.length = 0;
    a.platform.feed.length = 0;
    await signInAs(tabA, APPROVER);

    a.financingRequest({ id: "7a2e3d4c-5b6a-4f89-9c0b-1d2e3f4a5b6c", eventId: "evt-third" });
    await a.runner.pollIntake();
    await a.runner.runDue();
    const request = (await fetchInbox("awaiting_decision")).items[0];
    if (request === undefined) throw new Error("the inbox is empty");
    const approved = await approveRequest(request.id, APPROVAL, key());
    await a.runner.runDue();
    const pledgeRequest = a.platform.pledgeRequests.at(-1)?.request as
      { lender: string; claimCommitment: string; reportHash: string; enforceableAfter: number } | undefined;
    const built = a.platform.built.get(lastBuilt(a));
    if (pledgeRequest === undefined || built === undefined) throw new Error("no Pledge was built");
    const pledged = titleOnChain(
      {
        ...TITLE_DATUM,
        status: {
          kind: "Pledged",
          pledge: {
            lender: pledgeRequest.lender,
            claimCommitment: pledgeRequest.claimCommitment,
            reportHash: pledgeRequest.reportHash,
            enforceableAfter: BigInt(pledgeRequest.enforceableAfter),
          },
        },
      },
      { txHash: built.txHash, outputIndex: 0 },
    );
    a.chain.land(built.txHash, 3);
    a.chain.setTitle(TITLE_ID, pledged);
    a.clock.advance(31_000);
    await a.runner.runDue();
    const saga = await fetchSaga(approved.sagaId);
    if (saga.loanId === null) throw new Error("the saga made no loan");
    const loanId = saga.loanId;

    /* --------------------------------------- alerts --------------------------------------- */
    expect(await fetchAlerts()).toEqual({ items: [], lastRunAt: null });
    // The pledge is gone from the chain while the loan is active: reconciliation says so.
    a.chain.setTitle(TITLE_ID, titleOnChain(TITLE_DATUM, { txHash: "c4".repeat(32), outputIndex: 0 }));
    await runReconciliation({ console: a.console, ...a.console.reconcile }, "timer");
    const alerts = await fetchAlerts();
    expect(alerts.lastRunAt).not.toBeNull();
    expect(alerts.items).toEqual([
      expect.objectContaining({ kind: "pledge_missing", loanId, acknowledgedAt: null }),
    ]);
    const alert = alerts.items[0];
    if (alert === undefined) throw new Error("there is no alert");
    expect(await acknowledgeAlert(alert.id)).toBeUndefined();
    expect((await fetchAlerts()).items[0]?.acknowledgedAt).not.toBeNull();
    expect((await refusal(acknowledgeAlert(NOBODY))).status).toBe(404);
    a.chain.setTitle(TITLE_ID, pledged);

    /* ----------------------------- enforcement, on the agreed date ----------------------------- */
    // Before the date: refused by the node, whatever the screen shows. No demo setting changes it.
    const early = await refusal(enforceLoan(loanId, key()));
    expect(early.status).toBe(409);
    expect(explainError(early).message).toBe(
      "The pledge cannot be enforced yet: the chain has not reached the date it was agreed for.",
    );
    expect((await fetchLoan(loanId)).enforcement ?? null).toBeNull();

    a.clock.ms = pledgeRequest.enforceableAfter + 60_000;
    a.chain.tip = slotAt(a.clock.ms);
    const chainTime = (await fetchLoan(loanId)).chainTime;
    expect(Date.parse(chainTime ?? "")).toBeGreaterThanOrEqual(pledgeRequest.enforceableAfter);
    // Reconciliation tells the officer that the pledge can now be enforced, as an alert of its own kind.
    await runReconciliation({ console: a.console, ...a.console.reconcile }, "timer");
    expect((await fetchAlerts()).items.map((item) => item.kind)).toContain("enforce_available");
    const enforcement = await enforceLoan(loanId, key());
    expect(enforcement.cancelTx).toBeNull();
    expect(enforcement.enforceTx?.status).toMatch(/^(signed|submitted)$/);
    expect((await fetchLoan(loanId)).enforcement?.enforceTx).not.toBeNull();
    await landed();
    const taken = await fetchLoan(loanId);
    expect(taken.loan).toMatchObject({ state: "enforced", claimState: "live" });
    expect(taken.enforcement?.enforceTx).toMatchObject({ status: "confirmed" });
    expect(taken.timeline.map((event) => event.kind)).toContain("enforced");

    // The pledge is over: the claim can be given up now.
    const claim = (await fetchClaims()).items[0];
    if (claim === undefined) throw new Error("there is no claim");
    const released = await releaseClaim(claim.id, key());
    expect(released.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect((await fetchClaims()).items[0]?.state).toBe("released");
  });

  it("answers the console's state changes only with the CSRF token of the session", async () => {
    const session = await signInAs(tabA, APPROVER);
    // The token the console holds is the one `GET /api/me` gives, and it is not the cookie.
    const cookie = [...tabA.cookies.values()][0];
    expect(cookie?.value).not.toBe(session.csrfToken);

    // Without the token (a page that lost it), a state change is refused and nothing happens.
    setCsrfToken(undefined);
    const refused = await refusal(acknowledgeAlert(NOBODY));
    expect(refused.status).toBe(403);
    expect(explainError(refused).detail).toBe("This page is out of date. Reload it and try again.");
    expect(tabA.requests.at(-1)?.headers["x-csrf-token"]).toBeUndefined();
    // Reading still works, and reading `GET /api/me` again gives the token back.
    expect((await fetchPortfolio()).items).toBeDefined();
    await fetchSession();
    expect((await refusal(acknowledgeAlert(NOBODY))).status).toBe(404);
    expect(tabA.requests.at(-1)?.headers["x-csrf-token"]).toBe(session.csrfToken);

    // A token of another session is no better than none.
    setCsrfToken("A".repeat(43));
    expect((await refusal(acknowledgeAlert(NOBODY))).status).toBe(403);
    // Signing out with a session needs the token too: another site cannot sign an officer out.
    expect((await refusal(signOut())).status).toBe(403);
    await fetchSession();
    await signOut();
    expect(tabA.cookies.size).toBe(0);
  });

  it("shows a loan the bank's own loan system booked in a currency the approval form does not offer", async () => {
    await lenderDatabase().pool.query(
      "truncate alerts, reconciliation_runs, chain_txs, listings, idempotency_keys, saga_events, sagas, claims, one_time_keys, loans, inbox, event_cursor",
    );
    // The loan-booking API (#65) is the loan system's, with its own key; the console never calls it.
    const booked = await a.node.app.inject({
      method: "POST",
      url: "/api/booking/loans",
      headers: { authorization: `Bearer ${LOAN_SYSTEM_KEY}` },
      payload: {
        reference: "LN-2027-0101",
        carrierCode: CARRIER_CODE,
        blNumber: "DEMO-2026-000555",
        client: "Galle Spice Traders",
        amount: "80000.00",
        currency: "GBP",
        tenorDays: 45,
      },
    });
    expect(booked.statusCode).toBe(201);
    await a.runner.runDue();

    await signInAs(tabA, OFFICER);
    const portfolio = await fetchPortfolio();
    expect(portfolio.items).toEqual([
      expect.objectContaining({
        collateral: "claim_only",
        amount: "80000.00",
        currency: "GBP",
        titleId: null,
        titleState: null,
        enforceableAfter: null,
        state: "active",
        claimState: "live",
      }),
    ]);
    const loan = portfolio.items[0];
    if (loan === undefined) throw new Error("the loan is not in the portfolio");
    expect((await fetchLoan(loan.id)).sagaId).not.toBeNull();
    expect((await fetchClaims()).items).toEqual([
      expect.objectContaining({ loanId: loan.id, titleId: null, pledgeHeld: false, state: "live" }),
    ]);
    expect((await fetchInbox("financed")).items).toEqual([
      expect.objectContaining({ kind: "invoice_finance", titleId: null }),
    ]);
  });

  it("tells the sign-in page how long to wait after too many wrong passwords", async () => {
    use(tabC);
    // TEST VALUE: an email no officer has. Five attempts in fifteen minutes are answered; the sixth is not.
    const attempt = () =>
      refusal(signIn({ email: "nobody@bank.clearshade.test", password: "wrong-test-password" }));
    for (let failed = 0; failed < SIGN_IN_LIMITS.perEmail.limit; failed += 1)
      expect((await attempt()).status).toBe(401);
    const limited = await attempt();
    expect(limited.status).toBe(429);
    expect(limited.retryAfterSeconds).toBeGreaterThan(0);
    expect(explainError(limited)).toMatchObject({
      message: `Too many attempts. Try again in ${limited.retryAfterSeconds} seconds.`,
      retry: "safe",
    });
  });

  it("answers every call of the console in a way no browser or proxy may keep", () => {
    const sent = [...tabA.requests, ...tabC.requests];
    expect(sent.length).toBeGreaterThan(80);
    for (const request of sent) {
      expect(request.answered["cache-control"], `${request.method} ${request.path}`).toBe("no-store");
      // Every answer carries the ID of its request, which the console shows beside a failure.
      expect(request.answered["x-request-id"], `${request.method} ${request.path}`).toMatch(
        /^[0-9a-f-]{36}$/,
      );
      // A failure is a problem document, a success is JSON or nothing.
      const type = request.answered["content-type"] ?? "";
      if (request.status >= 400) expect(type).toContain("application/problem+json");
      else if (request.status !== 204) expect(type).toContain("application/json");
    }
  });

  it("made every call the console has, each to a route of this node with the access it expects", () => {
    const sent = new Set(
      [...tabA.requests, ...tabC.requests].map((request) => routeOf(request.method, request.path)),
    );
    const wanted = Object.values(CONSOLE_CALLS).map(({ route }) => route);
    expect([...sent].sort()).toEqual([...wanted].sort());

    // What the console may reach without a session, and what needs an approver.
    const access = new Map(
      a.node.app.apiRoutes.map((route) => [`${route.method} ${route.url}`, route.access]),
    );
    const expected: Record<string, string> = {
      "GET /api/config": "public",
      "GET /api/me": "public",
      "POST /api/auth/sign-in": "public",
      "POST /api/auth/sign-out": "public",
      "POST /api/inbox/:id/approve": "approver",
      "POST /api/inbox/:id/decline": "approver",
      "POST /api/loans/:id/enforce": "approver",
      "POST /api/claims/:id/renew": "approver",
      "POST /api/claims/:id/release": "approver",
      "POST /api/listings/:id/approve": "approver",
      "POST /api/listings/:id/cancel": "approver",
      "POST /api/mode-a/:id/confirm-payment": "approver",
      "POST /api/mode-a/:id/sign-release": "approver",
    };
    for (const route of wanted) expect(access.get(route), route).toBe(expected[route] ?? "officer");

    // The routes of this node the console never calls: none of them is the console's business.
    const unused = [...access.keys()].filter((route) => !sent.has(route)).sort();
    expect(unused).toEqual([
      "GET /api/booking/loans/:reference",
      "GET /api/docs",
      "GET /api/sagas/:id/stream",
      "POST /api/booking/loans",
      "POST /api/booking/loans/:reference/close",
      "POST /api/booking/shipments/check",
      "POST /api/loans/:id/release-pledge",
      "POST /api/peer/mode-a-terms",
      "POST /api/reconcile",
    ]);
  });
});
