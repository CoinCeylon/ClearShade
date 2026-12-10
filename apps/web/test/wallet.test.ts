import { describe, expect, it } from "vitest";

import { getLinkedWallet, linkMessage } from "@/lib/api/wallet";
import { MAX_TX_HASHES } from "@/lib/chain/relay";
import { balanceOf } from "@/lib/wallet/balance";
import {
  assertOnPreprod,
  assertSameAddress,
  connectWallet,
  PREPROD_CHECK_HASHES,
  readIdentity,
} from "@/lib/wallet/connect";
import { linkConnectedWallet } from "@/lib/wallet/link";
import { explainWalletError } from "@/lib/wallet/messages";
import { WalletError, type WalletErrorCode } from "@/lib/wallet/types";
import { formatAda, formatTusd } from "@/lib/format";

import {
  ENTERPRISE_ADDRESS,
  MAINNET_ADDRESS,
  OTHER_ADDRESS,
  PAYMENT_KEY,
  SCRIPT_ADDRESS,
  TEST_ADDRESS,
  TX_A,
  TX_B,
} from "./fake-cip30";
import { fakeConnector, fakeHandle, knownTx } from "./fake-connector";
import { json, problem, stubApi } from "./helpers";

/* The rules a wallet must pass before the importer's pages use it, and the link to the organisation. */

const TX_INFO = "POST /api/chain/tx_info";
const ORGANISATION = "5e7e0d1b-0003-4000-8000-000000000003";
const NONCE = "0123456789abcdef0123456789abcdef";

const code = (error: unknown) => (error instanceof WalletError ? error.code : error);
const failure = (promise: Promise<unknown>) => promise.then(() => "no error", code);

/** The hashes the relay was asked about, call by call. */
const asked = (calls: { key: string; init: RequestInit | undefined }[]) =>
  calls
    .filter((call) => call.key === TX_INFO)
    .map((call) => (JSON.parse(call.init?.body as string) as { _tx_hashes: string[] })._tx_hashes);

describe("connecting a wallet", () => {
  it("connects a Preprod wallet: its address, its key hash and the wallet's name", async () => {
    const lace = fakeHandle();
    const { connector, enable } = fakeConnector({ lace });
    const { calls } = stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });

    const connection = await connectWallet(connector, "lace");

    expect(connection).toMatchObject({
      walletId: "lace",
      changeAddress: TEST_ADDRESS,
      usedAddresses: [TEST_ADDRESS],
      keyHash: PAYMENT_KEY,
    });
    expect(connection.handle).toBe(lace.handle);
    expect(enable).toHaveBeenCalledExactlyOnceWith("lace");
    expect(asked(calls)).toEqual([[TX_A]]);
  });

  it("accepts an address with no stake part", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle({ address: ENTERPRISE_ADDRESS }) });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    expect((await connectWallet(connector, "lace")).keyHash).toBe(PAYMENT_KEY);
  });

  it("passes on the user's refusal, and asks the chain nothing", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle({ enableError: new WalletError("refused") }) });
    const { calls } = stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("refused");
    expect(calls).toEqual([]);
  });

  it("says failed for a wallet that is not there, or that throws something of its own", async () => {
    const { connector, enable } = fakeConnector({});
    stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("failed");
    enable.mockRejectedValueOnce(new TypeError("extension context invalidated"));
    expect(await failure(connectWallet(connector, "lace"))).toBe("failed");
  });

  it("refuses a mainnet wallet before it reads anything else", async () => {
    const lace = fakeHandle({ networkId: 1, address: MAINNET_ADDRESS });
    const { connector } = fakeConnector({ lace });
    const { calls } = stubApi({});

    expect(await failure(connectWallet(connector, "lace"))).toBe("mainnet-refused");
    expect(lace.handle.changeAddress).not.toHaveBeenCalled();
    expect(lace.handle.balance).not.toHaveBeenCalled();
    expect(lace.handle.utxoTxHashes).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([2, -1, 1.5, Number.NaN])(
    "refuses network number %s: only 0 is a test network",
    async (networkId) => {
      const { connector } = fakeConnector({ lace: fakeHandle({ networkId }) });
      stubApi({});
      expect(await failure(connectWallet(connector, "lace"))).toBe("mainnet-refused");
    },
  );

  it("refuses a wallet that says test network but answers with a mainnet address", async () => {
    const lace = fakeHandle({ networkId: 0, address: MAINNET_ADDRESS });
    const { connector } = fakeConnector({ lace });
    const { calls } = stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("mainnet-refused");
    expect(lace.handle.utxoTxHashes).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it.each([
    "stake_test1uqevw2xnsc0pvn9t9r9c7qryfqfeerchgrlm3ea2nefr9hqp8n5xl",
    "addr_test1",
    "",
    "ADDR_TEST1QZ",
  ])("refuses %j as an address", async (address) => {
    const { connector } = fakeConnector({ lace: fakeHandle({ address }) });
    const { calls } = stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("unsupported-address");
    expect(calls).toEqual([]);
  });

  it.each([
    "stake_test1uqevw2xnsc0pvn9t9r9c7qryfqfeerchgrlm3ea2nefr9hqp8n5xl",
    TEST_ADDRESS.toUpperCase(),
    "",
  ])("refuses %j by its form, without asking for its key", async (address) => {
    const lace = fakeHandle({ address });
    // Even a wallet library that found a key in it does not make it an address to pay to.
    lace.handle.paymentKeyHash.mockReturnValue(PAYMENT_KEY);
    const { connector } = fakeConnector({ lace });
    stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("unsupported-address");
    expect(lace.handle.paymentKeyHash).not.toHaveBeenCalled();
  });

  it("refuses an address that a script controls", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle({ address: SCRIPT_ADDRESS }) });
    const { calls } = stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("unsupported-address");
    expect(calls).toEqual([]);
  });

  it("says failed when the wallet is locked", async () => {
    const lace = fakeHandle();
    lace.state.locked = true;
    const { connector } = fakeConnector({ lace });
    stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("failed");
  });
});

