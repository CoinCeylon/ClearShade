import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { explainStop } from "@/app/(portal)/importer/offers/[id]/pay/pay-screen";
import { stageOf, SurrenderScreen } from "@/app/(portal)/importer/titles/[id]/surrender/surrender-screen";
import type { PublicDeployments } from "@/lib/chain/deployments";
import { ChainError } from "@/lib/chain/koios";
import { TxCheckError } from "@/lib/wallet/check-buy-tx";
import { ChainTitleError } from "@/lib/wallet/sign";
import { WalletError } from "@/lib/wallet/types";

import { CARRIER, listedDatum, NOW, PLEDGE, TITLE_ID, TITLE_POLICY } from "./buy-fixtures";
import { OTHER_ADDRESS, OTHER_PAYMENT_KEY, PAYMENT_KEY, TX_A } from "./fake-cip30";
import { fakeHandle, type FakeHandle } from "./fake-connector";
import { json, problem, seriousViolations, stubApi } from "./helpers";
import {
  APPROVED,
  approvedTitle,
  BILL,
  builtSurrender,
  CHAIN_TITLE,
  chainRecord,
  HELD_TITLES,
  heldTitle,
  renderWithWallet,
  REQUESTED,
  requestedTitle,
  SURRENDER_TX_ID,
  surrenderTransaction,
  walletRoutes,
} from "./importer-fixtures";
import { BURN, heldDatum, SPONSOR_ADDRESS_HEX, WALLET_UTXO } from "./surrender-fixtures";

/*
 * The importer's surrender page, with a fake wallet in place of the extension. The transactions
 * are the fixtures' own, written byte by byte, so each test can hand the page one that takes more
 * than this title and see that the wallet is never asked.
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
const ASK = `POST /v1/titles/${TITLE_ID}/surrender`;
const BUILD = `POST /v1/titles/${TITLE_ID}/surrender-transaction`;
const WITNESS = `POST /v1/transactions/${SURRENDER_TX_ID}/witnesses`;
const TX = `GET /v1/transactions/${SURRENDER_TX_ID}`;
const OTHER_TITLE = "9e".repeat(32);

/** The titles the test wallet's key holds. Asked for under any other key, the answer is none. */
const titles =
  (...items: unknown[]) =>
  ({ query }: { query: URLSearchParams }) =>
    json(200, { items: query.get("holder") === PAYMENT_KEY ? items : [] });

/** A title the carrier has approved, a platform that builds the honest Surrender, and a transaction that is signed once sent. */
const base = (more: Routes = {}) =>
  stubApi({
    ...walletRoutes(),
    [HELD_TITLES]: titles(approvedTitle()),
    [BUILD]: json(201, builtSurrender()),
    [CHAIN_TITLE]: chainRecord(heldDatum()),
    [WITNESS]: json(202, { status: "signed" }),
    [TX]: json(200, surrenderTransaction("signed")),
    ...more,
  });

function show(lace: FakeHandle = fakeHandle({ utxos: [WALLET_UTXO] }), connected = true) {
  return { lace, ...renderWithWallet(<SurrenderScreen id={TITLE_ID} />, { lace }, connected) };
}

const signButton = () => screen.findByRole("button", { name: "Sign surrender in wallet" });
const press = async () => userEvent.click(await signButton());
const keysOf = (calls: Calls) => calls.map((call) => call.key);
const sent = (calls: Calls, key: string) =>
  calls
    .filter((call) => call.key === key)
    .map((call) => ({
      url: call.key,
      body: JSON.parse(call.init!.body as string) as unknown,
      key: new Headers(call.init!.headers).get("idempotency-key"),
    }));
