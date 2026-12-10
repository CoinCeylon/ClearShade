import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import axe from "axe-core";
import { MemoryRouter, useLocation } from "react-router";
import { vi } from "vitest";

import { App } from "../src/app";
import type { ConsoleConfig } from "../src/config";
import { ConfigProvider, makeQueryClient, Providers } from "../src/providers";

const NETWORKS = { cardano: "preprod", midnight: "preview" } as const;
const EXPLORERS = {
  cardanoTx: "https://preprod.cardanoscan.io/transaction/{hash}",
  midnightTx: "https://preview.midnightexplorer.com/transactions/{hash}",
};

export const BANK_A: ConsoleConfig = {
  bankId: "bank-a",
  displayName: "Bank A (Colombo)",
  theme: "bank-a",
  roles: ["lender"],
  networks: NETWORKS,
  explorers: EXPLORERS,
};
export const BANK_B: ConsoleConfig = {
  ...BANK_A,
  bankId: "bank-b",
  displayName: "Bank B (Colombo)",
  theme: "bank-b",
};
export const BANK_C: ConsoleConfig = {
  ...BANK_A,
  bankId: "bank-c",
  displayName: "Bank C (Hamburg)",
  theme: "bank-c",
  roles: ["importer-bank"],
};

export const OFFICER = {
  id: "officer-bank-a",
  name: "Nimali Perera",
  email: "officer@bank-a.example",
  role: "approver" as const,
};
export const SESSION = { officer: OFFICER, csrfToken: "csrf-for-this-test" };

/** A stand-in answer from the bank node. */
export function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  const failed = status >= 400;
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": failed ? "application/problem+json" : "application/json", ...headers },
  });
}

export function problem(
  status: number,
  title = `HTTP ${status}`,
  headers: Record<string, string> = {},
): Response {
  return json(status, { type: "about:blank", title, status }, headers);
}

type Route = (request: { body: unknown; init: RequestInit | undefined }) => Response | Promise<Response>;
export type Call = { key: string; url: string; init: RequestInit | undefined };

/**
 * Replaces `fetch` with a table of answers keyed by "METHOD /path". A call that is not in the
 * table fails the test, so a test cannot pass by reaching a server. `url` in each recorded call is
 * exactly what the console passed to `fetch`.
 */
export function stubNode(routes: Record<string, Route | Response>) {
  const calls: Call[] = [];
  const fetchStub = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const key = `${(init?.method ?? "GET").toUpperCase()} ${new URL(url, "http://node.test").pathname}`;
    calls.push({ key, url, init });
    const route = routes[key];
    if (!route) throw new TypeError(`Unexpected request in test: ${key}`);
    const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    return (typeof route === "function" ? await route({ body, init }) : route).clone();
  });
  vi.stubGlobal("fetch", fetchStub);
  return { calls, fetchStub };
}

function Where() {
  const location = useLocation();
  return <span hidden data-testid="location">{`${location.pathname}${location.search}`}</span>;
}

/** The address the console is at, as the router sees it. */
export const whereAmI = () => document.querySelector('[data-testid="location"]')?.textContent;

/** Opens the whole console at an address, with a fresh cache. */
export function renderConsole(address = "/") {
  const client = makeQueryClient();
  // A test asserts on the first answer; waiting out retry delays would only slow it down.
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
  return render(
    <Providers client={client}>
      <MemoryRouter initialEntries={[address]}>
        <App />
        <Where />
      </MemoryRouter>
    </Providers>,
  );
}

/**
 * Accessibility problems that axe rates serious or critical. Colour contrast is left to
 * packages/ui/test/tokens.contrast.test.ts: jsdom draws nothing, so axe cannot measure it here.
 */
export async function seriousViolations(container: Element): Promise<string[]> {
  const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  return results.violations
    .filter((violation) => violation.impact === "serious" || violation.impact === "critical")
    .map(
      (violation) =>
        `${violation.id}: ${violation.help} (${violation.nodes.map((node) => node.target.join(" ")).join(", ")})`,
    );
}

/** Draws one part of the console on its own, as Bank A, with a fresh cache. */
export function renderPart(part: ReactElement, config: ConsoleConfig = BANK_A) {
  const client = makeQueryClient();
  client.setDefaultOptions({ queries: { ...client.getDefaultOptions().queries, retryDelay: 0 } });
  return render(
    <Providers client={client}>
      <ConfigProvider config={config}>
        <MemoryRouter>{part}</MemoryRouter>
      </ConfigProvider>
    </Providers>,
  );
}

/* Fictional financing data, in the shapes of src/api/financing.ts. */

export const HASH = (digit: string) => digit.repeat(64);
export const AT = "2026-12-09T08:30:00.000Z";