describe("the Preprod check", () => {
  it("is not on Preprod when Preprod knows none of the wallet's transactions: a Preview wallet", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle({ txHashes: [TX_A, TX_B] }) });
    const { calls } = stubApi({ [TX_INFO]: json(200, []) });
    expect(await failure(connectWallet(connector, "lace"))).toBe("not-on-preprod");
    expect(asked(calls)).toEqual([[TX_A, TX_B]]);
  });

  it("is not on Preprod when the wallet is empty, and the chain is not asked", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle({ txHashes: [] }) });
    const { calls } = stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("not-on-preprod");
    expect(calls).toEqual([]);
  });

  it("is on Preprod when Preprod knows one of them", async () => {
    const lace = fakeHandle({ txHashes: [TX_A, TX_B] });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_B)]) });
    await expect(assertOnPreprod(lace.handle)).resolves.toBeUndefined();
  });

  it("does not count an answer about a transaction it did not ask about", async () => {
    const lace = fakeHandle({ txHashes: [TX_A] });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_B)]) });
    expect(await failure(assertOnPreprod(lace.handle))).toBe("not-on-preprod");
  });

  it("asks about each transaction once, in lower case, and about no more than the relay takes", async () => {
    const many = Array.from({ length: 14 }, (_, index) => index.toString(16).padStart(2, "0").repeat(32));
    const lower = "ab".repeat(32);
    const lace = fakeHandle({ txHashes: [lower.toUpperCase(), lower, "not-a-hash", ...many] });
    const { calls } = stubApi({ [TX_INFO]: json(200, [knownTx(lower)]) });

    await assertOnPreprod(lace.handle);

    expect(asked(calls)).toEqual([[lower, ...many.slice(0, 9)]]);
    expect(PREPROD_CHECK_HASHES).toBe(MAX_TX_HASHES);
  });

  it("takes a hash the wallet names in capitals: asks in lower case and counts the answer", async () => {
    const lace = fakeHandle({ txHashes: [TX_A.replace(/1/g, "A")] });
    const lower = TX_A.replace(/1/g, "a");
    const { calls } = stubApi({ [TX_INFO]: json(200, [knownTx(lower)]) });

    await expect(assertOnPreprod(lace.handle)).resolves.toBeUndefined();
    expect(asked(calls)).toEqual([[lower]]);
  });

  it("is not on Preprod when nothing the wallet names is a transaction hash", async () => {
    const lace = fakeHandle({ txHashes: ["", "zz", TX_A.slice(2)] });
    const { calls } = stubApi({});
    expect(await failure(assertOnPreprod(lace.handle))).toBe("not-on-preprod");
    expect(calls).toEqual([]);
  });

  it.each([
    ["the relay is down", json(502, { error: "upstream" })],
    ["the relay limits requests", json(429, { error: "slow down" })],
    ["the answer is not what Koios gives", json(200, { nonsense: true })],
  ])("leaves the network unconfirmed when %s, and does not connect", async (_name, answer) => {
    const { connector } = fakeConnector({ lace: fakeHandle() });
    stubApi({ [TX_INFO]: answer });
    expect(await failure(connectWallet(connector, "lace"))).toBe("network-unconfirmed");
  });

  it("leaves the network unconfirmed when the relay cannot be reached", async () => {
    const { connector } = fakeConnector({ lace: fakeHandle() });
    stubApi({});
    expect(await failure(connectWallet(connector, "lace"))).toBe("network-unconfirmed");
  });
});

