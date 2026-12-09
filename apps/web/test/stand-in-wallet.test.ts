// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resetStore, store } from "@/app/mock-api/store";
import {
  linkedWallet,
  linkWallet,
  paymentKeyHashOf,
  requestTusd,
  walletChallenge,
} from "@/app/mock-api/wallet";
import { LinkedWalletSchema, TusdRequestSchema, WalletChallengeSchema } from "@/lib/api/wallet";

import {
  ENTERPRISE_ADDRESS,
  MAINNET_ADDRESS,
  OTHER_ADDRESS,
  OTHER_PAYMENT_KEY,
  PAYMENT_KEY,
  SCRIPT_ADDRESS,
  TEST_ADDRESS,
} from "./fake-cip30";

/*
 * The stand-in for the wallet calls proposed on issue #47. It does not verify the signature (its
 * header says so); what it does hold is tested here, so the screens are tried against the same
 * rules the real API is asked to have.
 */

const IMPORTER = { organisationId: "5e7e0d1b-0003-4000-8000-000000000003", role: "importer" };
const OTHER_IMPORTER = { organisationId: "5e7e0d1b-0009-4000-8000-000000000009", role: "importer" };
const EXPORTER = { organisationId: "5e7e0d1b-0002-4000-8000-000000000002", role: "exporter" };
const SIGNED = { signature: "5a".repeat(70), key: "6b".repeat(42) };

/**
 * Writes Bech32, so a test can make an address with a true checksum and an odd content. `spoil`
 * puts a letter Bech32 does not have ("b") at that place, and makes the checksum fit all the same.
 */
function bech32(prefix: string, bytes: number[], spoil?: number): string {
  const letters = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const polymod = (values: number[]) => {
    let check = 1;
    for (const value of values) {
      const top = check >>> 25;
      check = ((check & 0x1ffffff) << 5) ^ value;
      [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3].forEach((generator, bit) => {
        if ((top >>> bit) & 1) check ^= generator;
      });
    }
    return check;
  };
  const words: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      words.push((buffer >>> bits) & 31);
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) words.push((buffer << (5 - bits)) & 31);
  if (spoil !== undefined) words[spoil] = -1;
  const expanded = [
    ...[...prefix].map((c) => c.charCodeAt(0) >>> 5),
    0,
    ...[...prefix].map((c) => c.charCodeAt(0) & 31),
  ];
  const check = polymod([...expanded, ...words, 0, 0, 0, 0, 0, 0]) ^ 1;
  const checksum = Array.from({ length: 6 }, (_, index) => (check >>> (5 * (5 - index))) & 31);
  return `${prefix}1${[...words, ...checksum].map((word) => letters[word] ?? "b").join("")}`;
}
const KEY_BYTES = Array.from({ length: 28 }, () => 0xa1);
const STAKE_BYTES = Array.from({ length: 28 }, () => 0xc3);
/** An address with the given first byte: its high half is the kind of address, its low half the network. */
const addressWith = (header: number, prefix = "addr_test") =>
  bech32(prefix, [header, ...KEY_BYTES, ...STAKE_BYTES]);

function nonceFor(viewer = IMPORTER, address = TEST_ADDRESS): string {
  const outcome = walletChallenge(viewer, address);
  if (!outcome.ok) throw new Error(outcome.detail);
  return outcome.answer.nonce;
}

beforeEach(() => resetStore());
afterEach(() => vi.useRealTimers());

