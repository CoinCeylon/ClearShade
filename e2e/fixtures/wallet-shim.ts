import type { Page } from "@playwright/test";

/*
 * A CIP-30 wallet for end-to-end tests (#62), in place of the importer's Lace or Eternl.
 *
 * It is for tests only. The page gets one more entry under `window.cardano`, and every call on it is
 * passed to a backend that runs in the Playwright process. A key, if the backend has one, therefore
 * stays in that process: it is never in a page and never in a bundle.
 *
 * Nothing in an app may know this wallet. The web app lists it as it lists any installed wallet,
 * and both apps' builds fail if either name below is found in them (their `check-bundle.mjs`).
 */

/** The name the wallet registers under: `window.cardano.e2etest`. */
export const SHIM_WALLET_ID = "e2etest";
/** The function the page calls to reach the backend. */
export const SHIM_BRIDGE = "__e2eCip30";

/** The calls of a CIP-30 wallet API. Nothing else is passed on. */
export const CIP30_METHODS = [
  "getNetworkId",
  "getUtxos",
  "getBalance",
  "getUsedAddresses",
  "getUnusedAddresses",
  "getChangeAddress",
  "getRewardAddresses",
  "getCollateral",
  "signTx",
  "signData",
  "submitTx",
] as const;
export type Cip30Method = (typeof CIP30_METHODS)[number];

/**
 * What answers the wallet's calls. It must answer as an extension does: addresses as hexadecimal
 * bytes; balances, unspent outputs and witness sets as CBOR in hexadecimal.
 */
export type Cip30Backend = {
  call(method: Cip30Method, args: unknown[]): Promise<unknown>;
};

/**
 * Passes one call from the page to the backend. The page can send anything through the bridge, so
 * only the calls CIP-30 has are passed on: no other method of the backend can be reached.
 */
export function forward(backend: Cip30Backend, method: unknown, args: unknown): Promise<unknown> {
  if (typeof method !== "string" || !(CIP30_METHODS as readonly string[]).includes(method))
    return Promise.reject(new Error("The page asked the test wallet for a call CIP-30 does not have."));
  if (!Array.isArray(args))
    return Promise.reject(new Error("The page sent the test wallet arguments that are not a list."));
  return backend.call(method as Cip30Method, args as unknown[]);
}

/**
 * Runs inside the page, before any of the page's own scripts. Playwright sends this function as
 * text, so it must use nothing from outside itself.
 */
export function installInPage(shim: { id: string; bridge: string; methods: readonly string[] }): void {
  const scope = globalThis as unknown as Record<string, unknown>;
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const method of shim.methods)
    api[method] = (...args) =>
      (scope[shim.bridge] as (method: string, args: unknown[]) => Promise<unknown>)(method, args);
  const others = typeof scope.cardano === "object" && scope.cardano !== null ? scope.cardano : {};
  scope.cardano = {
    ...others,
    [shim.id]: {
      name: shim.id,
      icon: "",
      apiVersion: "1.0.0",
      isEnabled: () => Promise.resolve(true),
      enable: () => Promise.resolve(api),
    },
  };
}

/** Gives a page the test wallet. Call it before the page is opened. */
export async function installWalletShim(page: Page, backend: Cip30Backend): Promise<void> {
  await page.exposeFunction(SHIM_BRIDGE, (method: unknown, args: unknown) => forward(backend, method, args));
  await page.addInitScript(installInPage, {
    id: SHIM_WALLET_ID,
    bridge: SHIM_BRIDGE,
    methods: CIP30_METHODS,
  });
}