describe("reading the wallet again", () => {
  it("passes while the wallet answers with the same address", async () => {
    const lace = fakeHandle();
    const { connector } = fakeConnector({ lace });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    const connection = await connectWallet(connector, "lace");
    await expect(assertSameAddress(connection)).resolves.toBeUndefined();
  });

  it("fails once the wallet answers with another address", async () => {
    const lace = fakeHandle();
    const { connector } = fakeConnector({ lace });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    const connection = await connectWallet(connector, "lace");

    lace.state.address = OTHER_ADDRESS;
    expect(await failure(assertSameAddress(connection))).toBe("address-changed");
  });

  it("fails as a mainnet wallet once the wallet has moved to mainnet", async () => {
    const lace = fakeHandle();
    const { connector } = fakeConnector({ lace });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    const connection = await connectWallet(connector, "lace");

    lace.state.networkId = 1;
    expect(await failure(assertSameAddress(connection))).toBe("mainnet-refused");
    expect(await failure(readIdentity(lace.handle))).toBe("mainnet-refused");
  });
});

describe("linking the wallet to the organisation", () => {
  async function connected() {
    const lace = fakeHandle();
    const { connector } = fakeConnector({ lace });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    return { lace, connection: await connectWallet(connector, "lace") };
  }
  const LINKED = { keyHash: PAYMENT_KEY, address: TEST_ADDRESS, linkedAt: "2026-12-09T10:00:00.000Z" };
  const challenge = json(201, { nonce: NONCE, expiresAt: "2026-12-09T10:05:00.000Z" });

  it("gets a nonce, has the wallet sign the line that holds it, and sends the signature", async () => {
    const { lace, connection } = await connected();
    const { calls } = stubApi({
      "POST /v1/me/wallet/challenge": challenge,
      "POST /v1/me/wallet": json(200, LINKED),
    });

    expect(await linkConnectedWallet(connection, ORGANISATION)).toEqual(LINKED);

    const text = `ClearShade: link wallet ${TEST_ADDRESS} to organisation ${ORGANISATION}. Nonce: ${NONCE}`;
    expect(linkMessage(ORGANISATION, TEST_ADDRESS, NONCE)).toBe(text);
    expect(lace.handle.signData).toHaveBeenCalledExactlyOnceWith(TEST_ADDRESS, text);
    expect(calls.map((call) => call.key)).toEqual(["POST /v1/me/wallet/challenge", "POST /v1/me/wallet"]);
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ address: TEST_ADDRESS });
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({
      address: TEST_ADDRESS,
      nonce: NONCE,
      signature: "5a".repeat(70),
      key: "6b".repeat(42),
    });
    // No transaction is signed to link a wallet.
    expect(lace.handle.signTx).not.toHaveBeenCalled();
  });

  it("signs with the address it links, whatever other addresses the wallet has used", async () => {
    const lace = fakeHandle();
    lace.handle.usedAddresses.mockResolvedValue([OTHER_ADDRESS, TEST_ADDRESS]);
    const { connector } = fakeConnector({ lace });
    stubApi({ [TX_INFO]: json(200, [knownTx(TX_A)]) });
    const connection = await connectWallet(connector, "lace");
    stubApi({ "POST /v1/me/wallet/challenge": challenge, "POST /v1/me/wallet": json(200, LINKED) });

    await linkConnectedWallet(connection, ORGANISATION);
    expect(lace.handle.signData).toHaveBeenCalledExactlyOnceWith(TEST_ADDRESS, expect.any(String));
  });

  it("signs nothing and sends nothing when the wallet has switched address since the page read it", async () => {
    const { lace, connection } = await connected();
    const { calls } = stubApi({ "POST /v1/me/wallet/challenge": challenge });

    lace.state.address = OTHER_ADDRESS;
    expect(await failure(linkConnectedWallet(connection, ORGANISATION))).toBe("address-changed");

    expect(lace.handle.signData).not.toHaveBeenCalled();
    expect(calls.map((call) => call.key)).toEqual(["POST /v1/me/wallet/challenge"]);
  });

  it("reads the wallet again after the nonce arrives: a switch during that wait is caught", async () => {
    const { lace, connection } = await connected();
    stubApi({
      "POST /v1/me/wallet/challenge": () => {
        lace.state.address = OTHER_ADDRESS;
        return challenge;
      },
    });
    expect(await failure(linkConnectedWallet(connection, ORGANISATION))).toBe("address-changed");
    expect(lace.handle.signData).not.toHaveBeenCalled();
  });

  it("sends nothing when the user declines the signature", async () => {
    const { lace, connection } = await connected();
    lace.handle.signData.mockRejectedValue(new WalletError("sign-refused"));
    const { calls } = stubApi({ "POST /v1/me/wallet/challenge": challenge });

    expect(await failure(linkConnectedWallet(connection, ORGANISATION))).toBe("sign-refused");
    expect(calls.map((call) => call.key)).toEqual(["POST /v1/me/wallet/challenge"]);
  });

  it.each([
    ["a sentence", "Sign in to another site"],
    ["text after the digits", `${NONCE} and pay 100 ADA`],
    ["too few digits", "0123abcd"],
    ["upper case", NONCE.toUpperCase()],
    ["a number", 42],
  ])("signs nothing when the server's nonce is %s", async (_name, nonce) => {
    const { lace, connection } = await connected();
    stubApi({ "POST /v1/me/wallet/challenge": json(201, { nonce, expiresAt: "2026-12-09T10:05:00.000Z" }) });

    await expect(linkConnectedWallet(connection, ORGANISATION)).rejects.toThrow();
    expect(lace.handle.signData).not.toHaveBeenCalled();
  });

  it("passes on the API's refusal of the signature", async () => {
    const { connection } = await connected();
    stubApi({
      "POST /v1/me/wallet/challenge": challenge,
      "POST /v1/me/wallet": problem(409, "conflict"),
    });
    await expect(linkConnectedWallet(connection, ORGANISATION)).rejects.toMatchObject({ status: 409 });
  });
});