describe("paymentKeyHashOf", () => {
  it("reads the payment key hash of a test address held by a key", () => {
    expect(paymentKeyHashOf(TEST_ADDRESS)).toBe(PAYMENT_KEY);
    expect(paymentKeyHashOf(OTHER_ADDRESS)).toBe(OTHER_PAYMENT_KEY);
    expect(paymentKeyHashOf(ENTERPRISE_ADDRESS)).toBe(PAYMENT_KEY);
  });

  it("the test's own Bech32 writer agrees with the fixtures", () => {
    expect(addressWith(0x00)).toBe(TEST_ADDRESS);
    expect(bech32("addr_test", [0x60, ...KEY_BYTES])).toBe(ENTERPRISE_ADDRESS);
    expect(addressWith(0x01, "addr")).toBe(MAINNET_ADDRESS);
  });

  it("takes an address whose stake part is a script: the payment key is still a key", () => {
    expect(paymentKeyHashOf(addressWith(0x20))).toBe(PAYMENT_KEY);
  });

  it.each([
    ["the mainnet number under the test prefix", addressWith(0x01)],
    ["a script with a stake key", addressWith(0x10)],
    ["a script with a stake script", addressWith(0x30)],
    ["a script alone", bech32("addr_test", [0x70, ...KEY_BYTES])],
    ["a pointer address", addressWith(0x40)],
    ["a stake address", bech32("addr_test", [0xe0, ...KEY_BYTES])],
    ["a true checksum over too few bytes", bech32("addr_test", [0x60, ...KEY_BYTES.slice(1)])],
    ["a true checksum over one byte", bech32("addr_test", [0x60])],
    ["the prefix in capitals", `ADDR_TEST1${TEST_ADDRESS.slice(10)}`],
    [
      "a true checksum over far too many bytes",
      bech32("addr_test", [0x00, ...KEY_BYTES, ...STAKE_BYTES, ...STAKE_BYTES]),
    ],
    [
      "a letter Bech32 does not have, with a checksum made to fit",
      bech32("addr_test", [0x00, ...KEY_BYTES, ...STAKE_BYTES], 60),
    ],
    ["another prefix with a true checksum", addressWith(0x00, "addr_tset")],
  ])("gives nothing for %s", (_what, address) => {
    expect(paymentKeyHashOf(address)).toBeUndefined();
  });

  it.each([
    ["a mainnet address", MAINNET_ADDRESS],
    ["an address a script controls", SCRIPT_ADDRESS],
    [
      "an address with one letter changed",
      `${TEST_ADDRESS.slice(0, -1)}${TEST_ADDRESS.endsWith("q") ? "p" : "q"}`,
    ],
    ["an address in capitals", TEST_ADDRESS.toUpperCase()],
    ["a shortened address", TEST_ADDRESS.slice(0, 40)],
    ["a letter Bech32 does not have", TEST_ADDRESS.replace("q", "b")],
    ["a key hash", PAYMENT_KEY],
    ["nothing", ""],
    ["a very long value", `addr_test1${"q".repeat(400)}`],
  ])("gives nothing for %s", (_what, address) => {
    expect(paymentKeyHashOf(address)).toBeUndefined();
  });
});

describe("the challenge", () => {
  it("gives the importer a fresh hexadecimal nonce that the client accepts", () => {
    const first = walletChallenge(IMPORTER, TEST_ADDRESS);
    const second = walletChallenge(IMPORTER, TEST_ADDRESS);
    if (!first.ok || !second.ok) throw new Error("refused");

    expect(WalletChallengeSchema.safeParse(first.answer).success).toBe(true);
    expect(first.answer.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(second.answer.nonce).not.toBe(first.answer.nonce);
    expect(Date.parse(first.answer.expiresAt)).toBeGreaterThan(Date.now());
  });

  it("is for importers only", () => {
    expect(walletChallenge(EXPORTER, TEST_ADDRESS)).toMatchObject({ ok: false, reason: "forbidden" });
    expect(store().walletChallenges.size).toBe(0);
  });

  it.each([MAINNET_ADDRESS, SCRIPT_ADDRESS, "", 7, null, undefined, { address: TEST_ADDRESS }])(
    "refuses %j as an address",
    (address) => {
      expect(walletChallenge(IMPORTER, address)).toMatchObject({ ok: false, reason: "invalid" });
      expect(store().walletChallenges.size).toBe(0);
    },
  );

  it("drops expired nonces when a new one is asked for", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-09T10:00:00Z") });
    nonceFor();
    vi.setSystemTime(Date.parse("2026-12-09T10:05:00Z"));
    const fresh = nonceFor();
    expect([...store().walletChallenges.keys()]).toEqual([fresh]);
  });
});

