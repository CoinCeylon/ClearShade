/*
 * Messages between two banks' nodes (#39, step 6): the terms of a Mode A sale go from the
 * lender's node to the importer's bank's node and nowhere else. The platform never sees them.
 *
 * Each message is authenticated with HMAC-SHA-256 under a secret the two banks share, over the
 * sender's ID, the time and the body in canonical JSON (RFC 8785), so the same message hashes
 * the same on both sides whatever the order of its keys. A message older than five minutes, or
 * dated more than five minutes ahead, is refused: a recording of one cannot be played again later.
 */
import { createHmac } from "node:crypto";
import { readFileSync, statSync } from "node:fs";

import { canonicalJson, fromHex } from "@clearshade/shared";
import { z } from "zod";

import { sameSecret } from "../http/guard.js";
import type { Fetch } from "../platform/client.js";
import type { Scrubber } from "../scrubber.js";
import type { Peer } from "./context.js";

export const PEER_HEADERS = {
  id: "x-peer-id",
  timestamp: "x-peer-timestamp",
  signature: "x-peer-signature",
} as const;
export const PEER_MAX_AGE_MS = 5 * 60_000;

const PeersFile = z.strictObject({
  peers: z.array(
    z.strictObject({
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
      name: z.string().trim().min(1).max(120),
      keyHash: z
        .string()
        .regex(/^[0-9a-f]{56}$/)
        .optional(),
      url: z.url({ protocol: /^https?$/ }),
      secret: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  ),
});

export class PeersError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PeersError";
  }
}

/**
 * Reads `.keys/<bank>/peer-secrets.json`. The file must be readable by its owner only; an error
 * names the file and never its content. Every secret is registered with the scrubber.
 */
export function loadPeers(
  path: string,
  scrubber: Scrubber,
  checkModes = process.platform !== "win32",
): Peer[] {
  let text: string;
  try {
    const stats = statSync(path);
    if (checkModes && (stats.mode & 0o077) !== 0)
      throw new PeersError(`${path}: readable by others. Run: chmod 600 on it.`);
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (error instanceof PeersError) throw error;
    throw new PeersError(`${path}: missing or unreadable (the peer secrets file).`);
  }
  let parsed;
  try {
    parsed = PeersFile.safeParse(JSON.parse(text));
  } catch {
    parsed = undefined;
  }
  if (!parsed?.success) throw new PeersError(`${path}: not a peer secrets file.`);
  const ids = new Set(parsed.data.peers.map((peer) => peer.id));
  if (ids.size !== parsed.data.peers.length) throw new PeersError(`${path}: a peer is listed twice.`);
  return parsed.data.peers.map(({ secret, url, keyHash, ...peer }) => {
    const bytes = fromHex(secret);
    scrubber.addBytes(bytes);
    return { ...peer, url: url.replace(/\/+$/, ""), secret: bytes, ...(keyHash ? { keyHash } : {}) };
  });
}

/** The HMAC of one message, in hexadecimal. */
export function peerSignature(
  secret: Uint8Array,
  senderId: string,
  timestampMs: number,
  body: unknown,
): string {
  return createHmac("sha256", secret)
    .update(`${senderId}\n${timestampMs}\n${canonicalJson(body)}`)
    .digest("hex");
}

export type PeerRefusal = "unknown_peer" | "bad_timestamp" | "stale" | "bad_signature";

/** Who sent a message, or why it is refused. Constant-time on the signature. */
export function verifyPeerMessage(
  peers: readonly Peer[],
  headers: Record<string, unknown>,
  body: unknown,
  nowMs: number,
): { ok: true; peer: Peer } | { ok: false; reason: PeerRefusal } {
  const peer = peers.find((candidate) => candidate.id === headers[PEER_HEADERS.id]);
  const stamp = headers[PEER_HEADERS.timestamp];
  if (typeof stamp !== "string" || !/^\d{13}$/.test(stamp)) return { ok: false, reason: "bad_timestamp" };
  const timestamp = Number(stamp);
  if (Math.abs(nowMs - timestamp) > PEER_MAX_AGE_MS) return { ok: false, reason: "stale" };
  // An unknown sender is checked against a secret nobody has, so both refusals cost the same.
  const secret = peer?.secret ?? new Uint8Array(32);
  const expected = peerSignature(secret, peer?.id ?? "", timestamp, body);
  if (!sameSecret(headers[PEER_HEADERS.signature], expected) || peer === undefined)
    return { ok: false, reason: peer === undefined ? "unknown_peer" : "bad_signature" };
  return { ok: true, peer };
}

export class PeerUnavailable extends Error {
  constructor(reason: string) {
    super(`the other bank's node did not take the message: ${reason}`);
    this.name = "PeerUnavailable";
  }
}

/** Sends one authenticated message to a peer node. Throws `PeerUnavailable`. */
export async function sendToPeer(
  input: { self: string; peer: Peer; path: string; body: unknown; nowMs: number },
  fetcher: Fetch = fetch,
): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(`${input.peer.url}${input.path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [PEER_HEADERS.id]: input.self,
        [PEER_HEADERS.timestamp]: String(input.nowMs),
        [PEER_HEADERS.signature]: peerSignature(input.peer.secret, input.self, input.nowMs, input.body),
      },
      body: JSON.stringify(input.body),
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
  } catch (error) {
    throw new PeerUnavailable(error instanceof Error ? error.name : "no connection");
  }
  if (!response.ok) throw new PeerUnavailable(`HTTP ${response.status}`);
}
