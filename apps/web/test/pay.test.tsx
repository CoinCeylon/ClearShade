import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { explainStop, payBlock, PayScreen } from "@/app/(portal)/importer/offers/[id]/pay/pay-screen";
import { OfferSchema } from "@/lib/api/offers";
import { ApiError, NetworkError, problemFromStatus } from "@/lib/api/problem";
import type { PublicDeployments } from "@/lib/chain/deployments";
import { ChainError } from "@/lib/chain/koios";
import { TxCheckError } from "@/lib/wallet/check-buy-tx";
import { ChainTitleError } from "@/lib/wallet/sign";
import { WalletError } from "@/lib/wallet/types";

import {
  AT,
  DEPOSIT,
  EXPIRES_AT,
  LENDER,
  LENDER_AMOUNT,
  lenderOutput,
  listedDatum,
  listedFor,
  NOW,
  PRICE,
  SELLER,
  sellerOutput,
  TITLE_ID,
} from "./buy-fixtures";
import { OTHER_ADDRESS, OTHER_PAYMENT_KEY, PAYMENT_KEY, TEST_ADDRESS } from "./fake-cip30";
import { fakeHandle, type FakeHandle } from "./fake-connector";
import { json, problem, seriousViolations, stubApi } from "./helpers";
import {
  bankOffer,
  BILL,
  builtBuy,
  BUY_TX_ID,
  buyTransaction,
  CHAIN_TITLE,
  chainRecord,
  offer,
  OFFER_ID,
  renderWithWallet,
  walletRoutes,
} from "./importer-fixtures";

/*
 * The importer's pay page, with a fake wallet in place of the extension. The transactions are the
 * fixtures' own, written byte by byte, so each test can hand the page one that pays wrongly and see
 * that the wallet is never asked.
 */

const chain = vi.hoisted((): { deployments: PublicDeployments } => ({
  deployments: { network: "preprod", registry: null, title: null, deposit: null },
}));
vi.mock("@/lib/chain/deployments", () => ({
  get deployments() {
    return chain.deployments;
  },
}));

type Routes = Parameters<typeof stubApi>[0];
type Calls = ReturnType<typeof stubApi>["calls"];
const OFFER = `GET /v1/listings/${OFFER_ID}`;
const BUILD = `POST /v1/listings/${OFFER_ID}/buy-transaction`;
const WITNESS = `POST /v1/transactions/${BUY_TX_ID}/witnesses`;
const TX = `GET /v1/transactions/${BUY_TX_ID}`;
const TUSD = `${DEPOSIT.policyId}${DEPOSIT.assetName}`;

/** An open offer, a platform that builds the honest Buy, and a transaction that is signed once sent. */
const base = (more: Routes = {}) =>
  stubApi({
    ...walletRoutes(),
    [OFFER]: json(200, offer()),
    [BUILD]: json(201, builtBuy()),
    [CHAIN_TITLE]: chainRecord(),
    [WITNESS]: json(202, { status: "signed" }),
    [TX]: json(200, buyTransaction("signed")),
    ...more,
  });

function show(lace: FakeHandle = fakeHandle(), connected = true) {
  return { lace, ...renderWithWallet(<PayScreen id={OFFER_ID} />, { lace }, connected) };
}

const signButton = () => screen.findByRole("button", { name: "Sign in wallet" });
const press = async () => userEvent.click(await signButton());
const keysOf = (calls: Calls) => calls.map((call) => call.key);
const sent = (calls: Calls, key: string) =>
  calls
    .filter((call) => call.key === key)
    .map((call) => ({
      body: JSON.parse(call.init!.body as string) as unknown,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));
const panel = (name: string) => within(screen.getByRole("region", { name }));

// Only the clock's reading is fixed, at the fixtures' time: timers run as usual.
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  chain.deployments = { network: "preprod", registry: null, title: null, deposit: null };
});
afterEach(() => vi.useRealTimers());

