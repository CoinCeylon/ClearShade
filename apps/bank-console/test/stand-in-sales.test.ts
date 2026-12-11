// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CSP_NONCE_PLACEHOLDER } from "@clearshade/bank-node/console-host";
import type { FastifyInstance, InjectOptions } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { ClaimsSchema, EnforcementSchema, LoanDetailSchema, PortfolioSchema } from "../src/api/loans";
import { ListingSchema, ListingsSchema, ModeASaleSchema, ModeASalesSchema } from "../src/api/sales";
import { createRegistry, type SharedRegistry } from "../dev/stand-in-financing.ts";
import { STAND_IN_HOLDER_SIGNS_MS } from "../dev/stand-in-sales.ts";
import { STAND_IN_TX_MS, txAt } from "../dev/stand-in-tx.ts";
import { buildStandIn, STAND_IN_BANKS, type StandInBankId } from "../dev/stand-in.ts";

/*
 * The stand-in's sales are what the listings, Mode A and enforcement screens are watched against,
 * and its shapes are the contract proposed for #39. These tests keep it in step with the console's
 * schemas and pin the guards the screens rely on the node for.
 */

const PASSWORD = "fictional-password";
// Wednesday 9 December 2026, 12:00 UTC.
const START = Date.UTC(2026, 11, 9, 12);
/** From an approval to the listing on Cardano: the exporter signs, then the transaction confirms. */
const LISTED_MS = STAND_IN_HOLDER_SIGNS_MS.listing + STAND_IN_TX_MS.confirmed;
/** A transaction only the bank signs. */
const ALONE_MS = STAND_IN_TX_MS.confirmed;

const SWAP = "ls-2612-0004";
const SWAP_LOAN = "ln-2612-0001";
const TERMS_SALE = "ls-2612-0005";
const TERMS_LOAN = "ln-2611-0036";
const MODE_A = "ma-2612-0005";
const DEFAULTED = "ln-2610-0019";
const TERMS = {
  mode: "bank_confirmed",
  price: "38000.00",
  lenderAmount: "30000.00",
  currency: "USD",
  remittanceAccount: "DEMO-EXPORTER-ACC-007",
};
const STATEMENT = { fundsReceived: true, remainderSent: true };

let dist: string;
let clock = START;
let registry: SharedRegistry;
const open: FastifyInstance[] = [];

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "stand-in-sales-"));
  await writeFile(join(dist, "index.html"), `<meta property="csp-nonce" nonce="${CSP_NONCE_PLACEHOLDER}">`);
});
afterAll(() => rm(dist, { recursive: true, force: true }));
beforeEach(() => {
  clock = START;
  registry = createRegistry(clock);
});
afterEach(async () => {
  await Promise.all(open.splice(0).map((app) => app.close()));
});

/** A bank's node with its officer signed in: `call` sends the cookie and, on a write, the CSRF token. */
async function bank(bankId: StandInBankId) {
  const app = await buildStandIn({
    bankId,
    password: PASSWORD,
    consoleDist: dist,
    now: () => clock,
    registry,
  });
  open.push(app);
  const session = { cookie: "", csrf: "" };
  /** Signs the officer in. A session does not outlive a jump of days, so a test that makes one signs in again. */
  const signIn = async () => {
    const signedIn = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in",
      payload: { email: STAND_IN_BANKS[bankId].officer.email, password: PASSWORD },
    });
    session.cookie = String(signedIn.headers["set-cookie"]).split(";")[0] ?? "";
    session.csrf = signedIn.json<{ csrfToken: string }>().csrfToken;
  };
  await signIn();
  let keys = 0;
  /** A write gets a fresh idempotency key unless one is given; `null` sends none. */
  const call = (method: "GET" | "POST", url: string, payload?: object, key?: string | null) => {
    const headers: Record<string, string> = { cookie: session.cookie };
    if (method === "POST") {
      headers["x-csrf-token"] = session.csrf;
      if (key !== null)
        headers["idempotency-key"] = key ?? `key-${bankId}-${String(++keys).padStart(4, "0")}`;
    }
    const options: InjectOptions = { method, url, headers };
    if (payload !== undefined) options.payload = payload;
    return app.inject(options);
  };
  return { app, call, session, signIn };
}
/** Moves the clock to a moment days away and signs the officers in again. */
async function jumpTo(at: number, ...nodes: Node[]) {
  clock = at;
  for (const node of nodes) await node.signIn();
}
type Node = Awaited<ReturnType<typeof bank>>;

