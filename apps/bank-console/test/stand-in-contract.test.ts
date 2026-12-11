// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createRegistry } from "../dev/stand-in-financing.ts";
import { STAND_IN_HOLDER_SIGNS_MS } from "../dev/stand-in-sales.ts";
import { STAND_IN_TX_MS } from "../dev/stand-in-tx.ts";
import { buildStandIn, cookieName, STAND_IN_BANKS, type StandInBankId } from "../dev/stand-in.ts";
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
} from "../src/api/contract/index.js";
import { browser, type Browser } from "./browser-fetch.js";

/*
 * The stand-in of dev/ against the console's own calls: the same functions, schemas and small
 * browser that drive the real bank node in apps/bank-node/test/console-contract.test.ts.
 *
 * The stand-in is what the screens are built and watched against. An answer of the stand-in
 * that the console's schema refuses fails here, and so does a call of the console that the
 * stand-in does not serve. With the node's test beside it, neither can move away from what the
 * console sends and reads without a test saying so.
 *
 * TEST VALUES ONLY: fictional officers, companies and amounts, and a password that is not one.
 */

const PASSWORD = "fictional-password";
// Wednesday 9 December 2026, 12:00 UTC.
const START = Date.UTC(2026, 11, 9, 12);
/** From an approval to the listing on Cardano: the exporter signs, then the transaction confirms. */
const LISTED_MS = STAND_IN_HOLDER_SIGNS_MS.listing + STAND_IN_TX_MS.confirmed;

/** What the stand-in is seeded with (dev/stand-in-*.ts). */
const REQUEST = "fr-2612-0017";
const FLAWED_REQUEST = "fr-2612-0011";
const SWAP = "ls-2612-0004";
const TERMS_SALE = "ls-2612-0005";
const DEFAULTED = "ln-2610-0019";
const RELEASABLE_CLAIM = "cl-2612-0003";
const RENEWABLE_CLAIM = "cl-2601-0007";
const ALERT = "al-2612-0001";

let dist: string;
let clock = START;
const open: FastifyInstance[] = [];
const tabs: Browser[] = [];

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "stand-in-contract-"));
  await writeFile(join(dist, "index.html"), `<meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}">`);
});
afterAll(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
  await rm(dist, { recursive: true, force: true });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setCsrfToken(undefined);
});

const key = () => crypto.randomUUID();

async function refusal(call: Promise<unknown>): Promise<ApiError> {
  try {
    await call;
  } catch (error) {
    if (error instanceof ApiError) return error;
    throw error;
  }
  throw new Error("expected the stand-in to refuse, and it answered");
}