describe("payBlock", () => {
  const parsed = (change: Record<string, unknown> = {}) => OfferSchema.parse(offer(change));

  it("lets the wallet the offer is addressed to pay while the offer is open", () => {
    expect(payBlock(parsed(), PAYMENT_KEY, NOW)).toBeNull();
    // A paid offer is not blocked either: its page shows the payment.
    expect(payBlock(parsed({ status: "sold" }), OTHER_PAYMENT_KEY, NOW)).toBeNull();
  });

  it.each([
    [
      "a sale the banks settle",
      OfferSchema.parse(bankOffer()),
      PAYMENT_KEY,
      NOW,
      /settled through your bank/,
    ],
    ["another wallet's offer", parsed(), OTHER_PAYMENT_KEY, NOW, /addressed to another key/],
    ["a withdrawn offer", parsed({ status: "cancelled" }), PAYMENT_KEY, NOW, /withdrawn/],
    ["an expired offer", parsed({ status: "expired" }), PAYMENT_KEY, NOW, /has run out/],
    ["an offer whose time has just passed", parsed(), PAYMENT_KEY, EXPIRES_AT, /has run out/],
    ["a status it does not know", parsed({ status: "frozen" }), PAYMENT_KEY, NOW, /not open/],
  ])("blocks %s", (_, blocked, key, now, words) => {
    expect(payBlock(blocked, key, now)).toMatch(words);
  });
});

describe("explainStop", () => {
  it("says a refused transaction never reached the wallet, and why", () => {
    const stop = explainStop(new TxCheckError("seller-payment"), "Lace");
    expect(stop.title).toBe("The transaction was not handed to your wallet");
    expect(stop.message).toBe(
      "It does not match the offer on Cardano. The payment to the seller is not the price less the lender’s amount. Nothing was signed.",
    );
    expect(stop.again).toBe("Ask for a fresh transaction");
  });

  it.each([
    ["not-deployed", /not deployed on Cardano Preprod yet/],
    ["not-found", /Cardano holds no such title/],
    ["rejected", /not held on Cardano in the way a title is held/],
  ] as const)("says what is wrong when the title's state on Cardano is %s", (state, words) => {
    const stop = explainStop(new ChainTitleError(state), "Lace");
    expect(stop.title).toBe("The offer could not be read from Cardano");
    expect(stop.message).toMatch(words);
    expect(stop.message).toMatch(/Nothing was signed\.$/);
    // Asking again changes nothing about what Cardano holds.
    expect(stop.again).toBeUndefined();
  });

  it("says nothing can be checked when Cardano does not answer", () => {
    const stop = explainStop(new ChainError("unreachable", "down"), "Lace");
    expect(stop).toMatchObject({ title: "Cardano could not be read", again: "Try again" });
    expect(stop.message).toMatch(/cannot be checked\. Nothing was signed\.$/);
  });

  it("says that nothing was signed exactly once, whatever the wallet's own message says", () => {
    for (const code of ["sign-refused", "address-changed", "failed", "mainnet-refused"] as const) {
      const { message } = explainStop(new WalletError(code), "Lace");
      expect(message.match(/nothing was signed/gi)).toHaveLength(1);
    }
    expect(explainStop(new WalletError("sign-refused"), "Lace").again).toBe("Try again");
    expect(explainStop(new WalletError("address-changed"), "Lace").again).toBeUndefined();
  });

  it("passes on what the platform said when it would not build the transaction", () => {
    const conflict = new ApiError({ ...problemFromStatus(409), detail: "The offer is not open." });
    expect(explainStop(conflict, "Lace")).toMatchObject({
      title: "The transaction could not be built",
      detail: "The offer is not open.",
    });
    expect(explainStop(new NetworkError(), "Lace").again).toBe("Try again");
    expect(explainStop(new Error("anything"), "Lace").again).toBeUndefined();
  });
});