describe("linking", () => {
  it("links the address's key to the organisation and shows it afterwards", () => {
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: null });

    const outcome = linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce: nonceFor(), ...SIGNED });
    if (!outcome.ok) throw new Error(outcome.detail);
    expect(LinkedWalletSchema.safeParse(outcome.answer).success).toBe(true);
    expect(outcome.answer).toMatchObject({ keyHash: PAYMENT_KEY, address: TEST_ADDRESS });
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: outcome.answer });
    // Another organisation sees nothing of it.
    expect(linkedWallet(OTHER_IMPORTER)).toEqual({ wallet: null });
  });

  it("a later link replaces the earlier one", () => {
    linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce: nonceFor(), ...SIGNED });
    linkWallet(IMPORTER, {
      address: OTHER_ADDRESS,
      nonce: nonceFor(IMPORTER, OTHER_ADDRESS),
      ...SIGNED,
    });
    expect(linkedWallet(IMPORTER).wallet).toMatchObject({ keyHash: OTHER_PAYMENT_KEY });
  });

  it("is for importers only", () => {
    const nonce = nonceFor();
    expect(linkWallet(EXPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "forbidden",
    });
    expect(linkedWallet(EXPORTER)).toEqual({ wallet: null });
  });

  it("takes a nonce once", () => {
    const nonce = nonceFor();
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED }).ok).toBe(true);
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
  });

  it("a nonce is spent by a failed try too", () => {
    const nonce = nonceFor();
    // Tried for another address: refused, and the nonce is gone.
    expect(linkWallet(IMPORTER, { address: OTHER_ADDRESS, nonce, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: null });
  });

  it("refuses a nonce given to another organisation", () => {
    const nonce = nonceFor(OTHER_IMPORTER);
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: null });
  });

  it("refuses a nonce that was never given", () => {
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce: "00".repeat(16), ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
  });

  it("refuses a nonce after five minutes, and takes it just before", () => {
    vi.useFakeTimers({ now: Date.parse("2026-12-09T10:00:00Z") });
    const late = nonceFor();
    const inTime = nonceFor();

    vi.setSystemTime(Date.parse("2026-12-09T10:04:59.999Z"));
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce: inTime, ...SIGNED }).ok).toBe(true);
    resetWallet();

    vi.setSystemTime(Date.parse("2026-12-09T10:05:00Z"));
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce: late, ...SIGNED })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: null });
  });

  it.each([
    ["no signature", { signature: undefined }],
    ["a signature that is not hexadecimal", { signature: "zz" }],
    ["an empty signature", { signature: "" }],
    ["a signature of half a byte", { signature: "abc" }],
    ["no key", { key: undefined }],
    ["a key that is not hexadecimal", { key: "COSE" }],
    ["a mainnet address", { address: MAINNET_ADDRESS }],
    ["a script's address", { address: SCRIPT_ADDRESS }],
    ["no address", { address: undefined }],
    ["a nonce that is not text", { nonce: 5 }],
  ])("refuses a link with %s, and does not spend the nonce on it", (_what, change) => {
    const nonce = nonceFor();
    expect(linkWallet(IMPORTER, { address: TEST_ADDRESS, nonce, ...SIGNED, ...change })).toMatchObject({
      ok: false,
      reason: "invalid",
    });
    expect(linkedWallet(IMPORTER)).toEqual({ wallet: null });
    expect(store().walletChallenges.has(nonce)).toBe(true);
  });
});

function resetWallet() {
  store().wallets.clear();
}

describe("the demo's request for test tUSD-D", () => {
  it("records the request and mints nothing", () => {
    const outcome = requestTusd(IMPORTER, TEST_ADDRESS);
    if (!outcome.ok) throw new Error(outcome.detail);

    expect(TusdRequestSchema.safeParse(outcome.answer).success).toBe(true);
    expect(outcome.answer.status).toBe("requested");
    expect(store().tusdRequests).toEqual([
      expect.objectContaining({
        id: outcome.answer.requestId,
        organisationId: IMPORTER.organisationId,
        address: TEST_ADDRESS,
      }),
    ]);
  });

  it("is for importers only", () => {
    expect(requestTusd(EXPORTER, TEST_ADDRESS)).toMatchObject({ ok: false, reason: "forbidden" });
    expect(store().tusdRequests).toEqual([]);
  });

  it.each([MAINNET_ADDRESS, SCRIPT_ADDRESS, "", undefined])("refuses %j as an address", (address) => {
    expect(requestTusd(IMPORTER, address)).toMatchObject({ ok: false, reason: "invalid" });
    expect(store().tusdRequests).toEqual([]);
  });
});
