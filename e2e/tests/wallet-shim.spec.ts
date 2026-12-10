import { expect, test } from "@playwright/test";

import {
  CIP30_METHODS,
  installWalletShim,
  SHIM_WALLET_ID,
  type Cip30Backend,
  type Cip30Method,
} from "../fixtures/wallet-shim.js";

/*
 * The test wallet in a real page, against a backend that only records (#62). No chain and no key:
 * every value below is made up. What a backend must answer is in fixtures/wallet-shim.ts.
 */

type WalletApi = Record<Cip30Method, (...args: unknown[]) => Promise<unknown>>;
type WalletEntry = {
  name: string;
  icon: string;
  apiVersion: string;
  isEnabled(): Promise<boolean>;
  enable(): Promise<WalletApi>;
};
declare global {
  interface Window {
    cardano?: Record<string, WalletEntry>;
  }
}

const ADDRESS = `00${"a1".repeat(28)}${"c3".repeat(28)}`;
const ANSWERS: Record<Cip30Method, unknown> = {
  getNetworkId: 0,
  getUtxos: ["82825820" + "11".repeat(32) + "00"],
  getBalance: "1a0bebc200",
  getUsedAddresses: [ADDRESS],
  getUnusedAddresses: [],
  getChangeAddress: ADDRESS,
  getRewardAddresses: [],
  getCollateral: [],
  signTx: "a0",
  signData: { signature: "5a".repeat(70), key: "6b".repeat(42) },
  submitTx: "22".repeat(32),
};

test.beforeEach(async ({ page }) => {
  // A page of our own, so the test opens no site.
  await page.route("https://shim.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<!doctype html><title>shim</title>" }),
  );
});

test("the page finds one more CIP-30 wallet, and each call is answered by the backend", async ({ page }) => {
  const calls: { method: Cip30Method; args: unknown[] }[] = [];
  const backend: Cip30Backend = {
    call: (method, args) => {
      calls.push({ method, args });
      return Promise.resolve(ANSWERS[method]);
    },
  };
  await installWalletShim(page, backend);
  await page.goto("https://shim.test/");

  const seen = await page.evaluate(
    async ({ id, methods }) => {
      const entry = window.cardano?.[id];
      if (!entry) return null;
      const api = await entry.enable();
      const answers: Record<string, unknown> = {};
      for (const method of methods) {
        if (method === "signTx") answers[method] = await api.signTx("84a0", true);
        else if (method === "signData") answers[method] = await api.signData("00aa", "68656c6c6f");
        else if (method === "submitTx") answers[method] = await api.submitTx("84a1");
        else answers[method] = await api[method]();
      }
      return {
        wallets: Object.keys(window.cardano ?? {}),
        name: entry.name,
        icon: entry.icon,
        apiVersion: entry.apiVersion,
        enabled: await entry.isEnabled(),
        answers,
      };
    },
    { id: SHIM_WALLET_ID, methods: [...CIP30_METHODS] },
  );

  expect(seen).toEqual({
    wallets: [SHIM_WALLET_ID],
    name: SHIM_WALLET_ID,
    icon: "",
    apiVersion: "1.0.0",
    enabled: true,
    answers: ANSWERS,
  });
  expect(calls.map((call) => call.method)).toEqual([...CIP30_METHODS]);
  expect(calls.find((call) => call.method === "signTx")?.args).toEqual(["84a0", true]);
  expect(calls.find((call) => call.method === "signData")?.args).toEqual(["00aa", "68656c6c6f"]);
  expect(calls.find((call) => call.method === "submitTx")?.args).toEqual(["84a1"]);
});

test("a refusal by the backend reaches the page as a failed call", async ({ page }) => {
  await installWalletShim(page, { call: () => Promise.reject(new Error("the user declined")) });
  await page.goto("https://shim.test/");
  const message = await page.evaluate(async (id) => {
    const api = await window.cardano?.[id]?.enable();
    return api?.signTx("84a0", true).then(
      () => "signed",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
  }, SHIM_WALLET_ID);
  expect(message).toContain("the user declined");
});

test("the page cannot reach anything but CIP-30 calls through the bridge", async ({ page }) => {
  let reached = 0;
  await installWalletShim(page, {
    call: () => {
      reached += 1;
      return Promise.resolve(null);
    },
  });
  await page.goto("https://shim.test/");
  const message = await page.evaluate(() => {
    const bridge = (
      window as unknown as Record<string, (method: string, args: unknown[]) => Promise<unknown>>
    ).__e2eCip30;
    return bridge?.("exportKey", []).then(
      () => "answered",
      (error: unknown) => (error instanceof Error ? error.message : "failed"),
    );
  });
  expect(message).toContain("a call CIP-30 does not have");
  expect(reached).toBe(0);
});