describe("paying for an offer", () => {
  it("shows what the offer says it pays, and asks nobody for anything until the button is pressed", async () => {
    const { calls } = base();
    const { lace, container } = show();

    const what = within(await screen.findByRole("region", { name: "What you sign" }));
    expect(what.getByText("35,000 tUSD-D").closest("li")).toHaveTextContent(
      "35,000 tUSD-D to the lender (one-time key)",
    );
    expect(what.getByText("15,000 tUSD-D").closest("li")).toHaveTextContent("15,000 tUSD-D to the seller");
    expect(what.getByText(`Bill ${BILL} to you`)).toBeVisible();
    expect(what.getByText(/These are the platform’s figures/)).toBeVisible();
    // No API is configured in tests, so the stand-in answers for the chain, and the page says so.
    expect(what.getByText("Practice mode.").closest("div")).toHaveTextContent(
      "compared with the stand-in’s record of the title, not with Cardano",
    );
    expect(panel(`Bill ${BILL}`).getByText("Public on Cardano")).toBeVisible();
    expect(screen.getByRole("link", { name: "Back to Offers" })).toHaveAttribute("href", "/importer/offers");

    expect(await signButton()).toBeEnabled();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(keysOf(calls)).not.toContain(CHAIN_TITLE);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("builds, checks, signs and sends in that order, and hands the wallet the very bytes it checked", async () => {
    const built = builtBuy();
    const order: string[] = [];
    const { calls } = base({
      [BUILD]: () => (order.push("build"), json(201, built)),
      [CHAIN_TITLE]: () => (order.push("chain"), chainRecord()),
      [WITNESS]: () => (order.push("witness"), json(202, { status: "signed" })),
    });
    const { lace } = show();
    lace.handle.signTx.mockImplementation(() => (order.push("sign"), Promise.resolve("a0")));

    await press();
    expect(await screen.findByRole("heading", { name: "Your payment" })).toHaveFocus();
    expect(order).toEqual(["build", "chain", "sign", "witness"]);

    // The platform is told the wallet's public addresses, and nothing else.
    const [build] = sent(calls, BUILD);
    expect(build?.body).toEqual({ changeAddress: TEST_ADDRESS, usedAddresses: [TEST_ADDRESS] });
    expect(build?.key).toMatch(/^[0-9a-f-]{36}$/);
    // Not a byte of the transaction is changed between the check and the wallet.
    expect(lace.handle.signTx.mock.calls).toEqual([[built.unsignedTx]]);
    // What goes back is the wallet's witness set alone.
    const [witness] = sent(calls, WITNESS);
    expect(witness?.body).toEqual({ witnessSet: "a0" });
    expect(witness?.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(witness?.key).not.toBe(build?.key);

    // The form is gone: one payment, one signature.
    expect(screen.queryByRole("button", { name: "Sign in wallet" })).toBeNull();
    expect(screen.queryByRole("region", { name: "What you sign" })).toBeNull();
  });

  it("shows what the checked transaction itself pays while the wallet asks", async () => {
    base();
    const { lace, container } = show();
    let answer!: (witnessSet: string) => void;
    lace.handle.signTx.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));

    await press();
    const checked = within(
      await screen.findByRole("region", { name: "Checked against the stand-in’s record, not Cardano" }),
    );
    expect(checked.getByText("35,000 tUSD-D")).toBeVisible();
    // The lender is a key used once: shown as that, and by no name.
    expect(checked.getByText("To the lender (one-time key)")).toBeVisible();
    expect(checked.getByText(LENDER)).toBeVisible();
    expect(checked.getByText("15,000 tUSD-D")).toBeVisible();
    expect(checked.getByText(SELLER)).toBeVisible();
    expect(checked.getByText(`Bill ${BILL}`)).toBeVisible();
    expect(checked.getByText("0.412345 ADA")).toBeVisible();
    expect(checked.getByText(/5\.30 ADA more travels with the payments and the title/)).toBeVisible();
    expect(checked.getByText(/Up to 0\.62 ADA of collateral is taken only if/)).toBeVisible();
    expect(checked.getByText("10 Dec 2026, 08:10 UTC")).toBeVisible();
    expect(checked.getByText(/^10 minutes 0 seconds left\./)).toBeVisible();
    expect(
      checked.getByText(/Every other output of the transaction returns to your own wallet/),
    ).toBeVisible();
    expect(screen.getByText(/passed the check\. Approve it in Lace/)).toBeVisible();
    // One press, one request to the wallet.
    expect(screen.getByRole("button", { name: /Sign in wallet/ })).toBeDisabled();
    expect(await seriousViolations(container)).toEqual([]);

    answer("a0");
    expect(await screen.findByRole("heading", { name: "Your payment" })).toBeVisible();
  });

  it("follows the payment to its confirmation, and then says the title is the wallet's", async () => {
    let status = "signed";
    base({ [TX]: () => json(200, buyTransaction(status)) });
    show();
    await press();
    const payment = within(await screen.findByRole("region", { name: "Your payment" }));
    expect(await payment.findByText(/signed and is being sent to Cardano/)).toBeVisible();
    expect(payment.queryByText("The title is yours.")).toBeNull();

    status = "confirmed";
    expect(await payment.findByText("The title is yours.", undefined, { timeout: 8000 })).toBeVisible();
    expect(payment.getByRole("link", { name: "My titles" })).toHaveAttribute("href", "/importer/titles");
    expect(payment.getByRole("link", { name: "Verify this title on Cardano" })).toHaveAttribute(
      "href",
      `/verify/${TITLE_ID}`,
    );
    expect(screen.queryByRole("button", { name: /Sign in wallet|fresh transaction/ })).toBeNull();
  });
});

describe("a transaction that does not match the offer on Cardano", () => {
  const stranger = `60${"99".repeat(28)}`;

  it.each([
    [
      "pays the seller less than the price less the lender's part",
      builtBuy((body) => (body.outputs[AT.seller] = sellerOutput(PRICE - LENDER_AMOUNT - 1))),
      undefined,
      "The payment to the seller is not the price less the lender’s amount.",
    ],
    [
      "pays the lender more than the listing says",
      builtBuy((body) => (body.outputs[AT.lender] = lenderOutput(LENDER_AMOUNT + 5000))),
      undefined,
      "The payment to the lender (one-time key) is not the amount in the listing on Cardano.",
    ],
    [
      "pays an address that is nobody's in this trade",
      builtBuy((body) => body.outputs.push({ address: stranger, lovelace: 90_000_000n })),
      undefined,
      "The transaction pays an address that is neither the lender’s, the seller’s nor one of this wallet’s.",
    ],
    [
      "sends the wallet's change to a stranger",
      builtBuy((body) => (body.outputs[AT.change] = { ...body.outputs[AT.change]!, address: stranger })),
      undefined,
      "The transaction pays an address that is neither the lender’s, the seller’s nor one of this wallet’s.",
    ],
    [
      "mints tokens",
      builtBuy((body) => (body.mint = [{ ...DEPOSIT, quantity: 1n }])),
      undefined,
      "The transaction makes or destroys tokens. A purchase does neither.",
    ],
    [
      "does not spend the listed title",
      builtBuy((body) => (body.inputs[0] = { txHash: "ab".repeat(32), index: 0 })),
      undefined,
      "The transaction does not spend the title this offer is for.",
    ],
    [
      "is honest about a price the listing on Cardano does not have",
      builtBuy(),
      listedFor(PRICE + 10_000, LENDER_AMOUNT),
      "The payment to the seller is not the price less the lender’s amount.",
    ],
    [
      "answers a listing that Cardano addresses to another key",
      builtBuy(),
      listedDatum({
        status: {
          kind: "Listed",
          pledge: null,
          terms: {
            buyer: OTHER_PAYMENT_KEY,
            expiresAt: EXPIRES_AT,
            settlement: { kind: "AtomicSwap", price: PRICE, lenderAmount: 0 },
          },
        },
      }),
      "On Cardano, this title is offered to another key than this wallet’s.",
    ],
    [
      "answers a title that Cardano no longer lists",
      builtBuy(),
      listedDatum({ status: { kind: "Active" } }),
      "On Cardano, this title is not offered for a payment in tUSD-D.",
    ],
  ])("never reaches the wallet when it %s", async (_, built, datum, reason) => {
    const { calls } = base({ [BUILD]: json(201, built), [CHAIN_TITLE]: chainRecord(datum) });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `The transaction was not handed to your wallet. It does not match the offer on Cardano. ${reason} Nothing was signed.`,
    );
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
    expect(screen.queryByRole("heading", { name: "Your payment" })).toBeNull();
    // The checked figures are those of a transaction that passed. This one did not.
    expect(screen.queryByRole("region", { name: /^Checked against/ })).toBeNull();
  });

  it("asks for a fresh transaction under a new key when the importer tries again", async () => {
    let tampered = true;
    const { calls } = base({
      [BUILD]: () =>
        json(201, tampered ? builtBuy((body) => (body.outputs[AT.seller] = sellerOutput(1))) : builtBuy()),
    });
    const { lace } = show();
    await press();

    const again = await screen.findByRole("button", { name: "Ask for a fresh transaction" });
    tampered = false;
    await userEvent.click(again);
    expect(await screen.findByRole("heading", { name: "Your payment" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(1);
    const keys = sent(calls, BUILD).map((call) => call.key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    ["is not hexadecimal", { unsignedTx: "zz" }],
    ["is missing", { unsignedTx: undefined }],
    ["is too long to be a purchase", { unsignedTx: "00".repeat(32_001) }],
  ])("does not take an answer whose transaction %s", async (_, change) => {
    const { calls } = base({ [BUILD]: json(201, { ...builtBuy(), ...change }) });
    const { lace } = show();
    await press();

    expect(await screen.findByRole("alert")).toHaveTextContent("The transaction could not be built");
    expect(keysOf(calls)).not.toContain(CHAIN_TITLE);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("does not hand the wallet bytes that are not a transaction", async () => {
    base({ [BUILD]: json(201, { ...builtBuy(), unsignedTx: "a0" }) });
    const { lace } = show();
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The transaction could not be read in full, so it could not be checked.",
    );
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });
});

describe("when the offer cannot be read from Cardano", () => {
  it.each([
    ["holds no such title", problem(404, "not-found"), "Cardano holds no such title"],
    [
      "gives a record that is not a title's",
      chainRecord(undefined, { datum: "d87980" }),
      "its listing is not believed",
    ],
    ["gives a record in another shape", json(200, { utxo: "none" }), "its listing is not believed"],
    ["does not answer", problem(503, "service-unavailable"), "Cardano could not be read"],
  ])("signs nothing when the chain %s", async (_, answer, words) => {
    const { calls } = base({ [CHAIN_TITLE]: answer });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(words);
    expect(alert).toHaveTextContent("Nothing was signed.");
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
    expect(await signButton()).toBeEnabled();
  });
});

describe("when the wallet does not sign", () => {
  it("says the signature was declined, sends nothing, and lets the importer try again", async () => {
    const { calls } = base();
    const { lace } = show();
    lace.handle.signTx.mockRejectedValueOnce(new WalletError("sign-refused"));
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The signature was declined. The request in Lace was declined, so nothing was signed.",
    );
    expect(keysOf(calls)).not.toContain(WITNESS);
    expect(screen.queryByRole("region", { name: /^Checked against/ })).toBeNull();

    await press();
    expect(await screen.findByRole("heading", { name: "Your payment" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(2);
    expect(sent(calls, BUILD)).toHaveLength(2);
  });

  it("builds nothing when the wallet has switched address since the page read it", async () => {
    const { calls } = base();
    const { lace } = show();
    await signButton();
    lace.state.address = OTHER_ADDRESS;
    await press();

    // The page takes the new address over, and the offer is not that key's.
    const nothing = within(await screen.findByRole("region", { name: "Nothing to sign" }));
    expect(nothing.getByText(/addressed to another key than the connected wallet’s/)).toBeVisible();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Sign in wallet" })).toBeNull();
  });

  it("does not ask for a signature when the wallet switches address after the transaction was built", async () => {
    const lace = fakeHandle();
    const { calls } = base({
      [BUILD]: () => {
        lace.state.address = OTHER_ADDRESS;
        return json(201, builtBuy());
      },
    });
    show(lace);
    await press();

    expect(await screen.findByRole("region", { name: "Nothing to sign" })).toBeVisible();
    expect(keysOf(calls)).toContain(BUILD);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
  });

  it("says so when the wallet is locked, and signs nothing", async () => {
    const { calls } = base();
    const { lace } = show();
    await signButton();
    lace.state.locked = true;
    await press();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /The wallet did not answer.*Nothing was signed\./,
    );
    expect(keysOf(calls)).not.toContain(BUILD);
  });
});

describe("when the platform will not build or take the payment", () => {
  it("shows why the transaction was not built", async () => {
    base({
      [BUILD]: problem(409, "conflict", { detail: "A payment for this offer is already on its way." }),
    });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The transaction could not be built");
    expect(alert).toHaveTextContent("A payment for this offer is already on its way.");
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("sends the same signature again, under the same key, without asking the wallet twice", async () => {
    let down = true;
    const { calls } = base({
      [WITNESS]: () => (down ? problem(503, "service-unavailable") : json(202, { status: "signed" })),
    });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your signature did not reach ClearShade");
    // The checked figures stay: the signature is for that transaction.
    expect(screen.getByRole("region", { name: /^Checked against/ })).toBeVisible();

    down = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Send the signature again" }));
    expect(await screen.findByRole("heading", { name: "Your payment" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(1);
    const witnesses = sent(calls, WITNESS);
    expect(witnesses).toHaveLength(2);
    expect(witnesses[0]).toEqual(witnesses[1]);
  });

  it("offers a fresh transaction when the platform says the signed one has expired", async () => {
    const { calls } = base({
      [WITNESS]: problem(409, "conflict", { detail: "The transaction's validity has ended." }),
    });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The transaction's validity has ended.");
    await userEvent.click(within(alert).getByRole("button", { name: "Ask for a fresh transaction" }));
    // Back to the start: nothing is extended, a new transaction is asked for with the next press.
    expect(await signButton()).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sent(calls, BUILD)).toHaveLength(1);
    expect(lace.handle.signTx).toHaveBeenCalledTimes(1);
  });

  it("shows the node's own words when Cardano refuses the payment, and offers a fresh transaction", async () => {
    const failed = buyTransaction("failed", {
      error: { title: "The node refused the transaction.", nodeMessage: "ValueNotConservedUTxO" },
    });
    base({ [TX]: json(200, failed) });
    show();
    await press();

    const payment = within(await screen.findByRole("region", { name: "Your payment" }));
    expect(await payment.findByText(/ValueNotConservedUTxO/)).toBeVisible();
    expect(payment.queryByText("The title is yours.")).toBeNull();
    await userEvent.click(await payment.findByRole("button", { name: "Ask for a fresh transaction" }));
    expect(await signButton()).toBeEnabled();
  });

  it("says a payment that was not sent in time has expired, and offers a fresh transaction", async () => {
    base({ [TX]: json(200, buyTransaction("expired")) });
    show();
    await press();
    const payment = within(await screen.findByRole("region", { name: "Your payment" }));
    expect(await payment.findByRole("button", { name: "Ask for a fresh transaction" })).toBeVisible();
    expect(payment.queryByText("The title is yours.")).toBeNull();
  });
});

describe("the wallet's balance", () => {
  const withTusd = (quantity: string) =>
    fakeHandle({
      assets: [
        { unit: "lovelace", quantity: "200000000" },
        { unit: TUSD, quantity },
      ],
    });

  it("does not let a wallet with too little tUSD-D start, and says how much it holds", async () => {
    chain.deployments = { ...chain.deployments, deposit: DEPOSIT };
    const { calls } = base();
    show(withTusd("49999"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This wallet does not hold enough tUSD-D. It holds 49,999 tUSD-D; the price is 50,000 tUSD-D.",
    );
    expect(within(alert).getByRole("link", { name: "Get test tUSD-D on the Wallet page" })).toHaveAttribute(
      "href",
      "/importer",
    );
    expect(await signButton()).toBeDisabled();
    expect(keysOf(calls)).not.toContain(BUILD);
  });

  it("lets a wallet that holds exactly the price pay", async () => {
    chain.deployments = { ...chain.deployments, deposit: DEPOSIT };
    base();
    show(withTusd("50000"));
    // The balance is in once the page states it. Only then does an enabled button mean anything.
    expect(await screen.findByText("50,000 tUSD-D", { selector: "p > span" })).toBeVisible();
    expect(await signButton()).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not count a token of the same name under another policy", async () => {
    chain.deployments = { ...chain.deployments, deposit: DEPOSIT };
    base();
    show(
      fakeHandle({
        assets: [
          { unit: "lovelace", quantity: "200000000" },
          { unit: `${"77".repeat(28)}${DEPOSIT.assetName}`, quantity: "90000" },
        ],
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("It holds 0 tUSD-D");
  });
});

describe("an offer that is not to be paid here", () => {
  it("asks for a wallet first", async () => {
    const { calls } = base();
    show(fakeHandle(), false);
    expect(await screen.findByRole("heading", { name: "Connect your wallet first" })).toBeVisible();
    expect(keysOf(calls)).not.toContain(OFFER);
  });

  it("says there is no such offer", async () => {
    base({ [OFFER]: problem(404, "not-found") });
    show();
    expect(await screen.findByRole("heading", { name: "No such offer" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Your offers" })).toHaveAttribute("href", "/importer/offers");
  });

  it("says the offer could not be loaded, and tries again when asked", async () => {
    let fail = true;
    base({ [OFFER]: () => (fail ? problem(503, "service-unavailable") : json(200, offer())) });
    show();
    expect(await screen.findByRole("heading", { name: "The offer could not be loaded" })).toBeVisible();
    fail = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await signButton()).toBeVisible();
  });

  it.each([
    ["a sale the banks settle", bankOffer({ id: OFFER_ID }), /settled through your bank/],
    ["an offer to another key", offer({ buyer: { keyHash: OTHER_PAYMENT_KEY } }), /addressed to another key/],
    ["an expired offer", offer({ status: "expired" }), /has run out/],
    ["a withdrawn offer", offer({ status: "cancelled" }), /withdrawn/],
  ])("has nothing to sign for %s", async (_, shown, words) => {
    const { calls } = base({ [OFFER]: json(200, shown) });
    show();
    const nothing = within(await screen.findByRole("region", { name: "Nothing to sign" }));
    expect(nothing.getByText(words)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign in wallet/ })).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
  });

  it("shows a paid offer with its payment, and no way to pay twice", async () => {
    base({
      [OFFER]: json(200, offer({ status: "sold", buyTransactionId: BUY_TX_ID })),
      [TX]: json(200, buyTransaction("confirmed")),
    });
    show();
    const payment = within(await screen.findByRole("region", { name: "Your payment" }));
    expect(await payment.findByText("The title is yours.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign in wallet/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "What you sign" })).toBeNull();
  });

  it("has nothing to sign for an offer that is paid, even when the platform names no payment", async () => {
    const { calls } = base({ [OFFER]: json(200, offer({ status: "sold" })) });
    show();
    const paid = within(await screen.findByRole("region", { name: "Already paid" }));
    expect(paid.getByRole("link", { name: "My titles" })).toHaveAttribute("href", "/importer/titles");
    expect(screen.queryByRole("button", { name: /Sign in wallet/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "What you sign" })).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
  });

  it("shows a payment that is on its way, found again after a reload, and no second button", async () => {
    base({
      [OFFER]: json(200, offer({ buyTransactionId: BUY_TX_ID })),
      [TX]: json(200, buyTransaction("submitted", { confirmations: { have: 1, need: 3 } })),
    });
    show();
    expect(await screen.findByRole("region", { name: "Your payment" })).toBeVisible();
    await waitFor(() => expect(screen.queryByRole("region", { name: "What you sign" })).toBeNull());
    expect(screen.queryByRole("button", { name: /Sign in wallet/ })).toBeNull();
  });

  it("treats a transaction the wallet never signed as no payment at all", async () => {
    const { calls } = base({
      [OFFER]: json(200, offer({ buyTransactionId: BUY_TX_ID })),
      [TX]: json(200, buyTransaction("built")),
    });
    show();
    expect(await signButton()).toBeEnabled();
    await waitFor(() => expect(keysOf(calls)).toContain(TX));
    expect(screen.queryByRole("region", { name: "Your payment" })).toBeNull();
  });

  it("lets the importer pay again after an earlier payment failed", async () => {
    base({
      [OFFER]: json(200, offer({ buyTransactionId: BUY_TX_ID })),
      [TX]: json(200, buyTransaction("failed", { error: { title: "The node refused the transaction." } })),
    });
    show();
    expect(await screen.findByRole("region", { name: "Your payment" })).toBeVisible();
    expect(await signButton()).toBeEnabled();
  });
});