const listings = async (node: Node) =>
  ListingsSchema.parse((await node.call("GET", "/api/listings/pending")).json()).items;
const listing = async (node: Node, id: string) => (await listings(node)).find((one) => one.id === id);
const sales = async (node: Node) =>
  ModeASalesSchema.parse((await node.call("GET", "/api/mode-a")).json()).items;
const loan = async (node: Node, id: string) =>
  LoanDetailSchema.parse((await node.call("GET", `/api/loans/${id}`)).json());
const claim = async (node: Node, loanId: string) =>
  ClaimsSchema.parse((await node.call("GET", "/api/claims")).json()).items.find(
    (one) => one.loanId === loanId,
  );
/** Why the stand-in refused: the `detail` of its problem document, as on the real node. */
const title = (answer: { json: <T>() => T }) => answer.json<{ detail: string }>().detail;

describe("the stand-in's transactions", () => {
  it("are built, signed, sent and confirmed by the clock", () => {
    const tx = {
      builtAt: 1_000,
      hash: "ab".repeat(32),
      signers: [
        { signer: "lender" as const, at: 1_000 },
        { signer: "holder" as const, at: 3_000 },
      ],
    };
    const signatures = (lender: boolean, holder: boolean) => [
      { signer: "lender", done: lender },
      { signer: "holder", done: holder },
    ];
    expect(txAt(999, tx).signatures).toEqual(signatures(false, false));
    expect(txAt(2_999, tx)).toEqual({
      status: "built",
      txHash: null,
      signatures: signatures(true, false),
      validTo: "1970-01-01T00:10:01.000Z",
    });
    expect(txAt(3_000, tx)).toEqual({
      status: "signed",
      txHash: tx.hash,
      signatures: signatures(true, true),
    });
    expect(txAt(3_000 + STAND_IN_TX_MS.sent - 1, tx).status).toBe("signed");
    const blocks = (at: number) => {
      const state = txAt(at, tx);
      return [state.status, state.confirmations];
    };
    expect(blocks(3_000 + STAND_IN_TX_MS.sent)).toEqual(["submitted", { have: 0, need: 3 }]);
    expect(blocks(3_000 + STAND_IN_TX_MS.sent + 1_999)).toEqual(["submitted", { have: 0, need: 3 }]);
    expect(blocks(3_000 + STAND_IN_TX_MS.sent + 2_000)).toEqual(["submitted", { have: 1, need: 3 }]);
    expect(blocks(3_000 + STAND_IN_TX_MS.confirmed - 1)).toEqual(["submitted", { have: 2, need: 3 }]);
    expect(blocks(3_000 + STAND_IN_TX_MS.confirmed)).toEqual(["confirmed", { have: 3, need: 3 }]);

    // A signer who has not acted: the transaction waits, however long.
    const waiting = { ...tx, signers: [{ signer: "lender" as const, at: undefined }] };
    expect(txAt(Number.MAX_SAFE_INTEGER, waiting)).toMatchObject({
      status: "built",
      signatures: [{ signer: "lender", done: false }],
    });
  });
});

