/*
 * Cardano's key derivation runs on libsodium, which finishes loading some time after the module
 * is imported. Called before that, it fails with "crypto_auth_hmacsha512 is not a function".
 * Whether a call comes too early depends on the machine, so this file does not rely on timing:
 * it records the order of the calls and checks that each derivation waits first.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const order: string[] = [];

vi.mock("@meshsdk/core", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  type Fn = (...args: unknown[]) => unknown;
  const core = actual.core as Record<string, unknown> & { Crypto: { ready(): Promise<void> } };
  const recorded = (name: string): Fn => {
    const original = core[name] as Fn;
    return (...args) => {
      order.push(name);
      return original(...args);
    };
  };
  return {
    ...actual,
    core: {
      ...core,
      buildBip32PrivateKey: recorded("buildBip32PrivateKey"),
      buildKeys: recorded("buildKeys"),
      Crypto: {
        ...core.Crypto,
        ready: async () => {
          order.push("ready:start");
          await core.Crypto.ready();
          order.push("ready:done");
        },
      },
    },
  };
});

const { mnemonicKeyHash, oneTimeKeyHash, signWithOneTimeRoot } = await import("../src/keys/derive.js");
const { TEST_MNEMONIC, TEST_MNEMONIC_KEY_HASH, TEST_SECRETS } = await import("./helpers.js");
const { buildTestTx } = await import("./tx.js");

/** TEST VALUE: the fixed root (32 bytes of 0x01). */
const ROOT = Uint8Array.from(Buffer.from(TEST_SECRETS.oneTimeRoot, "hex"));

describe("key derivation waits for the crypto library", () => {
  beforeEach(() => {
    order.length = 0;
  });

  /** Nothing that derives ran before the library said it was ready. */
  function expectReadyFirst(): void {
    expect(order.slice(0, 2)).toEqual(["ready:start", "ready:done"]);
    expect(order.length).toBeGreaterThan(2);
    for (const step of order.slice(2)) expect(step).toMatch(/^build/);
  }

  it("before a one-time key hash", async () => {
    await expect(oneTimeKeyHash(ROOT, 0)).resolves.toBe(
      "d2cfa863c262bde885504f2f340de0004654fbff251488ba5fabb229",
    );
    expectReadyFirst();
  });

  it("before the key hash of a recovery phrase", async () => {
    await expect(mnemonicKeyHash(TEST_MNEMONIC)).resolves.toBe(TEST_MNEMONIC_KEY_HASH);
    expectReadyFirst();
  });

  it("before a signature with a one-time key", async () => {
    const tx = await buildTestTx(await oneTimeKeyHash(ROOT, 0));
    order.length = 0;
    await expect(signWithOneTimeRoot(ROOT, 0, tx)).resolves.toMatch(/^a100/);
    expect(order.slice(0, 3)).toEqual(["ready:start", "ready:done", "buildBip32PrivateKey"]);
  });
});
