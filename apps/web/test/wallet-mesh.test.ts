// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

import { meshConnector, safeIcon } from "@/lib/wallet/mesh";
import { WalletError } from "@/lib/wallet/types";

import {
  ENTERPRISE_ADDRESS,
  fakeWallet,
  ICON,
  installWallets,
  MAINNET_ADDRESS,
  MAINNET_ADDRESS_HEX,
  OTHER_ADDRESS,
  OTHER_PAYMENT_KEY,
  PAYMENT_KEY,
  SCRIPT_ADDRESS,
  SCRIPT_ADDRESS_HEX,
  TEST_ADDRESS,
  TEST_ADDRESS_HEX,
  TX_A,
  TX_B,
  utxo,
  value,
} from "./fake-cip30";

/*
 * The real Mesh 1.9.2 `BrowserWallet`, run against a fake CIP-30 wallet. These tests are what
 * "each call was checked against the 1.9.2 package" in lib/wallet/mesh.ts rests on.
 */

const code = (error: unknown) => (error instanceof WalletError ? error.code : error);

// Mesh turns bytes into text with a library that insists on Node's own byte arrays, and jsdom brings
// its own. So these tests run without jsdom, and `window` is the place Mesh looks for wallets in.
beforeEach(() => vi.stubGlobal("window", globalThis));

describe("the wallets found in the browser", () => {
  it("finds nothing when no extension is installed", async () => {
    expect(await meshConnector.installed()).toEqual([]);
  });

  it("lists each extension by the name it registers under, with its own name and picture", async () => {
    installWallets({ lace: fakeWallet({ name: "Lace" }), eternl: fakeWallet({ name: "Eternl" }) });
    expect(await meshConnector.installed()).toEqual([
      { id: "lace", name: "Lace", icon: ICON },
      { id: "eternl", name: "Eternl", icon: ICON },
    ]);
  });

  it("draws a picture only if it is an image carried in the address itself", () => {
    expect(safeIcon(ICON)).toBe(ICON);
    expect(safeIcon("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    for (const icon of [
      "https://tracker.example/pixel.png",
      "//tracker.example/pixel.png",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "data:image/svg+xmlx,",
      " data:image/png;base64,AAAA",
      "",
      undefined,
      42,
    ])
      expect(safeIcon(icon)).toBeUndefined();
  });

  it("leaves out a picture that would be fetched from somewhere", async () => {
    installWallets({ lace: fakeWallet({ icon: "https://tracker.example/pixel.png" }) });
    expect(await meshConnector.installed()).toEqual([{ id: "lace", name: "Lace", icon: undefined }]);
  });
});

describe("asking a wallet for access", () => {
  it("says refused when the user declines the connection", async () => {
    installWallets({ lace: fakeWallet({ enableError: { code: -3, info: "user canceled connection" } }) });
    expect(code(await meshConnector.enable("lace").catch((error: unknown) => error))).toBe("refused");
  });

  it.each([
    ["an internal error", { code: -2, info: "internal" }],
    ["an Error", new Error("boom")],
    ["nothing useful", "locked"],
  ])("says failed for %s", async (_name, enableError) => {
    installWallets({ lace: fakeWallet({ enableError }) });
    expect(code(await meshConnector.enable("lace").catch((error: unknown) => error))).toBe("failed");
  });

  it("says failed for a wallet that is not installed", async () => {
    expect(code(await meshConnector.enable("lace").catch((error: unknown) => error))).toBe("failed");
  });
});

