import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CIP30_METHODS,
  forward,
  installInPage,
  SHIM_BRIDGE,
  SHIM_WALLET_ID,
  type Cip30Backend,
  type Cip30Method,
} from "../fixtures/wallet-shim.js";

/* The test wallet without a browser (#62). tests/wallet-shim.spec.ts runs it in a real page. */

type Api = Record<string, (...args: unknown[]) => Promise<unknown>>;
type Entry = {
  name: string;
  icon: string;
  apiVersion: string;
  isEnabled(): Promise<boolean>;
  enable(): Promise<Api>;
};
const wallets = () => (globalThis as unknown as { cardano: Record<string, Entry> }).cardano;
const shim = { id: SHIM_WALLET_ID, bridge: SHIM_BRIDGE, methods: CIP30_METHODS };

afterEach(() => vi.unstubAllGlobals());

describe("forward", () => {
  const recording = () => {
    const call = vi.fn<Cip30Backend["call"]>((method) => Promise.resolve(`answer to ${method}`));
    return { call };
  };

  it.each(CIP30_METHODS)("passes %s on with its arguments and gives back the answer", async (method) => {
    const backend = recording();
    await expect(forward(backend, method, ["84a0", true])).resolves.toBe(`answer to ${method}`);
    expect(backend.call).toHaveBeenCalledExactlyOnceWith(method, ["84a0", true]);
  });

  it.each([
    ["a method of the backend that is not a wallet call", "exportKey"],
    ["a property every object has", "constructor"],
    ["another property every object has", "toString"],
    ["a call in other letter case", "signtx"],
    ["an empty name", ""],
    ["a name that is not text", 7],
    ["a list that reads as a call's name", ["signTx"]],
    ["nothing", undefined],
  ])("refuses %s, and the backend is not asked", async (_, method) => {
    const backend = recording();
    await expect(forward(backend, method, [])).rejects.toThrow("a call CIP-30 does not have");
    expect(backend.call).not.toHaveBeenCalled();
  });

  it.each([
    ["text", "84a0"],
    ["an object", { 0: "84a0" }],
    ["nothing", undefined],
    ["null", null],
  ])("refuses arguments that are %s, and the backend is not asked", async (_, args) => {
    const backend = recording();
    await expect(forward(backend, "signTx", args)).rejects.toThrow("arguments that are not a list");
    expect(backend.call).not.toHaveBeenCalled();
  });

  it("lets the backend's refusal through", async () => {
    const backend: Cip30Backend = { call: () => Promise.reject(new Error("the user declined")) };
    await expect(forward(backend, "signTx", [])).rejects.toThrow("the user declined");
  });

  it("knows the eleven calls of CIP-30 and each only once", () => {
    expect(new Set(CIP30_METHODS).size).toBe(11);
    expect(CIP30_METHODS).toHaveLength(11);
  });
});

describe("installInPage", () => {
  const bridge = () => {
    const fn = vi.fn((method: string, args: unknown[]) => Promise.resolve({ method, args }));
    vi.stubGlobal(SHIM_BRIDGE, fn);
    return fn;
  };

  it("adds the wallet where extensions put theirs, with what a wallet picker reads", async () => {
    vi.stubGlobal("cardano", undefined);
    installInPage(shim);
    expect(Object.keys(wallets())).toEqual([SHIM_WALLET_ID]);
    const entry = wallets()[SHIM_WALLET_ID];
    expect(entry).toMatchObject({ name: SHIM_WALLET_ID, icon: "", apiVersion: "1.0.0" });
    await expect(entry?.isEnabled()).resolves.toBe(true);
  });

  it("keeps the wallets that are already there", () => {
    const lace = { name: "Lace" };
    vi.stubGlobal("cardano", { lace });
    installInPage(shim);
    expect(Object.keys(wallets())).toEqual(["lace", SHIM_WALLET_ID]);
    expect(wallets().lace).toBe(lace);
  });

  it.each([
    ["text", "not wallets"],
    ["null", null],
    ["a number", 5],
  ])("starts afresh when what is there is %s", (_, existing) => {
    vi.stubGlobal("cardano", existing);
    installInPage(shim);
    expect(Object.keys(wallets())).toEqual([SHIM_WALLET_ID]);
  });

  it("gives an API with every CIP-30 call, and each call goes through the bridge with its arguments", async () => {
    vi.stubGlobal("cardano", undefined);
    const calls = bridge();
    installInPage(shim);
    const api = await wallets()[SHIM_WALLET_ID]?.enable();
    expect(Object.keys(api ?? {})).toEqual([...CIP30_METHODS]);
    for (const method of CIP30_METHODS as readonly Cip30Method[])
      await expect(api?.[method]?.("first", 2)).resolves.toEqual({ method, args: ["first", 2] });
    expect(calls).toHaveBeenCalledTimes(CIP30_METHODS.length);
    await expect(api?.getNetworkId?.()).resolves.toEqual({ method: "getNetworkId", args: [] });
  });

  it("looks the bridge up at each call, so it may be put in place after the wallet", async () => {
    vi.stubGlobal("cardano", undefined);
    installInPage(shim);
    const api = await wallets()[SHIM_WALLET_ID]?.enable();
    bridge();
    await expect(api?.signTx?.("84a0", true)).resolves.toEqual({ method: "signTx", args: ["84a0", true] });
  });

  it("uses the names it is given, not names of its own", async () => {
    vi.stubGlobal("cardano", undefined);
    const other = vi.fn(() => Promise.resolve("other bridge"));
    vi.stubGlobal("otherBridge", other);
    installInPage({ id: "second", bridge: "otherBridge", methods: ["getNetworkId"] });
    const api = await wallets().second?.enable();
    expect(Object.keys(api ?? {})).toEqual(["getNetworkId"]);
    await expect(api?.getNetworkId?.()).resolves.toBe("other bridge");
    expect(wallets().second?.name).toBe("second");
  });

  it("works when it is sent as text, as Playwright sends it: it uses nothing from outside itself", async () => {
    // A context of its own, as a page is: nothing of this file can be reached from inside it.
    const page: Record<string, unknown> = {
      [SHIM_BRIDGE]: (method: string, args: unknown[]) => Promise.resolve({ method, args }),
    };
    const fromText = runInNewContext(`(${installInPage.toString()})`, page) as typeof installInPage;
    fromText(shim);
    const entry = (page.cardano as Record<string, Entry>)[SHIM_WALLET_ID];
    expect(entry?.name).toBe(SHIM_WALLET_ID);
    const api = await entry?.enable();
    await expect(api?.getBalance?.()).resolves.toEqual({ method: "getBalance", args: [] });
    // The wallets of this file's own scope were not touched.
    expect((globalThis as { cardano?: unknown }).cardano).toBeUndefined();
  });
});

describe("the names of the test wallet", () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), "utf8");

  it("are the ones the issue fixes", () => {
    expect(SHIM_WALLET_ID).toBe("e2etest");
    expect(SHIM_BRIDGE).toBe("__e2eCip30");
  });

  it.each(["apps/web/scripts/check-bundle.mjs", "apps/bank-console/scripts/check-bundle.mjs"])(
    "are both looked for by %s",
    (path) => {
      expect(read(path)).toContain(
        `export const TEST_WALLET_MARKERS = ["${SHIM_WALLET_ID}", "${SHIM_BRIDGE}"];`,
      );
    },
  );
});