describe("the stand-in against the console's own calls", () => {
  it("serves every call of the console, in the shapes the console reads", async () => {
    const registry = createRegistry(clock);
    const tab = async (bankId: StandInBankId) => {
      const host = `${bankId}.localhost:${STAND_IN_BANKS[bankId].port}`;
      const app = await buildStandIn({
        bankId,
        password: PASSWORD,
        consoleDist: dist,
        canonicalHost: host,
        now: () => clock,
        registry,
      });
      open.push(app);
      const made = browser((request) => app.inject(request), `http://${host}`);
      tabs.push(made);
      return made;
    };
    const tabA = await tab("bank-a");
    const tabC = await tab("bank-c");
    const use = (which: Browser) => vi.stubGlobal("fetch", which.fetch);
    const signInTo = (which: Browser, bankId: StandInBankId) => {
      use(which);
      return signIn({ email: STAND_IN_BANKS[bankId].officer.email, password: PASSWORD });
    };

    /* ------------------------------ before anyone signs in ------------------------------ */
    use(tabA);
    expect(await fetchConfig()).toMatchObject({ bankId: "bank-a", theme: "bank-a", roles: ["lender"] });
    expect(await fetchSession()).toBeNull();
    expect((await refusal(fetchPortfolio())).status).toBe(401);
    expect(
      (await refusal(signIn({ email: "officer@bank-a.example", password: "not-the-password" }))).status,
    ).toBe(401);
    expect(tabA.cookies.size).toBe(0);

    /* --------------------------------- the officer of Bank A --------------------------------- */
    const session = await signInTo(tabA, "bank-a");
    expect(session.officer).toEqual(STAND_IN_BANKS["bank-a"].officer);
    expect(await fetchSession()).toEqual(session);
    // One cookie, named for the bank, for this host alone, out of reach of scripts.
    expect([...tabA.cookies.keys()]).toEqual([cookieName("bank-a")]);
    const cookie = tabA.cookies.get(cookieName("bank-a"));
    expect(cookie?.attributes).toMatchObject({ path: "/", samesite: "Strict" });
    expect(cookie?.attributes).toHaveProperty("httponly");
    expect(cookie?.attributes).not.toHaveProperty("domain");

    const inbox = await fetchInbox("all");
    expect(inbox.items.map((item) => item.id)).toEqual([REQUEST, FLAWED_REQUEST]);
    for (const status of REQUEST_STATUSES)
      expect(
        (await fetchInbox(status)).items.every((item) => item.status === status),
        status,
      ).toBe(true);
    const report = await fetchDueDiligence(REQUEST);
    expect(report.registry.result).toBe("free");
    expect((await refusal(fetchDueDiligence("fr-0000"))).status).toBe(404);

    // A state change without the CSRF token is refused, in the node's words.
    setCsrfToken(undefined);
    const stale = await refusal(
      declineRequest(FLAWED_REQUEST, "The report is not signed by the checker", key()),
    );
    expect(stale.status).toBe(403);
    expect(explainError(stale).message).toBe("This page is out of date. Reload it and try again.");
    await fetchSession();

    expect(
      await declineRequest(FLAWED_REQUEST, "The report is not signed by the checker", key()),
    ).toBeUndefined();
    const approvalKey = key();
    const approval = {
      collateral: "claim_and_pledge",
      amount: "35000.00",
      currency: "USD",
      tenorDays: 60,
      clientRef: "CSE-0042",
      terms: "",
    } as const;
    const approved = await approveRequest(REQUEST, approval, approvalKey);
    expect(await approveRequest(REQUEST, approval, approvalKey)).toEqual(approved);
    const decided = await refusal(approveRequest(REQUEST, approval, key()));
    expect(decided.status).toBe(409);
    expect(explainError(decided).message).toBe("This request has already been decided");
    clock += 2_000;
    expect(await fetchSaga(approved.sagaId)).toMatchObject({ requestId: REQUEST, state: "running" });
    expect((await refusal(fetchSaga("sg-0000"))).status).toBe(404);

    /* ------------------------------- loans, claims, the check ------------------------------- */
    const portfolio = await fetchPortfolio();
    expect(portfolio.items.length).toBeGreaterThan(3);
    const first = portfolio.items[0];
    if (first === undefined) throw new Error("the stand-in has no loan");
    expect((await fetchLoan(first.id)).loan).toEqual(first);
    expect((await refusal(fetchLoan("ln-0000"))).status).toBe(404);

    const claims = await fetchClaims();
    expect(claims.items.map((claim) => claim.id)).toEqual(
      expect.arrayContaining([RELEASABLE_CLAIM, RENEWABLE_CLAIM]),
    );
    const renewable = claims.items.find((claim) => claim.id === RENEWABLE_CLAIM);
    if (renewable === undefined) throw new Error("the stand-in has no claim to renew");
    const renewed = await renewClaim(
      RENEWABLE_CLAIM,
      new Date(Date.parse(renewable.lifetimeCapAt) - 3_600_000).toISOString(),
      key(),
    );
    expect(Date.parse(renewed.expiresAt)).toBeGreaterThan(Date.parse(renewable.expiresAt));
    expect((await releaseClaim(RELEASABLE_CLAIM, key())).txHash).toMatch(/^[0-9a-f]{64}$/);

    const check = await checkShipment({ carrierCode: "SOLU", blNumber: "SOLU-2612-000000" });
    expect(check.carrierRegistered).toBe(true);
    expect(tabA.requests.at(-1)?.path).toBe("/api/shipments/check");

    const alerts = await fetchAlerts();
    expect(alerts.items.map((alert) => alert.id)).toContain(ALERT);
    expect(await acknowledgeAlert(ALERT)).toBeUndefined();
    expect((await refusal(acknowledgeAlert("al-0000"))).status).toBe(404);

    /* --------------------------------------- sales --------------------------------------- */
    const listings = await fetchListings();
    expect(listings.items.map((listing) => listing.id)).toEqual(expect.arrayContaining([SWAP, TERMS_SALE]));
    const swap = listings.items.find((listing) => listing.id === SWAP);
    if (swap === undefined || swap.price === null) throw new Error("the stand-in has no swap listing");
    const listed = await approveListing(SWAP, { mode: "atomic_swap", lenderAmount: swap.outstanding }, key());
    expect(listed.state).toBe("listing");
    const agreed = await approveListing(
      TERMS_SALE,
      {
        mode: "bank_confirmed",
        price: "38000.00",
        lenderAmount: "30000.00",
        currency: "USD",
        remittanceAccount: "DEMO-EXPORTER-ACC-007",
      },
      key(),
    );
    expect(agreed.termsHash).toMatch(/^[0-9a-f]{64}$/);
    clock += LISTED_MS;
    expect((await cancelListing(SWAP, key())).state).toBe("cancelling");

    const lent = (await fetchModeASales()).items[0];
    if (lent === undefined) throw new Error("the lender does not see the sale");
    expect(lent).toMatchObject({ role: "lender", state: "awaiting_payment", termsVerified: true });
    // The lender has nothing to sign before the importer's bank says the payment is made.
    const early = await refusal(signRelease(lent.id, key()));
    expect(early.status).toBe(409);
    expect(explainError(early).message).toBe("The importer’s bank has not confirmed the payment");

    // Bank C's console: its own host, its own cookie.
    use(tabC);
    expect((await fetchConfig()).bankId).toBe("bank-c");
    expect(await fetchSession()).toBeNull();
    await signInTo(tabC, "bank-c");
    expect([...tabC.cookies.keys()]).toEqual([cookieName("bank-c")]);
    const incoming = (await fetchModeASales()).items[0];
    if (incoming === undefined) throw new Error("the importer's bank does not see the sale");
    expect(incoming).toMatchObject({ role: "importer_bank", loanId: null, exporter: null });
    expect((await confirmPayment(incoming.id, "HAM-PAY-0001", key())).signatures.importerBank).toBe(true);
    expect((await fetchPortfolio()).items).toEqual([]);

    use(tabA);
    await fetchSession();
    expect((await signRelease(lent.id, key())).signatures.lender).toBe(true);

    /* ------------------------------------- enforcement ------------------------------------- */
    // Before the agreed date the stand-in refuses as the real node does.
    const tooSoon = await refusal(enforceLoan(first.id === DEFAULTED ? "ln-2612-0001" : first.id, key()));
    expect(tooSoon.status).toBe(409);
    const enforcement = await enforceLoan(DEFAULTED, key());
    expect(enforcement.enforceTx ?? enforcement.cancelTx).not.toBeNull();

    /* --------------------------------------- sign-out --------------------------------------- */
    expect(await signOut()).toBeUndefined();
    expect(tabA.cookies.size).toBe(0);
    expect(await fetchSession()).toBeNull();
  });

  it("was asked for every call the console has, and for nothing else", () => {
    const sent = new Set(
      tabs.flatMap((tab) => tab.requests).map(({ method, path }) => routeOf(method, path)),
    );
    expect([...sent].sort()).toEqual(
      Object.values(CONSOLE_CALLS)
        .map(({ route }) => route)
        .sort(),
    );
  });

  it("answers as the real node does: no-store on every answer, a problem document for every failure", () => {
    for (const request of tabs.flatMap((tab) => tab.requests)) {
      const name = `${request.method} ${request.path} ${request.status}`;
      const type = request.answered["content-type"] ?? "";
      if (request.status >= 400) expect(type, name).toContain("application/problem+json");
      else if (request.status !== 204) expect(type, name).toContain("application/json");
      expect(request.answered["cache-control"], name).toBe("no-store");
    }
  });
});
