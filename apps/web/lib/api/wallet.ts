import { z } from "zod";

import { api, post } from "./client";
import { KEY_HASH } from "./titles";

/*
 * Linking the importer's wallet to its organisation, and the demo's request for test tUSD-D
 * (issue #47).
 *
 * TODO(#43, #32): none of these calls is in DESIGN §8.2 yet. They are the shapes proposed on issue
 * #47; confirm them and add them to the OpenAPI when the API has them.
 *
 * Linking proves that whoever is signed in controls the wallet's key: the server gives a nonce, the
 * wallet signs one line of text that holds it (CIP-30 `signData`, a CIP-8 signature), and the
 * server checks the signature against the address. A data signature cannot be replayed as a
 * transaction signature: CIP-8 signs a different structure.
 */

const NONCE = /^[0-9a-f]{32,64}$/;

export const LinkedWalletSchema = z.object({
  keyHash: z.string().regex(KEY_HASH),
  address: z.string(),
  linkedAt: z.iso.datetime(),
});
export type LinkedWallet = z.infer<typeof LinkedWalletSchema>;

/** The wallet key the caller's organisation is linked to, or null when it has linked none. */
export async function getLinkedWallet(signal?: AbortSignal): Promise<LinkedWallet | null> {
  return z
    .object({ wallet: LinkedWalletSchema.nullable() })
    .parse(await api<unknown>("/v1/me/wallet", signal ? { signal } : {})).wallet;
}

export const WalletChallengeSchema = z.object({
  /** Hexadecimal only: the server chooses nothing else of what the wallet signs. */
  nonce: z.string().regex(NONCE),
  expiresAt: z.iso.datetime(),
});
export type WalletChallenge = z.infer<typeof WalletChallengeSchema>;

export async function requestWalletChallenge(address: string): Promise<WalletChallenge> {
  return WalletChallengeSchema.parse(await post<unknown>("/v1/me/wallet/challenge", { address }));
}

/**
 * The line the wallet shows the user and signs. This app writes it, not the server, so the server
 * cannot have the user sign a sentence of its choosing; the server builds the same line to check
 * the signature.
 */
export function linkMessage(organisationId: string, address: string, nonce: string): string {
  return `ClearShade: link wallet ${address} to organisation ${organisationId}. Nonce: ${nonce}`;
}

export type WalletLink = {
  address: string;
  nonce: string;
  /** COSE_Sign1, hexadecimal. */
  signature: string;
  /** COSE_Key, hexadecimal: the public key. */
  key: string;
};

export async function linkWallet(link: WalletLink): Promise<LinkedWallet> {
  return LinkedWalletSchema.parse(await post<unknown>("/v1/me/wallet", link));
}

export const TusdRequestSchema = z.object({ requestId: z.string(), status: z.string() });
export type TusdRequest = z.infer<typeof TusdRequestSchema>;

/**
 * Demo only: asks the platform to pass a request for test tUSD-D to Bank C (Hamburg), whose node
 * mints it to the address. The API has this call only when it runs with DEMO_MODE.
 */
export async function requestTestTusd(address: string, idempotencyKey: string): Promise<TusdRequest> {
  return TusdRequestSchema.parse(
    await post<unknown>("/v1/demo/tusd-requests", { address }, { idempotencyKey }),
  );
}