describe("the stand-in's listings", () => {
  it("answers in the shapes the console reads", async () => {
    const a = await bank("bank-a");
    const answer = await a.call("GET", "/api/listings/pending");
    expect(answer.headers["cache-control"]).toBe("no-store");
    const items = ListingsSchema.parse(answer.json()).items;
    expect(
      items.map((one) => [
        one.id,
        one.loanId,
        one.mode,
        one.state,
        one.price,
        one.outstanding,
        one.buyerBank,
      ]),
    ).toEqual([
      [SWAP, SWAP_LOAN, "atomic_swap", "awaiting_approval", "61500.00", "52000.00", null],
      [TERMS_SALE, TERMS_LOAN, "bank_confirmed", "awaiting_approval", null, "30000.00", "Bank C (Hamburg)"],
    ]);
    for (const one of items)
      expect(one).toMatchObject({ lenderAmount: null, termsHash: null, listTx: null, cancelTx: null });
    // The answer has the fields of the schema and no others.
    expect(Object.keys(answer.json<{ items: object[] }>().items[0]!).sort()).toEqual(
      Object.keys(ListingSchema.shape).sort(),
    );

    // Nothing is listed, so there is no bank-confirmed sale to follow yet, for either bank.
    expect(await sales(a)).toEqual([]);
    expect(await sales(await bank("bank-c"))).toEqual([]);
    // The other banks have no client who proposes a sale.
    expect(await listings(await bank("bank-b"))).toEqual([]);
  });

  it("gives nothing to a caller who is not signed in, and takes no write without the CSRF token", async () => {
    const a = await bank("bank-a");
    for (const url of ["/api/listings/pending", "/api/mode-a"])
      expect((await a.app.inject({ method: "GET", url })).statusCode).toBe(401);

    for (const [url, payload] of [
      [`/api/listings/${SWAP}/approve`, { mode: "atomic_swap", lenderAmount: "52000.00" }],
      [`/api/listings/${SWAP}/cancel`, undefined],
      [`/api/mode-a/${MODE_A}/confirm-payment`, { paymentReference: "REF-1" }],
      [`/api/mode-a/${MODE_A}/sign-release`, STATEMENT],
      [`/api/loans/${DEFAULTED}/enforce`, undefined],
    ] as const) {
      const options: InjectOptions = {
        method: "POST",
        url,
        headers: { cookie: a.session.cookie, "idempotency-key": "key-0001" },
      };
      if (payload) options.payload = payload;
      expect((await a.app.inject(options)).statusCode).toBe(403);
      // And nothing at all without the session.
      expect(
        (await a.app.inject({ ...options, headers: { "idempotency-key": "key-0001" } })).statusCode,
      ).toBe(401);
    }
    expect((await listing(a, SWAP))?.state).toBe("awaiting_approval");
    expect((await loan(a, DEFAULTED)).enforcement).toBeNull();
  });

  it("lists an atomic swap once the officer approves a share, and the exporter signs after", async () => {
    const a = await bank("bank-a");
    const url = `/api/listings/${SWAP}/approve`;
    const share = { mode: "atomic_swap", lenderAmount: "52000.00" };

    // Refused: no key, the terms of the other mode, a field too many, a malformed amount, more than the price.
    expect((await a.call("POST", url, share, null)).statusCode).toBe(400);
    expect((await a.call("POST", url, TERMS)).statusCode).toBe(400);
    expect((await a.call("POST", url, { ...share, price: "1.00" })).statusCode).toBe(400);
    expect((await a.call("POST", url, { ...share, lenderAmount: "52000" })).statusCode).toBe(400);
    const tooMuch = await a.call("POST", url, { ...share, lenderAmount: "61500.01" });
    expect(tooMuch.statusCode).toBe(409);
    expect(title(tooMuch)).toBe("The share cannot be more than the price");
    expect((await a.call("POST", "/api/listings/ls-0000/approve", share)).statusCode).toBe(404);
    expect((await listing(a, SWAP))?.state).toBe("awaiting_approval");

    // The whole price may be the bank's share.
    const approved = await a.call("POST", url, { ...share, lenderAmount: "61500.00" }, "key-approve-1");
    expect(approved.statusCode).toBe(200);
    expect(ListingSchema.parse(approved.json())).toMatchObject({
      state: "listing",
      lenderAmount: "61500.00",
      listTx: {
        status: "built",
        txHash: null,
        signatures: [
          { signer: "lender", done: true },
          { signer: "holder", done: false },
        ],
      },
    });
    // The same action again changes nothing; a second approval is refused.
    expect(ListingSchema.parse((await a.call("POST", url, share, "key-approve-1")).json()).lenderAmount).toBe(
      "61500.00",
    );
    const second = await a.call("POST", url, share);
    expect(second.statusCode).toBe(409);
    expect(title(second)).toBe("This listing has already been decided");
    // Not on Cardano yet: there is nothing to cancel, and the loan's title is still only pledged.
    expect((await a.call("POST", `/api/listings/${SWAP}/cancel`)).statusCode).toBe(409);
    expect((await loan(a, SWAP_LOAN)).loan).toMatchObject({ state: "active", titleState: "pledged" });

    clock = START + STAND_IN_HOLDER_SIGNS_MS.listing;
    expect((await listing(a, SWAP))?.listTx).toMatchObject({
      status: "signed",
      signatures: [
        { signer: "lender", done: true },
        { signer: "holder", done: true },
      ],
    });
    clock = START + LISTED_MS - 1;
    expect((await listing(a, SWAP))?.state).toBe("listing");
    expect((await loan(a, SWAP_LOAN)).loan.state).toBe("active");

    clock = START + LISTED_MS;
    const listed = (await listing(a, SWAP))!;
    expect(listed).toMatchObject({ state: "listed", listTx: { status: "confirmed" } });
    const detail = await loan(a, SWAP_LOAN);
    expect(detail.loan).toMatchObject({ state: "listed", titleState: "listed", claimState: "live" });
    expect(detail.timeline.at(-1)).toMatchObject({
      kind: "listed",
      at: new Date(clock).toISOString(),
      tx: { chain: "cardano", hash: listed.listTx?.txHash },
    });
    // An atomic swap is no bank-confirmed sale.
    expect(await sales(a)).toEqual([]);
  });

  it("cancels a listing that is on Cardano, with the bank's signature alone", async () => {
    const a = await bank("bank-a");
    await a.call("POST", `/api/listings/${SWAP}/approve`, { mode: "atomic_swap", lenderAmount: "52000.00" });
    clock = START + LISTED_MS;
    const url = `/api/listings/${SWAP}/cancel`;

    expect((await a.call("POST", url, undefined, null)).statusCode).toBe(400);
    expect((await a.call("POST", "/api/listings/ls-0000/cancel")).statusCode).toBe(404);
    const cancelled = await a.call("POST", url, undefined, "key-cancel-1");
    expect(cancelled.statusCode).toBe(200);
    expect(ListingSchema.parse(cancelled.json())).toMatchObject({
      state: "cancelling",
      cancelTx: { status: "signed", signatures: [{ signer: "lender", done: true }] },
    });
    // The same action again: the same cancellation, not a second one.
    const repeated = ListingSchema.parse((await a.call("POST", url, undefined, "key-cancel-1")).json());
    expect(repeated.cancelTx?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(repeated).toEqual(ListingSchema.parse(cancelled.json()));

    clock += ALONE_MS - 1;
    expect((await loan(a, SWAP_LOAN)).loan.titleState).toBe("listed");
    clock += 1;
    expect((await listing(a, SWAP))?.state).toBe("cancelled");
    const detail = await loan(a, SWAP_LOAN);
    // The pledge is untouched by a cancellation.
    expect(detail.loan).toMatchObject({ state: "active", titleState: "pledged", claimState: "live" });
    expect(detail.timeline.at(-1)?.kind).toBe("listing_cancelled");
    // A cancelled listing is neither cancelled nor approved again.
    expect((await a.call("POST", url)).statusCode).toBe(409);
    expect(
      (await a.call("POST", `/api/listings/${SWAP}/approve`, { mode: "atomic_swap", lenderAmount: "1.00" }))
        .statusCode,
    ).toBe(409);
  });
});

describe("the stand-in's bank-confirmed sales", () => {
  const approve = (a: Node, terms: object = TERMS) =>
    a.call("POST", `/api/listings/${TERMS_SALE}/approve`, terms);
  const pay = (c: Node, key?: string) =>
    c.call("POST", `/api/mode-a/${MODE_A}/confirm-payment`, { paymentReference: "HAM-2026-778812" }, key);
  const sign = (a: Node, key?: string) =>
    a.call("POST", `/api/mode-a/${MODE_A}/sign-release`, STATEMENT, key);

  it("refuses terms that could not be agreed", async () => {
    const a = await bank("bank-a");
    expect((await approve(a, { mode: "atomic_swap", lenderAmount: "30000.00" })).statusCode).toBe(400);
    expect((await approve(a, { ...TERMS, remittanceAccount: "" })).statusCode).toBe(400);
    expect((await approve(a, { ...TERMS, remittanceAccount: "A".repeat(65) })).statusCode).toBe(400);
    expect((await approve(a, { ...TERMS, currency: "XXX" })).statusCode).toBe(400);
    expect((await approve(a, { ...TERMS, salt: "00" })).statusCode).toBe(400);
    expect(title(await approve(a, { ...TERMS, price: "0.00", lenderAmount: "0.00" }))).toBe(
      "The price must be more than zero",
    );
    expect(title(await approve(a, { ...TERMS, lenderAmount: "38000.01" }))).toBe(
      "The share cannot be more than the price",
    );
    expect((await listing(a, TERMS_SALE))?.state).toBe("awaiting_approval");
    expect(registry.modeA).toEqual([]);
    // The whole price may be the bank's share: the exporter then gets no remainder.
    expect((await approve(a, { ...TERMS, lenderAmount: "38000.00" })).statusCode).toBe(200);
    expect(registry.modeA).toHaveLength(1);
  });

  it("gives the terms to the importer's bank and the lender, and to no other bank", async () => {
    const a = await bank("bank-a");
    const b = await bank("bank-b");
    const c = await bank("bank-c");
    const approved = await approve(a);
    expect(approved.statusCode).toBe(200);
    const listed = ListingSchema.parse(approved.json());
    expect(listed).toMatchObject({ state: "listing", lenderAmount: "30000.00", price: null });
    expect(listed.termsHash).toMatch(/^[0-9a-f]{64}$/);

    // The sale is there to follow from when its listing is on Cardano.
    clock = START + LISTED_MS - 1;
    expect(await sales(a)).toEqual([]);
    expect(await sales(c)).toEqual([]);
    expect((await pay(c)).statusCode).toBe(404);
    clock = START + LISTED_MS;

    const lender = (await sales(a))[0]!;
    expect(lender).toMatchObject({
      id: MODE_A,
      role: "lender",
      state: "awaiting_payment",
      termsHash: listed.termsHash,
      terms: {
        price: "38000.00",
        lenderAmount: "30000.00",
        currency: "USD",
        remittanceAccount: "DEMO-EXPORTER-ACC-007",
      },
      termsVerified: true,
      loanId: TERMS_LOAN,
      exporter: "Kandy Spice Garden (Pvt) Ltd",
      signatures: { importerBank: false, holder: false, lender: false },
      tx: null,
    });

    const answer = await c.call("GET", "/api/mode-a");
    expect(answer.headers["cache-control"]).toBe("no-store");
    const buyer = ModeASalesSchema.parse(answer.json()).items[0]!;
    // The same sale and the same terms; the loan and the client are the lender's business.
    expect(buyer).toEqual({ ...lender, role: "importer_bank", loanId: null, exporter: null });
    expect(answer.body).not.toContain(TERMS_LOAN);
    expect(answer.body).not.toContain("Kandy");
    expect(Object.keys(answer.json<{ items: object[] }>().items[0]!).sort()).toEqual(
      Object.keys(ModeASaleSchema.shape).sort(),
    );

    // Bank B takes no part: it sees nothing and can act on nothing.
    expect(await sales(b)).toEqual([]);
    expect((await pay(b)).statusCode).toBe(404);
    expect((await sign(b)).statusCode).toBe(404);
    // Each bank acts in its own role only.
    expect((await pay(a)).statusCode).toBe(404);
    expect((await sign(c)).statusCode).toBe(404);
    expect((await sales(a))[0]?.state).toBe("awaiting_payment");
  });

  it("releases the title when the importer's bank has paid and the lender has signed", async () => {
    const a = await bank("bank-a");
    const c = await bank("bank-c");
    await approve(a);
    clock = START + LISTED_MS;

    // The lender cannot sign before the payment is confirmed.
    const early = await sign(a);
    expect(early.statusCode).toBe(409);
    expect(title(early)).toBe("The importer’s bank has not confirmed the payment");

    // The payment needs a key and a reference, and nothing else.
    const url = `/api/mode-a/${MODE_A}/confirm-payment`;
    expect((await c.call("POST", url, { paymentReference: "HAM-1" }, null)).statusCode).toBe(400);
    expect((await c.call("POST", url, {})).statusCode).toBe(400);
    expect((await c.call("POST", url, { paymentReference: "" })).statusCode).toBe(400);
    expect((await c.call("POST", url, { paymentReference: "R".repeat(65) })).statusCode).toBe(400);
    expect((await c.call("POST", url, { paymentReference: "HAM-1", amount: "1.00" })).statusCode).toBe(400);
    expect((await sales(c))[0]?.state).toBe("awaiting_payment");

    const paidAt = clock;
    const paid = await pay(c, "key-pay-0001");
    expect(paid.statusCode).toBe(200);
    expect(ModeASaleSchema.parse(paid.json())).toMatchObject({
      state: "awaiting_signatures",
      signatures: { importerBank: true, holder: false, lender: false },
      tx: { status: "built", txHash: null },
    });
    // The reference is in no answer.
    expect(paid.body).not.toContain("HAM-2026");
    expect((await c.call("GET", "/api/mode-a")).body).not.toContain("HAM-2026");
    expect((await a.call("GET", "/api/mode-a")).body).not.toContain("HAM-2026");
    expect(ModeASaleSchema.parse((await pay(c, "key-pay-0001")).json()).state).toBe("awaiting_signatures");
    expect((await pay(c)).statusCode).toBe(409);

    // The exporter signs a moment later; the lender is still to sign.
    clock = paidAt + STAND_IN_HOLDER_SIGNS_MS.release;
    expect((await sales(a))[0]).toMatchObject({
      state: "awaiting_signatures",
      signatures: { importerBank: true, holder: true, lender: false },
    });

    // The lender states both things, or its node does not sign.
    const signUrl = `/api/mode-a/${MODE_A}/sign-release`;
    expect((await a.call("POST", signUrl, STATEMENT, null)).statusCode).toBe(400);
    for (const statement of [
      { fundsReceived: true, remainderSent: false },
      { fundsReceived: false, remainderSent: true },
      { remainderSent: true },
    ])
      expect((await a.call("POST", signUrl, statement)).statusCode).toBe(400);
    expect((await a.call("POST", signUrl, { fundsReceived: true })).statusCode).toBe(400);
    expect((await a.call("POST", signUrl)).statusCode).toBe(400);
    expect((await sales(a))[0]?.signatures.lender).toBe(false);

    clock += 5_000;
    const signedAt = clock;
    const signed = await sign(a, "key-sign-0001");
    expect(signed.statusCode).toBe(200);
    expect(ModeASaleSchema.parse(signed.json())).toMatchObject({
      state: "releasing",
      signatures: { importerBank: true, holder: true, lender: true },
      tx: { status: "signed" },
    });
    expect(ModeASaleSchema.parse((await sign(a, "key-sign-0001")).json()).state).toBe("releasing");
    expect((await sign(a)).statusCode).toBe(409);
    // A release the bank has signed is not undone by a cancellation or an enforcement.
    const cancel = await a.call("POST", `/api/listings/${TERMS_SALE}/cancel`);
    expect(cancel.statusCode).toBe(409);
    expect(title(cancel)).toBe("Your bank has already signed the release of this title");

    clock = signedAt + STAND_IN_TX_MS.confirmed - 1;
    expect((await sales(c))[0]?.state).toBe("releasing");
    expect((await loan(a, TERMS_LOAN)).loan).toMatchObject({ state: "listed", claimState: "live" });

    clock = signedAt + STAND_IN_TX_MS.confirmed;
    for (const node of [a, c])
      expect((await sales(node))[0]).toMatchObject({ state: "released", tx: { status: "confirmed" } });
    expect((await loan(a, TERMS_LOAN)).loan).toMatchObject({ state: "repaid", titleState: "active" });
    // The sale is over: it is no longer among the listings.
    expect(await listing(a, TERMS_SALE)).toBeUndefined();

    // The node then releases its claim, and the shipment is free again.
    clock += 2_000;
    const detail = await loan(a, TERMS_LOAN);
    expect(detail.loan.claimState).toBe("released");
    expect(detail.timeline.slice(-4).map((event) => [event.kind, event.tx?.chain])).toEqual([
      ["listed", "cardano"],
      ["title_released", "cardano"],
      ["repaid", undefined],
      ["claim_released", "midnight"],
    ]);
    expect(await claim(a, TERMS_LOAN)).toMatchObject({ state: "released", pledgeHeld: false });
    expect(registry.claims.get("shipment-7")?.every((one) => one.releasedAt !== undefined)).toBe(true);
    const portfolio = PortfolioSchema.parse((await a.call("GET", "/api/portfolio")).json());
    expect(portfolio.items.find((one) => one.id === TERMS_LOAN)?.state).toBe("repaid");
  });

  it("lets the lender cancel after the payment was confirmed, and nothing is then signed", async () => {
    const a = await bank("bank-a");
    const c = await bank("bank-c");
    await approve(a);
    clock = START + LISTED_MS;
    expect((await pay(c)).statusCode).toBe(200);

    expect((await a.call("POST", `/api/listings/${TERMS_SALE}/cancel`)).statusCode).toBe(200);
    const refused = await sign(a);
    expect(refused.statusCode).toBe(409);
    expect(title(refused)).toBe("The listing was cancelled");
    // The sale is closed when the cancellation is on Cardano, not before.
    clock += ALONE_MS - 1;
    for (const node of [a, c]) expect((await sales(node))[0]?.state).toBe("awaiting_signatures");
    clock += 1;
    for (const node of [a, c]) expect((await sales(node))[0]?.state).toBe("cancelled");
    expect((await loan(a, TERMS_LOAN)).loan).toMatchObject({ state: "active", titleState: "pledged" });
    expect((await claim(a, TERMS_LOAN))?.state).toBe("live");
  });

  it("takes no payment for a listing that is being cancelled", async () => {
    const a = await bank("bank-a");
    const c = await bank("bank-c");
    await approve(a);
    clock = START + LISTED_MS;
    expect((await a.call("POST", `/api/listings/${TERMS_SALE}/cancel`)).statusCode).toBe(200);
    const refused = await pay(c);
    expect(refused.statusCode).toBe(409);
    expect(title(refused)).toBe("The listing was cancelled");
    expect((await sales(c))[0]).toMatchObject({ signatures: { importerBank: false }, tx: null });
  });
});

describe("the stand-in's enforcement", () => {
  const enforce = (a: Node, id: string, key?: string | null) =>
    a.call("POST", `/api/loans/${id}/enforce`, undefined, key);

  it("tells the console what time Cardano has", async () => {
    const a = await bank("bank-a");
    clock = START + 12_345;
    const detail = await loan(a, DEFAULTED);
    expect(detail.chainTime).toBe(new Date(clock).toISOString());
    expect(detail.enforcement).toBeNull();
    expect(Date.parse(detail.loan.enforceableAfter!)).toBeLessThan(clock);
  });

  it("refuses before the date agreed for the pledge, for any loan and any reason", async () => {
    const a = await bank("bank-a");
    const before = await enforce(a, SWAP_LOAN);
    expect(before.statusCode).toBe(409);
    expect(title(before)).toBe("The pledge cannot be enforced before the date agreed for it");

    // To the millisecond.
    const date = Date.parse((await loan(a, SWAP_LOAN)).loan.enforceableAfter!);
    await jumpTo(date - 1, a);
    expect((await enforce(a, SWAP_LOAN)).statusCode).toBe(409);
    expect((await loan(a, SWAP_LOAN)).enforcement).toBeNull();
    clock = date;
    expect((await enforce(a, SWAP_LOAN)).statusCode).toBe(200);
  });

  it("refuses where the bank holds no pledge", async () => {
    const a = await bank("bank-a");
    for (const id of ["ln-2612-0003", "ln-2611-0042", "ln-2601-0007"]) {
      const refused = await enforce(a, id);
      expect(refused.statusCode).toBe(409);
      expect(title(refused)).toBe("Your bank holds no pledge for this loan");
    }
    expect((await enforce(a, "ln-0000")).statusCode).toBe(404);
    expect((await enforce(a, DEFAULTED, null)).statusCode).toBe(400);
    // Another bank cannot reach the loan at all.
    expect((await enforce(await bank("bank-b"), DEFAULTED)).statusCode).toBe(404);
    expect((await loan(a, DEFAULTED)).enforcement).toBeNull();
  });

  it("moves the title of a loan in default to the bank, once, and leaves the claim to the officer", async () => {
    const a = await bank("bank-a");
    const done = await enforce(a, DEFAULTED, "key-enforce-1");
    expect(done.statusCode).toBe(200);
    expect(EnforcementSchema.parse(done.json())).toMatchObject({
      cancelTx: null,
      enforceTx: { status: "signed", signatures: [{ signer: "lender", done: true }] },
    });
    // The same action again: the same enforcement. Another: refused.
    expect(
      EnforcementSchema.parse((await enforce(a, DEFAULTED, "key-enforce-1")).json()).cancelTx,
    ).toBeNull();
    const again = await enforce(a, DEFAULTED);
    expect(again.statusCode).toBe(409);
    expect(title(again)).toBe("This pledge is already being enforced");

    // Until Cardano confirms it, the pledge and with it the claim stay as they are.
    clock = START + ALONE_MS - 1;
    expect((await loan(a, DEFAULTED)).loan).toMatchObject({ state: "active", titleState: "pledged" });
    expect((await a.call("POST", "/api/claims/cl-2610-0019/release")).statusCode).toBe(409);

    clock = START + ALONE_MS;
    const detail = await loan(a, DEFAULTED);
    expect(detail.loan).toMatchObject({ state: "enforced", titleState: "active", claimState: "live" });
    expect(detail.enforcement).toMatchObject({ cancelTx: null, enforceTx: { status: "confirmed" } });
    expect(detail.timeline.at(-1)).toMatchObject({
      kind: "enforced",
      tx: { chain: "cardano", hash: detail.enforcement?.enforceTx?.txHash },
    });
    // The claim is not released for the officer: it stays until the goods are realised.
    await jumpTo(clock + 86_400_000, a);
    expect(await claim(a, DEFAULTED)).toMatchObject({ state: "live", pledgeHeld: false });
    const released = await a.call("POST", "/api/claims/cl-2610-0019/release");
    expect(released.statusCode).toBe(200);
    expect((await claim(a, DEFAULTED))?.state).toBe("released");
    expect((await enforce(a, DEFAULTED)).statusCode).toBe(409);
  });

  it("cancels an open listing first, and enforces when the listing is gone", async () => {
    const a = await bank("bank-a");
    const c = await bank("bank-c");
    await a.call("POST", `/api/listings/${TERMS_SALE}/approve`, TERMS);
    const date = Date.parse((await loan(a, TERMS_LOAN)).loan.enforceableAfter!);

    // While a listing is on its way to Cardano the node does not start.
    await jumpTo(Date.parse((await loan(a, SWAP_LOAN)).loan.enforceableAfter!), a);
    expect(clock).toBeLessThan(date);
    await a.call("POST", `/api/listings/${SWAP}/approve`, { mode: "atomic_swap", lenderAmount: "1.00" });
    clock += LISTED_MS - 1;
    const busy = await enforce(a, SWAP_LOAN);
    expect(busy.statusCode).toBe(409);
    expect(title(busy)).toBe("A listing of this title is being confirmed. Try again in a moment.");
    expect((await loan(a, SWAP_LOAN)).enforcement).toBeNull();

    await jumpTo(date, a, c);

    expect((await loan(a, TERMS_LOAN)).loan.state).toBe("listed");
    const started = await enforce(a, TERMS_LOAN);
    expect(started.statusCode).toBe(200);
    expect(EnforcementSchema.parse(started.json())).toMatchObject({
      cancelTx: { status: "signed" },
      enforceTx: null,
    });
    expect((await listing(a, TERMS_SALE))?.state).toBe("cancelling");

    clock = date + ALONE_MS - 1;
    expect((await loan(a, TERMS_LOAN)).enforcement?.enforceTx).toBeNull();
    clock = date + ALONE_MS;
    const midway = await loan(a, TERMS_LOAN);
    expect(midway.enforcement).toMatchObject({
      cancelTx: { status: "confirmed" },
      enforceTx: { status: "signed" },
    });
    expect(midway.loan).toMatchObject({ state: "active", titleState: "pledged" });
    // The importer's bank sees the sale closed and can pay nothing on it.
    expect((await sales(c))[0]?.state).toBe("cancelled");
    expect(
      (await c.call("POST", `/api/mode-a/${MODE_A}/confirm-payment`, { paymentReference: "HAM-1" }))
        .statusCode,
    ).toBe(409);

    clock = date + 2 * ALONE_MS;
    const detail = await loan(a, TERMS_LOAN);
    expect(detail.loan).toMatchObject({ state: "enforced", titleState: "active", claimState: "live" });
    expect(detail.timeline.slice(-2).map((event) => event.kind)).toEqual(["listing_cancelled", "enforced"]);
  });

  it("does not enforce while a release the bank signed is on its way", async () => {
    const a = await bank("bank-a");
    const c = await bank("bank-c");
    await a.call("POST", `/api/listings/${TERMS_SALE}/approve`, TERMS);
    await jumpTo(Date.parse((await loan(a, TERMS_LOAN)).loan.enforceableAfter!), a, c);
    expect(
      (await c.call("POST", `/api/mode-a/${MODE_A}/confirm-payment`, { paymentReference: "HAM-1" }))
        .statusCode,
    ).toBe(200);
    expect((await a.call("POST", `/api/mode-a/${MODE_A}/sign-release`, STATEMENT)).statusCode).toBe(200);

    const refused = await enforce(a, TERMS_LOAN);
    expect(refused.statusCode).toBe(409);
    expect(title(refused)).toBe("Your bank has already signed the release of this title");
    clock += STAND_IN_HOLDER_SIGNS_MS.release + STAND_IN_TX_MS.confirmed;
    expect((await loan(a, TERMS_LOAN)).loan.state).toBe("repaid");
  });
});