describe("the wallet the organisation is linked to", () => {
  const LINKED = { keyHash: PAYMENT_KEY, address: TEST_ADDRESS, linkedAt: "2026-12-09T10:00:00.000Z" };

  it("reads the linked wallet, or none", async () => {
    stubApi({ "GET /v1/me/wallet": json(200, { wallet: LINKED }) });
    expect(await getLinkedWallet()).toEqual(LINKED);
    stubApi({ "GET /v1/me/wallet": json(200, { wallet: null }) });
    expect(await getLinkedWallet()).toBeNull();
  });

  it.each([
    ["a key hash that is not one", { wallet: { ...LINKED, keyHash: "<b>key</b>" } }],
    ["a key hash that is too short", { wallet: { ...LINKED, keyHash: PAYMENT_KEY.slice(2) } }],
    ["no wallet field", {}],
    ["a date that is not one", { wallet: { ...LINKED, linkedAt: "yesterday" } }],
  ])("refuses an answer with %s", async (_name, answer) => {
    stubApi({ "GET /v1/me/wallet": json(200, answer) });
    await expect(getLinkedWallet()).rejects.toThrow();
  });
});

describe("the balance", () => {
  const deposit = { policyId: "ab".repeat(28), assetName: "745553442d44" };
  const tusd = `${deposit.policyId}${deposit.assetName}`;

  it("counts lovelace and the deployment's tUSD-D", () => {
    expect(
      balanceOf(
        [
          { unit: "lovelace", quantity: "1500000" },
          { unit: tusd, quantity: "50000" },
        ],
        deposit,
      ),
    ).toEqual({ lovelace: "1500000", tusd: "50000" });
  });

  it("does not count a token with the same name under another policy", () => {
    const fake = `${"cd".repeat(28)}${deposit.assetName}`;
    expect(balanceOf([{ unit: fake, quantity: "999" }], deposit)).toEqual({ lovelace: "0", tusd: "0" });
  });

  it("does not count another token of the deposit policy", () => {
    expect(balanceOf([{ unit: `${deposit.policyId}74555344`, quantity: "999" }], deposit).tusd).toBe("0");
  });

  it("has no tUSD-D figure while tUSD-D is not deployed", () => {
    expect(balanceOf([{ unit: "lovelace", quantity: "7" }], null)).toEqual({ lovelace: "7", tusd: null });
  });

  it("adds lines for the same unit and leaves out a quantity that is not a whole number", () => {
    expect(
      balanceOf(
        [
          { unit: "lovelace", quantity: "9007199254740993" },
          { unit: "lovelace", quantity: "7" },
          { unit: "lovelace", quantity: "-5" },
          { unit: "lovelace", quantity: "1e9" },
        ],
        null,
      ).lovelace,
    ).toBe("9007199254741000");
  });
});