export const REQUEST = {
  id: "fr-2612-0017",
  receivedAt: "2026-12-09T06:30:00.000Z",
  exporter: "Ceylon Spice Exports (Pvt) Ltd",
  titleId: HASH("a"),
  kind: "pledge",
  status: "awaiting_decision",
  sagaId: null,
};

export const CHECKS = [
  { id: "title_active", result: "pass", checkedAt: AT, blockHeight: 3402118 },
  { id: "carrier_registered", result: "pass", checkedAt: AT, carrierCode: "SOLU" },
  { id: "holder_matches", result: "pass", checkedAt: AT },
  { id: "bill_number_matches", result: "pass", checkedAt: AT },
  { id: "report_signature", result: "pass", checkedAt: AT, reportHash: HASH("b"), checkerKey: HASH("c") },
];

export const ALL_CLEAR = { request: REQUEST, checks: CHECKS, registry: { result: "free", checkedAt: AT } };

export const SAGA = {
  id: "saga-1",
  requestId: REQUEST.id,
  loanId: null,
  collateral: "claim_and_pledge",
  state: "running",
  step: 5,
  recovered: false,
  claimTxHash: null,
  pledge: null,
  releaseTxHash: null,
  updatedAt: AT,
};

/** The JSON body the console sent with a call. */
export function bodyOf(call: Call | undefined): Record<string, unknown> {
  const body = call?.init?.body;
  if (typeof body !== "string") throw new Error("The call carried no JSON body");
  return JSON.parse(body) as Record<string, unknown>;
}

/* Fictional loans, claims and alerts, in the shapes of src/api/loans.ts. */

export const LOAN = {
  id: "ln-2612-0017",
  exporter: "Ceylon Spice Exports (Pvt) Ltd",
  clientRef: "CSE-2026-014",
  collateral: "claim_and_pledge",
  titleId: HASH("a"),
  titleState: "pledged",
  amount: "35000.00",
  currency: "USD",
  tenorDays: 60,
  enforceableAfter: "2027-02-11T00:00:00.000Z",
  claimExpiresAt: "2027-03-11T00:00:00.000Z",
  state: "active",
  claimState: "live",
};

export const CLAIM = {
  id: "cl-2612-0017",
  loanId: LOAN.id,
  exporter: LOAN.exporter,
  titleId: HASH("a"),
  state: "live",
  registeredAt: "2026-12-09T08:30:00.000Z",
  expiresAt: "2027-03-11T00:00:00.000Z",
  lifetimeCapAt: "2027-12-09T08:30:00.000Z",
  pledgeHeld: false,
  lastRenewedAt: null,
};

export const ALERT = {
  id: "al-2612-0001",
  kind: "claim_near_cap",
  raisedAt: "2026-12-04T08:30:00.000Z",
  loanId: LOAN.id,
  claimId: CLAIM.id,
  acknowledgedAt: null,
};

/* Fictional listings and bank-confirmed sales, in the shapes of src/api/sales.ts. */

export const KEY_HASH = (digit: string) => digit.repeat(56);

/** A Mode B proposal on the pledged title of `LOAN`. */
export const LISTING = {
  id: "ls-2612-0004",
  loanId: LOAN.id,
  exporter: LOAN.exporter,
  titleId: HASH("a"),
  mode: "atomic_swap",
  state: "awaiting_approval",
  buyer: KEY_HASH("d"),
  expiresAt: "2026-12-14T08:30:00.000Z",
  price: "48500.00",
  outstanding: "35000.00",
  loanCurrency: "USD",
  buyerBank: null,
  lenderAmount: null,
  termsHash: null,
  listTx: null,
  cancelTx: null,
};

/** The same title proposed as a bank-confirmed sale through Bank C. */
export const MODE_A_LISTING = {
  ...LISTING,
  id: "ls-2612-0005",
  mode: "bank_confirmed",
  price: null,
  buyerBank: "Bank C (Hamburg)",
};

export const TERMS = {
  price: "48500.00",
  lenderAmount: "35000.00",
  currency: "USD",
  remittanceAccount: "DEMO-EXPORTER-ACC-001",
};

/** A Mode A sale as the lender sees it, before anyone has signed. */
export const SALE = {
  id: "ma-2612-0005",
  role: "lender",
  titleId: HASH("a"),
  state: "awaiting_payment",
  expiresAt: "2026-12-16T08:30:00.000Z",
  termsHash: HASH("e"),
  terms: TERMS,
  termsVerified: true,
  loanId: LOAN.id,
  exporter: LOAN.exporter,
  signatures: { importerBank: false, holder: false, lender: false },
  tx: null,
};

/** The idempotency key a call carried. */
export const keyOf = (call: Call | undefined) => new Headers(call?.init?.headers).get("idempotency-key");
/** The calls that changed something. */
export const writes = (calls: Call[]) => calls.filter((call) => call.key.startsWith("POST"));