const region = async (name: string | RegExp) => within(await screen.findByRole("region", { name }));
/** Time for an answer that has arrived to be drawn, before a test says that something is not there. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 80));

// Only the clock's reading is fixed, at the fixtures' time: timers run as usual.
beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  chain.deployments = { network: "preprod", registry: null, title: null, deposit: null };
});
afterEach(() => vi.useRealTimers());

describe("stageOf", () => {
  it("goes from asking, through waiting for the carrier, to signing and to retired", () => {
    expect(stageOf(heldTitle() as never)).toBe("ask");
    expect(stageOf(requestedTitle() as never)).toBe("waiting");
    expect(stageOf(approvedTitle() as never)).toBe("sign");
    expect(stageOf(heldTitle({ status: "retired" }) as never)).toBe("retired");
    // A request without its details is one the carrier has not approved.
    expect(stageOf(heldTitle({ status: "surrender_requested" }) as never)).toBe("waiting");
  });

  it("lets no pledged or listed title be surrendered, whatever was asked or approved", () => {
    expect(stageOf(heldTitle({ status: "pledged", pledged: true }) as never)).toBe("not-free");
    expect(stageOf(heldTitle({ status: "listed", listed: true }) as never)).toBe("not-free");
    expect(stageOf(approvedTitle({ pledged: true }) as never)).toBe("not-free");
    expect(stageOf(requestedTitle({ listed: true }) as never)).toBe("not-free");
    // Retired is the end, even for a title whose flags were left standing.
    expect(stageOf(heldTitle({ status: "retired", pledged: true }) as never)).toBe("retired");
  });
});

describe("explainStop for a title", () => {
  it("speaks of the title, not of an offer", () => {
    const refused = explainStop(new TxCheckError("not-burned"), "Lace", "title");
    expect(refused.message).toBe(
      "It does not match the title on Cardano. The transaction does not destroy exactly this title’s token and nothing else. Nothing was signed.",
    );
    expect(refused.again).toBe("Ask for a fresh transaction");
    expect(explainStop(new ChainTitleError("not-deployed"), "Lace", "title")).toMatchObject({
      title: "The title could not be read from Cardano",
      message: expect.stringContaining("there is no title to check the transaction against") as string,
    });
    expect(explainStop(new ChainTitleError("rejected"), "Lace", "title").message).toMatch(
      /what Cardano says of it is not believed\. Nothing was signed\.$/,
    );
    expect(explainStop(new ChainError("unreachable", "down"), "Lace", "title").message).toBe(
      "Without the title on Cardano the transaction cannot be checked. Nothing was signed.",
    );
  });

  it("still speaks of the offer when a payment is stopped", () => {
    expect(explainStop(new TxCheckError("mints"), "Lace").message).toMatch(
      /^It does not match the offer on Cardano\./,
    );
    expect(explainStop(new ChainTitleError("rejected"), "Lace")).toMatchObject({
      title: "The offer could not be read from Cardano",
      message: expect.stringContaining("its listing is not believed") as string,
    });
    expect(explainStop(new ChainError("unreachable", "down"), "Lace").message).toMatch(
      /^Without the listing on Cardano/,
    );
  });
});

describe("asking the carrier", () => {
  it("shows the title and explains the steps, and asks nobody until the importer confirms", async () => {
    const { calls } = base({ [HELD_TITLES]: titles(heldTitle()) });
    const { lace, container } = show();

    const title = await region(`Bill ${BILL}`);
    expect(title.getByText(TITLE_ID)).toBeVisible();
    expect(title.getByText("Serendib Pearl, voyage 047W")).toBeVisible();
    expect(title.getByText("9 Dec 2026, 09:30 UTC")).toBeVisible();
    expect(title.getByText("Active")).toBeVisible();
    expect(title.getByRole("link", { name: "Verify this title on Cardano" })).toHaveAttribute(
      "href",
      `/verify/${TITLE_ID}`,
    );
    expect(screen.getByRole("link", { name: "Back to My titles" })).toHaveAttribute(
      "href",
      "/importer/titles",
    );
    expect(screen.getByText("Public on Cardano")).toBeVisible();

    const stage = await region("Ask the carrier to take the title back");
    expect(stage.getByText("Asking signs nothing and changes nothing on Cardano.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign surrender/ })).toBeNull();
    expect(await seriousViolations(container)).toEqual([]);

    await userEvent.click(stage.getByRole("button", { name: "Request surrender" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText("Ask the carrier to take this title back?")).toBeVisible();
    expect(dialog.getByText(new RegExp(`The carrier of bill ${BILL} is asked to approve`))).toBeVisible();
    expect(dialog.getByText(/it can then never be sold or pledged again/)).toBeVisible();
    expect(keysOf(calls)).not.toContain(ASK);

    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(keysOf(calls)).not.toContain(ASK);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(lace.handle.utxoRefs).not.toHaveBeenCalled();
  });

  it("asks the carrier once the importer confirms, and then waits for it", async () => {
    let asked = false;
    const { calls } = base({
      [HELD_TITLES]: (request) => (asked ? titles(requestedTitle()) : titles(heldTitle()))(request),
      [ASK]: () => (
        (asked = true),
        json(202, { requestId: REQUESTED.id, requestedAt: REQUESTED.requestedAt })
      ),
    });
    const { lace } = show();

    await userEvent.click(await screen.findByRole("button", { name: "Request surrender" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Request surrender" }),
    );

    const waiting = await region("Waiting for the carrier");
    expect(
      waiting.getByText(/You asked the carrier to take this title back on 10 Dec 2026, 07:00 UTC\./),
    ).toBeVisible();
    expect(
      waiting.getByText("Nothing has changed on Cardano. Your wallet still holds the title."),
    ).toBeVisible();
    expect(screen.getByText("Surrender requested")).toBeVisible();

    const [request] = sent(calls, ASK);
    expect(request?.body).toEqual({});
    expect(request?.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent(calls, ASK)).toHaveLength(1);
    // Asking is not signing: the wallet was not asked for anything, and nothing was built.
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(screen.queryByRole("button", { name: /Sign surrender|Request surrender/ })).toBeNull();
  });

  it("says why the carrier was not asked, and sends the same request again under the same key", async () => {
    let fail = true;
    const { calls } = base({
      [HELD_TITLES]: titles(heldTitle()),
      [ASK]: () =>
        fail
          ? problem(409, "conflict", { detail: "Only an active title can be surrendered." })
          : json(202, { requestId: REQUESTED.id, requestedAt: REQUESTED.requestedAt }),
    });
    show();
    const confirm = async () => {
      await userEvent.click(await screen.findByRole("button", { name: "Request surrender" }));
      await userEvent.click(
        within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Request surrender" }),
      );
    };

    await confirm();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The carrier was not asked.");
    expect(alert).toHaveTextContent("Only an active title can be surrendered.");

    fail = false;
    await confirm();
    await waitFor(() => expect(sent(calls, ASK)).toHaveLength(2));
    const [first, second] = sent(calls, ASK);
    expect(second?.key).toBe(first?.key);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});

describe("waiting for the carrier", () => {
  it("offers nothing to sign, and builds nothing", async () => {
    const { calls } = base({ [HELD_TITLES]: titles(requestedTitle()) });
    const { lace, container } = show();
    expect(await screen.findByRole("region", { name: "Waiting for the carrier" })).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(keysOf(calls)).not.toContain(TX);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(await seriousViolations(container)).toEqual([]);
  });
});

describe("signing the surrender", () => {
  it("says what the signature does, and asks nobody for anything until the button is pressed", async () => {
    const { calls } = base();
    const { lace, container } = show();

    const stage = await region("Sign the surrender");
    expect(stage.getByText(/The carrier approved on 10 Dec 2026, 07:30 UTC\./)).toBeVisible();
    expect(stage.getByText(`Bill ${BILL} is destroyed on Cardano. This cannot be undone.`)).toBeVisible();
    expect(stage.getByText("ClearShade pays the fee. Nothing leaves your wallet.")).toBeVisible();
    // No API is configured in tests, so the stand-in answers for the chain, and the page says so.
    expect(stage.getByText("Practice mode.").closest("div")).toHaveTextContent(
      "compared with the stand-in’s record of the title, not with Cardano",
    );

    expect(await signButton()).toBeEnabled();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(keysOf(calls)).not.toContain(CHAIN_TITLE);
    expect(keysOf(calls)).not.toContain(TX);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(lace.handle.utxoRefs).not.toHaveBeenCalled();
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("builds, checks, signs and sends in that order, and hands the wallet the very bytes it checked", async () => {
    const built = builtSurrender();
    const order: string[] = [];
    const { calls } = base({
      [BUILD]: () => (order.push("build"), json(201, built)),
      [CHAIN_TITLE]: () => (order.push("chain"), chainRecord(heldDatum())),
      [WITNESS]: () => (order.push("witness"), json(202, { status: "signed" })),
    });
    const { lace } = show();
    lace.handle.utxoRefs.mockImplementation(() => (order.push("holdings"), Promise.resolve([WALLET_UTXO])));
    lace.handle.signTx.mockImplementation(() => (order.push("sign"), Promise.resolve("a0")));

    await press();
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toHaveFocus();
    expect(order).toEqual(["build", "chain", "holdings", "sign", "witness"]);

    // The platform is told nothing about the wallet: the sponsor pays.
    const [build] = sent(calls, BUILD);
    expect(build?.body).toEqual({});
    expect(build?.key).toMatch(/^[0-9a-f-]{36}$/);
    // Not a byte of the transaction is changed between the check and the wallet.
    expect(lace.handle.signTx.mock.calls).toEqual([[built.unsignedTx]]);
    // What goes back is the wallet's witness set alone.
    const [witness] = sent(calls, WITNESS);
    expect(witness?.body).toEqual({ witnessSet: "a0" });
    expect(witness?.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(witness?.key).not.toBe(build?.key);

    // The form is gone: one surrender, one signature.
    expect(screen.queryByRole("button", { name: "Sign surrender in wallet" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Sign the surrender" })).toBeNull();
  });

  it("shows what the checked transaction itself does while the wallet asks", async () => {
    base();
    const { lace, container } = show();
    let answer!: (witnessSet: string) => void;
    lace.handle.signTx.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));

    await press();
    const checked = await region("Checked against the stand-in’s record, not Cardano");
    expect(checked.getByText(`Bill ${BILL}`)).toBeVisible();
    expect(
      checked.getByText("Exactly this title’s token, and no other. This cannot be undone."),
    ).toBeVisible();
    // The carrier that co-signs is the key in the title on Cardano.
    expect(checked.getByText(CARRIER)).toBeVisible();
    expect(checked.getByText("0.412345 ADA")).toBeVisible();
    expect(checked.getByText("Paid by ClearShade’s fee sponsor, not by you.")).toBeVisible();
    expect(checked.getByText("10 Dec 2026, 08:10 UTC")).toBeVisible();
    expect(checked.getByText(/^10 minutes 0 seconds left\./)).toBeVisible();
    expect(checked.getByText(/spends nothing your wallet says it holds/)).toBeVisible();
    expect(screen.getByText("The transaction passed the check. Approve it in Lace.")).toBeVisible();
    // One press, one request to the wallet.
    expect(screen.getByRole("button", { name: /Sign surrender in wallet/ })).toBeDisabled();
    expect(await seriousViolations(container)).toEqual([]);

    answer("a0");
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
  });

  it("follows the surrender to its confirmation, and then says the title is gone", async () => {
    let status = "signed";
    base({ [TX]: () => json(200, surrenderTransaction(status)) });
    show();
    await press();
    const progress = await region("Your surrender");
    expect(await progress.findByText(/signed and is being sent to Cardano/)).toBeVisible();
    expect(screen.queryByText("The title has been surrendered.")).toBeNull();

    status = "confirmed";
    expect(
      await screen.findByText("The title has been surrendered.", undefined, { timeout: 8000 }),
    ).toBeVisible();
    const done = await region("Surrendered");
    expect(done.getByText(/can never be sold or pledged again/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign surrender|fresh transaction/ })).toBeNull();
  });

  it("lets the wallet sign a fresh transaction when the signed one ran out before Cardano took it", async () => {
    let status = "signed";
    const { calls } = base({ [TX]: () => json(200, surrenderTransaction(status)) });
    const { lace } = show();
    await press();
    await region("Your surrender");
    expect(screen.queryByRole("button", { name: /Sign surrender/ })).toBeNull();

    status = "expired";
    // The title is still the wallet's: a new transaction is built and checked before the wallet is asked again.
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign surrender in wallet" }, { timeout: 8000 }),
    );
    await waitFor(() => expect(lace.handle.signTx).toHaveBeenCalledTimes(2));
    const keys = sent(calls, BUILD).map((call) => call.key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });
});

describe("a transaction that takes more than this title", () => {
  const stray = (assetName: string) => ({
    address: SPONSOR_ADDRESS_HEX,
    lovelace: 2_000_000n,
    assets: [{ policyId: TITLE_POLICY, assetName, quantity: 1n }],
  });

  it.each([
    [
      "spends an output the wallet holds",
      builtSurrender((body) => body.inputs.push(WALLET_UTXO)),
      undefined,
      "The transaction spends from this wallet. A surrender is paid for by the platform and takes nothing from you.",
    ],
    [
      "puts an output of the wallet up as collateral",
      builtSurrender((body) => (body.collateral = [WALLET_UTXO])),
      undefined,
      "The transaction spends from this wallet. A surrender is paid for by the platform and takes nothing from you.",
    ],
    [
      "burns another title",
      builtSurrender((body) => (body.mint = [{ ...BURN, assetName: OTHER_TITLE }])),
      undefined,
      "The transaction does not destroy exactly this title’s token and nothing else.",
    ],
    [
      "burns a second title beside this one",
      builtSurrender((body) => body.mint?.push({ ...BURN, assetName: OTHER_TITLE })),
      undefined,
      "The transaction does not destroy exactly this title’s token and nothing else.",
    ],
    [
      "burns nothing",
      builtSurrender((body) => delete body.mint),
      undefined,
      "The transaction does not destroy exactly this title’s token and nothing else.",
    ],
    [
      "moves another title to someone",
      builtSurrender((body) => body.outputs.push(stray(OTHER_TITLE))),
      undefined,
      "The transaction would leave a title token in one of its outputs. A surrender only destroys this title.",
    ],
    [
      "does not spend this title",
      builtSurrender((body) => (body.inputs[0] = { txHash: "ab".repeat(32), index: 0 })),
      undefined,
      "The transaction does not spend this title’s output on Cardano.",
    ],
    [
      "delegates the wallet's stake as well",
      builtSurrender((body) => (body.more = [[4, new Uint8Array([0x80])]])),
      undefined,
      "The transaction does more than destroy the title: it holds a certificate, a withdrawal, a vote or another part a surrender does not have.",
    ],
    [
      "answers a title that Cardano says another key holds",
      builtSurrender(),
      heldDatum({ holder: OTHER_PAYMENT_KEY }),
      "On Cardano, this title is held by another key than this wallet’s.",
    ],
    [
      "answers a title that Cardano says is pledged",
      builtSurrender(),
      heldDatum({ status: { kind: "Pledged", pledge: PLEDGE } }),
      "On Cardano, this title is pledged or listed. Only a free title can be surrendered.",
    ],
    [
      "answers a title that Cardano says is listed",
      builtSurrender(),
      { ...listedDatum(), holder: PAYMENT_KEY },
      "On Cardano, this title is pledged or listed. Only a free title can be surrendered.",
    ],
  ])("never reaches the wallet when it %s", async (_, built, datum, reason) => {
    const { calls } = base({ [BUILD]: json(201, built), [CHAIN_TITLE]: chainRecord(datum ?? heldDatum()) });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      `The transaction was not handed to your wallet. It does not match the title on Cardano. ${reason}`,
    );
    expect(alert).toHaveTextContent(/Nothing was signed\.$/);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
    expect(screen.queryByRole("heading", { name: "Your surrender" })).toBeNull();
    // The checked facts are those of a transaction that passed. This one did not.
    expect(screen.queryByRole("region", { name: /^Checked against/ })).toBeNull();
  });

  it("holds the transaction against what the wallet says it holds at that moment", async () => {
    const elsewhere = { txHash: TX_A, index: 7 };
    const { calls } = base({
      [BUILD]: json(
        201,
        builtSurrender((body) => body.inputs.push(elsewhere)),
      ),
    });
    const lace = fakeHandle({ utxos: [WALLET_UTXO] });
    show(lace);
    // Not the wallet's when the page opened, but the wallet's by the time it is asked.
    await signButton();
    lace.state.utxos = [WALLET_UTXO, elsewhere];
    await press();

    expect(await screen.findByRole("alert")).toHaveTextContent("The transaction spends from this wallet.");
    expect(lace.handle.utxoRefs).toHaveBeenCalledTimes(1);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
  });

  it("asks for a fresh transaction under a new key when the importer tries again", async () => {
    let tampered = true;
    const { calls } = base({
      [BUILD]: () =>
        json(201, tampered ? builtSurrender((body) => body.inputs.push(WALLET_UTXO)) : builtSurrender()),
    });
    const { lace } = show();
    await press();

    const again = await screen.findByRole("button", { name: "Ask for a fresh transaction" });
    tampered = false;
    await userEvent.click(again);
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(1);
    const keys = sent(calls, BUILD).map((call) => call.key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("does not sign a transaction whose validity has ended, and does not extend it", async () => {
    base();
    const { lace } = show();
    await signButton();
    vi.setSystemTime(NOW + 11 * 60_000);
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /It does not match the title on Cardano\..*Nothing was signed\./,
    );
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Ask for a fresh transaction" })).toBeEnabled();
  });
});

describe("when the surrender cannot go ahead", () => {
  it.each([
    ["holds no such title", problem(404, "not-found"), "Cardano holds no such title"],
    [
      "gives a record that is not a title's",
      chainRecord(undefined, { datum: "d87980" }),
      "what Cardano says of it is not believed",
    ],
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

  it("signs nothing when the wallet will not say what it holds", async () => {
    const { calls } = base();
    const { lace } = show();
    // An extension refuses with a plain object, not with an Error.
    lace.handle.utxoRefs.mockRejectedValueOnce({ code: -2, info: "the wallet is locked" });
    await press();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The wallet did not answer. Open Lace, unlock it, and try again. Nothing was signed.",
    );
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
  });

  it("says the signature was declined, sends nothing, and lets the importer try again", async () => {
    const { calls } = base();
    const { lace } = show();
    lace.handle.signTx.mockRejectedValueOnce(new WalletError("sign-refused"));
    await press();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The signature was declined. The request in Lace was declined, so nothing was signed.",
    );
    expect(keysOf(calls)).not.toContain(WITNESS);
    expect(screen.queryByRole("region", { name: /^Checked against/ })).toBeNull();

    await press();
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(2);
    expect(sent(calls, BUILD)).toHaveLength(2);
  });

  it("builds nothing when the wallet has switched to an account that does not hold the title", async () => {
    const { calls } = base();
    const { lace } = show();
    await signButton();
    lace.state.address = OTHER_ADDRESS;
    await press();

    // The page takes the new address over, and asks for that key's titles: this one is not among them.
    expect(await screen.findByRole("region", { name: "Not held by this wallet" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign surrender/ })).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("does not ask for a signature when the wallet switches address after the transaction was built", async () => {
    const lace = fakeHandle({ utxos: [WALLET_UTXO] });
    const { calls } = base({
      [BUILD]: () => {
        lace.state.address = OTHER_ADDRESS;
        return json(201, builtSurrender());
      },
    });
    show(lace);
    await press();

    expect(await screen.findByRole("region", { name: "Not held by this wallet" })).toBeVisible();
    expect(keysOf(calls)).toContain(BUILD);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
    expect(keysOf(calls)).not.toContain(WITNESS);
  });

  it("shows why the platform would not build the transaction", async () => {
    base({
      [BUILD]: problem(409, "conflict", { detail: "The carrier has not approved the surrender yet." }),
    });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The transaction could not be built");
    expect(alert).toHaveTextContent("The carrier has not approved the surrender yet.");
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it.each([
    ["is not hexadecimal", { unsignedTx: "zz" }],
    ["is missing", { unsignedTx: undefined }],
  ])("does not take an answer whose transaction %s", async (_, change) => {
    const { calls } = base({ [BUILD]: json(201, { ...builtSurrender(), ...change }) });
    const { lace } = show();
    await press();

    expect(await screen.findByRole("alert")).toHaveTextContent("The transaction could not be built");
    expect(keysOf(calls)).not.toContain(CHAIN_TITLE);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("sends the same signature again when it did not reach the platform, without asking the wallet twice", async () => {
    let down = true;
    const { calls } = base({
      [WITNESS]: () => (down ? problem(503, "service-unavailable") : json(202, { status: "signed" })),
    });
    const { lace } = show();
    await press();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your signature did not reach ClearShade.");
    // What was checked and signed stays in view.
    expect(screen.getByRole("region", { name: /^Checked against/ })).toBeVisible();

    down = false;
    await userEvent.click(within(alert).getByRole("button", { name: "Send the signature again" }));
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
    expect(lace.handle.signTx).toHaveBeenCalledTimes(1);
    const witnesses = sent(calls, WITNESS);
    expect(witnesses).toHaveLength(2);
    expect(witnesses[1]).toEqual(witnesses[0]);
  });
});

describe("a surrender the platform already knows of", () => {
  it("follows one that is signed and on its way, and offers no second signature", async () => {
    const { calls } = base({
      [HELD_TITLES]: titles(approvedTitle({ surrenderTransactionId: SURRENDER_TX_ID })),
      [TX]: json(200, surrenderTransaction("submitted")),
    });
    const { lace } = show();
    const progress = await region("Your surrender");
    expect(await progress.findByText(/Surrender/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /Sign surrender/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Sign the surrender" })).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("offers the signature for one the wallet has not signed yet, and shows no progress for it", async () => {
    const { calls } = base({
      [HELD_TITLES]: titles(approvedTitle({ surrenderTransactionId: SURRENDER_TX_ID })),
      [TX]: json(200, surrenderTransaction("built")),
    });
    show();
    expect(await signButton()).toBeEnabled();
    await waitFor(() => expect(keysOf(calls)).toContain(TX));
    await settled();
    expect(screen.queryByRole("heading", { name: "Your surrender" })).toBeNull();
    expect(await signButton()).toBeEnabled();
  });

  it("offers the signature again when the last one expired", async () => {
    base({
      [HELD_TITLES]: titles(approvedTitle({ surrenderTransactionId: SURRENDER_TX_ID })),
      [TX]: json(200, surrenderTransaction("expired")),
    });
    show();
    expect(await signButton()).toBeEnabled();
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
  });

  it("shows a surrendered title as that, with its transaction, and nothing to press", async () => {
    const { calls } = base({
      [HELD_TITLES]: titles(heldTitle({ status: "retired", surrenderTransactionId: SURRENDER_TX_ID })),
      [TX]: json(200, surrenderTransaction("confirmed")),
    });
    const { container } = show();
    const done = await region("Surrendered");
    expect(done.getByText("The title has been surrendered.")).toBeVisible();
    expect(await screen.findByRole("heading", { name: "Your surrender" })).toBeVisible();
    expect(screen.getByText("Retired")).toBeVisible();
    expect(screen.queryByRole("button", { name: /surrender|transaction/i })).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
    expect(await seriousViolations(container)).toEqual([]);
  });
});

describe("a title that is surrendered", () => {
  it("says so even when the platform names no transaction for it", async () => {
    const { calls } = base({ [HELD_TITLES]: titles(heldTitle({ status: "retired" })) });
    show();
    const done = await region("Surrendered");
    expect(done.getByText("The title has been surrendered.")).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Your surrender" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(keysOf(calls)).not.toContain(TX);
  });
});

describe("a title that cannot be surrendered here", () => {
  it.each([
    ["pledged", { status: "pledged", pledged: true }, /This title is pledged\./],
    ["listed", { status: "listed", listed: true }, /This title is listed for sale\./],
    [
      "approved but pledged since",
      { status: "surrender_requested", surrenderRequest: APPROVED, pledged: true },
      /This title is pledged\./,
    ],
  ])("gives nothing to press for a title that is %s", async (_, change, words) => {
    const { calls } = base({ [HELD_TITLES]: titles(heldTitle(change)) });
    show();
    const stage = await region("Cannot be surrendered now");
    expect(stage.getByText(words)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
    expect(keysOf(calls)).not.toContain(BUILD);
  });

  it("says so when the connected wallet's key does not hold the title, and asks for titles by that key", async () => {
    const asked: (string | null)[] = [];
    base({
      [HELD_TITLES]: (request) => {
        asked.push(request.query.get("holder"));
        return titles(heldTitle({ id: OTHER_TITLE }))(request);
      },
    });
    show();
    const missing = await region("Not held by this wallet");
    expect(missing.getByRole("link", { name: "My titles" })).toHaveAttribute("href", "/importer/titles");
    expect(screen.queryByRole("button")).toBeNull();
    expect(asked).toEqual([PAYMENT_KEY]);
  });

  it("asks for nothing without a wallet, and sends the importer to connect one", async () => {
    const { calls } = base();
    show(fakeHandle(), false);
    expect(await screen.findByText("Connect your wallet first")).toBeVisible();
    expect(screen.getByRole("link", { name: "Go to Wallet" })).toHaveAttribute("href", "/importer");
    expect(keysOf(calls)).not.toContain(HELD_TITLES);
  });

  it("says so when the titles cannot be loaded, and offers to try again", async () => {
    let down = true;
    base({
      [HELD_TITLES]: (request) =>
        down ? problem(503, "service-unavailable") : titles(approvedTitle())(request),
    });
    show();
    expect(await screen.findByText("The title could not be loaded")).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(await signButton()).toBeEnabled();
  });
});
