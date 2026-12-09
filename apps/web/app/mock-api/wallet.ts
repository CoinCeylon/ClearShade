import { randomBytes, randomUUID } from "node:crypto";

import { iso, store, type Viewer } from "./store";

/*
 * STAND-IN for the importer's wallet calls proposed on issue #47: linking a wallet to the
 * organisation, and the demo's request for test tUSD-D. Delete with the rest of this folder.
 *
 * What it does NOT do: it does not verify the wallet's signature. It checks that the nonce is one it
 * gave to this organisation for this address, that it is used once and in time, and that the
 * signature and key look like hexadecimal COSE values. The real API must verify the CIP-8
 * signature against the address. And no tUSD-D is minted: a request is only recorded.
 */

const BECH32 = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATORS = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

function polymod(values: number[]): number {
  let check = 1;
  for (const value of values) {
    const top = check >>> 25;
    check = ((check & 0x1ffffff) << 5) ^ value;
    GENERATORS.forEach((generator, bit) => {
      if ((top >>> bit) & 1) check ^= generator;
    });
  }
  return check;
}

/** The bytes of a Bech32 string with the given prefix, or undefined if it is not one. */
function bech32Bytes(text: string, prefix: string): Buffer | undefined {
  if (!text.startsWith(`${prefix}1`) || text.length > 130) return undefined;
  // Capitals are not in the alphabet, so an address in capitals is refused here too.
  const words = [...text.slice(prefix.length + 1)].map((letter) => BECH32.indexOf(letter));
  if (words.length < 7 || words.includes(-1)) return undefined;
  const expanded = [
    ...[...prefix].map((letter) => letter.charCodeAt(0) >>> 5),
    0,
    ...[...prefix].map((letter) => letter.charCodeAt(0) & 31),
  ];
  if (polymod([...expanded, ...words]) !== 1) return undefined;

  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const word of words.slice(0, -6)) {
    buffer = (buffer << 5) | word;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/**
 * The payment key hash of a test-network address that a payment key controls (a base or an
 * enterprise address), or undefined for anything else: mainnet, a script, a stake address.
 */
export function paymentKeyHashOf(address: string): string | undefined {
  const bytes = bech32Bytes(address, "addr_test");
  if (!bytes || bytes.length < 29) return undefined;
  const header = bytes[0]!;
  const type = header >>> 4;
  const network = header & 0x0f;
  // 0: key and stake key. 2: key and stake script. 6: key alone.
  if (network !== 0 || ![0, 2, 6].includes(type)) return undefined;
  return bytes.subarray(1, 29).toString("hex");
}

export type StoredWallet = { keyHash: string; address: string; linkedAt: number };
export type StoredChallenge = { organisationId: string; address: string; expiresAt: number };
export type StoredTusdRequest = { id: string; organisationId: string; address: string; at: number };

const CHALLENGE_LIFE = 5 * 60_000;
const HEX = /^(?:[0-9a-f]{2})+$/;

const walletView = (wallet: StoredWallet) => ({
  keyHash: wallet.keyHash,
  address: wallet.address,
  linkedAt: iso(wallet.linkedAt),
});

export function linkedWallet(viewer: Viewer) {
  const wallet = store().wallets.get(viewer.organisationId);
  return { wallet: wallet ? walletView(wallet) : null };
}

type Refused = { ok: false; reason: "forbidden" | "invalid" | "conflict"; detail: string };

const onlyImporter = (viewer: Viewer): Refused | undefined =>
  viewer.role === "importer"
    ? undefined
    : { ok: false, reason: "forbidden", detail: "Only an importer links a wallet." };

export function walletChallenge(
  viewer: Viewer,
  address: unknown,
): { ok: true; answer: { nonce: string; expiresAt: string } } | Refused {
  const refused = onlyImporter(viewer);
  if (refused) return refused;
  if (typeof address !== "string" || paymentKeyHashOf(address) === undefined)
    return { ok: false, reason: "invalid", detail: "The address is not a Preprod payment address." };
  const now = Date.now();
  const data = store();
  for (const [nonce, challenge] of data.walletChallenges)
    if (challenge.expiresAt <= now) data.walletChallenges.delete(nonce);
  const nonce = randomBytes(16).toString("hex");
  data.walletChallenges.set(nonce, {
    organisationId: viewer.organisationId,
    address,
    expiresAt: now + CHALLENGE_LIFE,
  });
  return { ok: true, answer: { nonce, expiresAt: iso(now + CHALLENGE_LIFE) } };
}

export function linkWallet(
  viewer: Viewer,
  body: Record<string, unknown>,
): { ok: true; answer: ReturnType<typeof walletView> } | Refused {
  const refused = onlyImporter(viewer);
  if (refused) return refused;
  const { address, nonce, signature, key } = body;
  const keyHash = typeof address === "string" ? paymentKeyHashOf(address) : undefined;
  if (
    typeof address !== "string" ||
    keyHash === undefined ||
    typeof nonce !== "string" ||
    typeof signature !== "string" ||
    typeof key !== "string" ||
    !HEX.test(signature) ||
    !HEX.test(key)
  )
    return { ok: false, reason: "invalid", detail: "Expected address, nonce, signature and key." };

  const data = store();
  const challenge = data.walletChallenges.get(nonce);
  // A nonce is good once, whatever the outcome.
  data.walletChallenges.delete(nonce);
  if (
    !challenge ||
    challenge.organisationId !== viewer.organisationId ||
    challenge.address !== address ||
    challenge.expiresAt <= Date.now()
  )
    return { ok: false, reason: "conflict", detail: "The nonce is unknown, used or expired. Start again." };

  const wallet: StoredWallet = { keyHash, address, linkedAt: Date.now() };
  data.wallets.set(viewer.organisationId, wallet);
  return { ok: true, answer: walletView(wallet) };
}

/** Demo only: records a request for test tUSD-D. Bank C's node would mint; here nothing is minted. */
export function requestTusd(
  viewer: Viewer,
  address: unknown,
): { ok: true; answer: { requestId: string; status: "requested" } } | Refused {
  const refused = onlyImporter(viewer);
  if (refused) return refused;
  if (typeof address !== "string" || paymentKeyHashOf(address) === undefined)
    return { ok: false, reason: "invalid", detail: "The address is not a Preprod payment address." };
  const request: StoredTusdRequest = {
    id: randomUUID(),
    organisationId: viewer.organisationId,
    address,
    at: Date.now(),
  };
  store().tusdRequests.push(request);
  return { ok: true, answer: { requestId: request.id, status: "requested" } };
}