describe("amounts as people read them", () => {
  it.each([
    ["0", "0.00 ADA"],
    ["1", "0.000001 ADA"],
    ["500000", "0.50 ADA"],
    ["1000000", "1.00 ADA"],
    ["1204500000", "1,204.50 ADA"],
    ["9998829495", "9,998.829495 ADA"],
    ["45000000000000000", "45,000,000,000.00 ADA"],
    ["1230000", "1.23 ADA"],
    ["1234500", "1.2345 ADA"],
  ])("%s lovelace is %s", (lovelace, text) => expect(formatAda(lovelace)).toBe(text));

  it.each([
    ["0", "0 tUSD-D"],
    ["999", "999 tUSD-D"],
    ["50000", "50,000 tUSD-D"],
    ["1234567", "1,234,567 tUSD-D"],
  ])("%s base units of tUSD-D is %s", (units, text) => expect(formatTusd(units)).toBe(text));
});

describe("what the importer reads when the wallet cannot be used", () => {
  const CODES: WalletErrorCode[] = [
    "refused",
    "mainnet-refused",
    "not-on-preprod",
    "network-unconfirmed",
    "unsupported-address",
    "address-changed",
    "sign-refused",
    "failed",
  ];

  it("has a title and a way forward for every failure", () => {
    for (const walletCode of CODES) {
      const explained = explainWalletError(walletCode, "Lace");
      expect(explained.title.length).toBeGreaterThan(10);
      expect(explained.message.length).toBeGreaterThan(30);
    }
  });

  it("uses the issue's words for a wallet that is not on Preprod, and points to the faucet", () => {
    const explained = explainWalletError("not-on-preprod", "Eternl");
    expect(explained.title).toBe("Switch your wallet to Preprod and fund it from the Preprod faucet");
    expect(explained.message).toContain("Preview");
    expect(explained.message).toContain("Eternl");
    expect(explained.faucet).toBe(true);
  });

  it("says a mainnet wallet is refused, and points only a Preprod problem to the faucet", () => {
    expect(explainWalletError("mainnet-refused", "Lace").message).toMatch(/mainnet wallet is refused/);
    for (const walletCode of CODES.filter((candidate) => candidate !== "not-on-preprod"))
      expect(explainWalletError(walletCode, "Lace").faucet).toBeUndefined();
  });

  it("offers no retry for an address the app cannot use", () => {
    expect(explainWalletError("unsupported-address", "Lace").retry).toBe(false);
    for (const walletCode of CODES.filter((candidate) => candidate !== "unsupported-address"))
      expect(explainWalletError(walletCode, "Lace").retry).toBe(true);
  });
});