describe("reading a connected wallet", () => {
  it("reads the network, the addresses in Bech32, the balance and the transactions it holds", async () => {
    const wallet = fakeWallet({
      lovelace: 1_234_567_890,
      assets: [{ policyId: "ab".repeat(28), assetName: "745553442d44", quantity: 50_000 }],
      txHashes: [TX_A, TX_B, TX_A],
    });
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");

    expect(await handle.networkId()).toBe(0);
    expect(await handle.changeAddress()).toBe(TEST_ADDRESS);
    expect(await handle.usedAddresses()).toEqual([TEST_ADDRESS]);
    expect(await handle.balance()).toEqual([
      { unit: "lovelace", quantity: "1234567890" },
      { unit: `${"ab".repeat(28)}745553442d44`, quantity: "50000" },
    ]);
    // Each transaction once.
    expect(await handle.utxoTxHashes()).toEqual([TX_A, TX_B]);
  });

  it("lists every output the wallet holds by transaction and index, its collateral included", async () => {
    const wallet = fakeWallet({ txHashes: [TX_A, TX_B, TX_A] });
    // Kept apart by the wallet: not among its spendable outputs.
    wallet.api.getCollateral.mockResolvedValue([utxo(TX_B, 7, TEST_ADDRESS_HEX, value(5_000_000))]);
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");

    expect(await handle.utxoRefs()).toEqual([
      { txHash: TX_A, index: 0 },
      { txHash: TX_B, index: 1 },
      { txHash: TX_A, index: 2 },
      { txHash: TX_B, index: 7 },
    ]);
  });

  it("lists the spendable outputs alone when the wallet will not say what its collateral is", async () => {
    const wallet = fakeWallet({ txHashes: [TX_B] });
    wallet.api.getCollateral.mockRejectedValue({ code: -3, info: "no collateral set" });
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    expect(await handle.utxoRefs()).toEqual([{ txHash: TX_B, index: 0 }]);
  });

  it("does not answer for a wallet that will not list its outputs as if it held none", async () => {
    const wallet = fakeWallet();
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    wallet.api.getUtxos.mockRejectedValueOnce({ code: -2, info: "the wallet is locked" });
    await expect(handle.utxoRefs()).rejects.toBeDefined();
  });

  it("reads a mainnet wallet's network number as it is", async () => {
    installWallets({ lace: fakeWallet({ networkId: 1, addressHex: MAINNET_ADDRESS_HEX }) });
    const handle = await meshConnector.enable("lace");
    expect(await handle.networkId()).toBe(1);
    expect(await handle.changeAddress()).toBe(MAINNET_ADDRESS);
  });

  it("gives the payment key hash of an address, and none for a script's or for nonsense", async () => {
    installWallets({ lace: fakeWallet(), script: fakeWallet({ addressHex: SCRIPT_ADDRESS_HEX }) });
    const handle = await meshConnector.enable("lace");
    expect(handle.paymentKeyHash(TEST_ADDRESS)).toBe(PAYMENT_KEY);

    expect(handle.paymentKeyHash(OTHER_ADDRESS)).toBe(OTHER_PAYMENT_KEY);
    expect(handle.paymentKeyHash(ENTERPRISE_ADDRESS)).toBe(PAYMENT_KEY);

    const script = await meshConnector.enable("script");
    expect(await script.changeAddress()).toBe(SCRIPT_ADDRESS);
    expect(handle.paymentKeyHash(SCRIPT_ADDRESS)).toBeUndefined();
    expect(handle.paymentKeyHash("addr_test1nonsense")).toBeUndefined();
    expect(handle.paymentKeyHash("")).toBeUndefined();
  });
});

describe("asking a wallet to sign", () => {
  const TX = "84a0a0f5f6";

  it("asks for a partial signature and returns the wallet's witness set alone", async () => {
    const wallet = fakeWallet();
    wallet.api.signTx.mockResolvedValue("a100818258201234");
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");

    expect(await handle.signTx(TX)).toBe("a100818258201234");
    // `true`: others sign this transaction too, so the wallet must not insist on being the only signer.
    expect(wallet.api.signTx).toHaveBeenCalledExactlyOnceWith(TX, true);
  });

  it.each([
    ["the signing code", { code: 2, info: "user declined" }],
    ["the general refusal code", { code: -3, info: "refused" }],
  ])("says the signature was refused when the user declines with %s", async (_name, error) => {
    const wallet = fakeWallet();
    wallet.api.signTx.mockRejectedValue(error);
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    expect(code(await handle.signTx(TX).catch((caught: unknown) => caught))).toBe("sign-refused");
  });

  it.each([
    [
      "an error that is not a refusal",
      () => vi.fn<() => Promise<string>>().mockRejectedValue({ code: 1, info: "proof generation" })(),
    ],
    ["no witness at all", () => Promise.resolve("")],
    ["something that is not hexadecimal", () => Promise.resolve("not-hex")],
  ])("says failed for %s, and never passes the transaction back as if signed", async (_name, answer) => {
    const wallet = fakeWallet();
    wallet.api.signTx.mockImplementation(answer);
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    expect(code(await handle.signTx(TX).catch((caught: unknown) => caught))).toBe("failed");
  });

  it("has the wallet sign text with the key of the address named, both as bytes", async () => {
    const wallet = fakeWallet();
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");

    const signed = await handle.signData(TEST_ADDRESS, "ClearShade: link");
    expect(signed).toEqual({ signature: "5a".repeat(70), key: "6b".repeat(42) });
    expect(wallet.api.signData).toHaveBeenCalledExactlyOnceWith(
      TEST_ADDRESS_HEX,
      Buffer.from("ClearShade: link", "utf8").toString("hex"),
    );
  });

  it.each([
    ["the signing code", { code: 3, info: "user declined" }, "sign-refused"],
    ["the general refusal code", { code: -3, info: "refused" }, "sign-refused"],
    ["an address the wallet has no key for", { code: 2, info: "address not a P2PK" }, "failed"],
  ])("data signature: %s", async (_name, error, expected) => {
    const wallet = fakeWallet();
    wallet.api.signData.mockRejectedValue(error);
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    expect(code(await handle.signData(TEST_ADDRESS, "text").catch((caught: unknown) => caught))).toBe(
      expected,
    );
  });

  it.each([
    ["a signature that is not hexadecimal", { signature: "zz", key: "6b" }],
    ["a key that is not hexadecimal", { signature: "5a", key: "COSE" }],
    ["an empty key", { signature: "5a", key: "" }],
  ])("says failed for %s", async (_name, answer) => {
    const wallet = fakeWallet();
    wallet.api.signData.mockResolvedValue(answer);
    installWallets({ lace: wallet });
    const handle = await meshConnector.enable("lace");
    expect(code(await handle.signData(TEST_ADDRESS, "text").catch((caught: unknown) => caught))).toBe(
      "failed",
    );
  });
});
