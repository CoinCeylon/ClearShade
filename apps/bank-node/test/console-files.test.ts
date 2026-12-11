/*
 * The files the console API reads or writes besides the base's (#39): the peer secrets file,
 * the loan system's API key, and the OpenAPI document. No database, no network.
 */
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { OPENAPI_PATH, openApiDocument } from "../src/cli/openapi.js";
import {
  loadPeers,
  PEER_MAX_AGE_MS,
  PeersError,
  peerSignature,
  verifyPeerMessage,
} from "../src/console/peers.js";
import { createScrubber } from "../src/scrubber.js";
import { readSecretFile, SecretsError } from "../src/secrets.js";

/** Fixed test bytes, not a secret of anything: one byte repeated. */
const PEER_SECRET_HEX = "5a".repeat(32);
const LOAN_KEY = "test-only-loan-system-key-0123456789";

const dir = mkdtempSync(join(tmpdir(), "bank-node-console-files-"));
let count = 0;
function file(content: string, mode = 0o600): string {
  count += 1;
  const path = join(dir, `file-${count}`);
  writeFileSync(path, content, { mode });
  chmodSync(path, mode);
  return path;
}

const peer = (over: Record<string, unknown> = {}) => ({
  id: "bank-c",
  name: "Bank C (Hamburg)",
  url: "http://bank-c.localhost:4103/",
  secret: PEER_SECRET_HEX,
  ...over,
});

/** The error a call ends with. */
function thrown(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("nothing was thrown");
}

describe("the peer secrets file", () => {
  it("gives each peer with its secret as bytes, and tells the scrubber every secret", () => {
    const scrubber = createScrubber();
    const peers = loadPeers(
      file(
        JSON.stringify({
          peers: [
            peer(),
            peer({
              id: "bank-b",
              name: "Bank B (Colombo)",
              url: "https://bank-b.example",
              keyHash: "ab".repeat(28),
            }),
          ],
        }),
      ),
      scrubber,
    );
    expect(peers).toEqual([
      {
        id: "bank-c",
        name: "Bank C (Hamburg)",
        url: "http://bank-c.localhost:4103",
        secret: new Uint8Array(32).fill(0x5a),
      },
      {
        id: "bank-b",
        name: "Bank B (Colombo)",
        url: "https://bank-b.example",
        secret: new Uint8Array(32).fill(0x5a),
        keyHash: "ab".repeat(28),
      },
    ]);
    expect(scrubber.holds(`a line with ${PEER_SECRET_HEX} in it`)).toBe(true);
  });

  it.each([
    ["is missing", () => join(dir, "not-there.json"), "missing or unreadable (the peer secrets file)."],
    [
      "is readable by others",
      () => file(JSON.stringify({ peers: [peer()] }), 0o644),
      "readable by others. Run: chmod 600 on it.",
    ],
    ["is not JSON", () => file(`{ "peers": [ ${PEER_SECRET_HEX}`), "not a peer secrets file."],
    [
      "has a secret of the wrong length",
      () => file(JSON.stringify({ peers: [peer({ secret: `${PEER_SECRET_HEX}5a` })] })),
      "not a peer secrets file.",
    ],
    [
      "has a field nobody reads",
      () => file(JSON.stringify({ peers: [peer({ note: "x" })] })),
      "not a peer secrets file.",
    ],
    [
      "has an address that is not http",
      () => file(JSON.stringify({ peers: [peer({ url: "ftp://bank-c.localhost" })] })),
      "not a peer secrets file.",
    ],
    [
      "names a peer twice",
      () => file(JSON.stringify({ peers: [peer(), peer()] })),
      "a peer is listed twice.",
    ],
  ])("is refused when it %s, and the error names the file and never its content", (_case, write, reason) => {
    const path = write();
    const error = thrown(() => loadPeers(path, createScrubber(), true));
    expect(error).toBeInstanceOf(PeersError);
    expect(error.message).toBe(`${path}: ${reason}`);
    expect(error.message).not.toContain(PEER_SECRET_HEX);
  });
});

describe("a message from another bank's node", () => {
  const secret = new Uint8Array(32).fill(0x5a);
  const peers = [{ id: "bank-a", name: "Bank A (Colombo)", url: "http://bank-a.localhost:4101", secret }];
  const now = 1_797_000_000_000;
  const body = { titleId: "ab".repeat(32), terms: { price: 5, currency: "USD" } };
  const headers = (over: Record<string, unknown> = {}) => ({
    "x-peer-id": "bank-a",
    "x-peer-timestamp": String(now),
    "x-peer-signature": peerSignature(secret, "bank-a", now, body),
    ...over,
  });

  it("is taken when the sender is known, the time is near and the HMAC is right", () => {
    expect(verifyPeerMessage(peers, headers(), body, now)).toEqual({ ok: true, peer: peers[0] });
    // The order of the keys does not matter: the HMAC is over canonical JSON.
    const reordered = { terms: { currency: "USD", price: 5 }, titleId: "ab".repeat(32) };
    expect(verifyPeerMessage(peers, headers(), reordered, now + PEER_MAX_AGE_MS).ok).toBe(true);
  });

  it.each([
    ["a sender nobody knows", headers({ "x-peer-id": "bank-z" }), body, now, "unknown_peer"],
    ["no sender", headers({ "x-peer-id": undefined }), body, now, "unknown_peer"],
    ["no time", headers({ "x-peer-timestamp": undefined }), body, now, "bad_timestamp"],
    ["a time in seconds", headers({ "x-peer-timestamp": "1797000000" }), body, now, "bad_timestamp"],
    ["a message older than five minutes", headers(), body, now + PEER_MAX_AGE_MS + 1, "stale"],
    ["a message dated ahead", headers(), body, now - PEER_MAX_AGE_MS - 1, "stale"],
    ["no signature", headers({ "x-peer-signature": undefined }), body, now, "bad_signature"],
    [
      "a signature under another secret",
      headers({ "x-peer-signature": peerSignature(new Uint8Array(32).fill(1), "bank-a", now, body) }),
      body,
      now,
      "bad_signature",
    ],
    ["a body that was changed", headers(), { ...body, titleId: "cd".repeat(32) }, now, "bad_signature"],
    [
      "another time under the same signature",
      headers({ "x-peer-timestamp": String(now + 1) }),
      body,
      now,
      "bad_signature",
    ],
  ])("is refused with %s", (_case, given, sent, at, reason) => {
    expect(verifyPeerMessage(peers, given, sent, at)).toEqual({ ok: false, reason });
  });
});

describe("the loan system's API key file", () => {
  const read = (path: string) =>
    readSecretFile(path, "the loan system's API key", createScrubber(), { minLength: 32, checkModes: true });

  it("is read without its line end, and the scrubber is told", () => {
    const scrubber = createScrubber();
    const key = readSecretFile(file(`${LOAN_KEY}\n`), "the loan system's API key", scrubber, {
      minLength: 32,
      checkModes: true,
    });
    expect(key).toBe(LOAN_KEY);
    expect(scrubber.holds(`authorization: Bearer ${LOAN_KEY}`)).toBe(true);
  });

  it.each([
    ["is missing", () => join(dir, "no-key"), "missing (the loan system's API key)."],
    ["is a folder", () => dir, "not a file (the loan system's API key)."],
    ["is readable by others", () => file(LOAN_KEY, 0o640), "readable by others. Run: chmod 600 on it."],
    [
      "is too short",
      () => file(LOAN_KEY.slice(0, 31)),
      "shorter than 32 characters (the loan system's API key).",
    ],
  ])("is refused when it %s, and the error never holds the key", (_case, write, reason) => {
    const path = write();
    const error = thrown(() => read(path));
    expect(error).toBeInstanceOf(SecretsError);
    expect(error.message).toContain(`${path}: ${reason}`);
    expect(error.message).not.toContain(LOAN_KEY.slice(0, 31));
  });
});

type Operation = {
  tags?: string[];
  parameters?: { name: string; in: string; required?: boolean }[];
  requestBody?: unknown;
  responses?: Record<string, unknown>;
};
type Document = {
  openapi: string;
  info: { title: string; version: string };
  tags: { name: string }[];
  paths: Record<string, Record<string, Operation>>;
  components: { securitySchemes: Record<string, unknown> };
};

describe("openapi_document", () => {
  // Building the document registers every route of the node once. A slow runner needs more than
  // the default five seconds for it; nothing here waits on anything.
  const LIMIT_MS = 60_000;

  it(
    "is OpenAPI 3.1, and the committed file is what the routes give now",
    async () => {
      const document = (await openApiDocument()) as Document;
      expect(document.openapi).toBe("3.1.0");
      expect(document.info.title).toBe("ClearShade bank node API");
      // After a change to a route: pnpm --filter @clearshade/bank-node openapi
      expect(JSON.parse(readFileSync(OPENAPI_PATH, "utf8"))).toEqual(JSON.parse(JSON.stringify(document)));
    },
    LIMIT_MS,
  );

  it(
    "describes every route under /api but itself, each with its parameters and an answer",
    async () => {
      const document = (await openApiDocument()) as Document;
      const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({ path, method, operation })),
      );
      const names = operations
        .filter(({ method }) => method !== "options" && method !== "head")
        .map(({ method, path }) => `${method.toUpperCase()} ${path}`)
        .sort();
      expect(names).toEqual(
        [
          "GET /api/alerts",
          "GET /api/claims",
          "GET /api/config",
          "GET /api/inbox",
          "GET /api/inbox/{id}/due-diligence",
          "GET /api/listings/pending",
          "GET /api/loans/{id}",
          "GET /api/me",
          "GET /api/mode-a",
          "GET /api/portfolio",
          "GET /api/sagas/{id}",
          "GET /api/sagas/{id}/stream",
          "GET /api/booking/loans/{reference}",
          "GET /healthz",
          "GET /readyz",
          "POST /api/alerts/{id}/ack",
          "POST /api/auth/sign-in",
          "POST /api/auth/sign-out",
          "POST /api/booking/loans",
          "POST /api/booking/loans/{reference}/close",
          "POST /api/booking/shipments/check",
          "POST /api/claims/{id}/release",
          "POST /api/claims/{id}/renew",
          "POST /api/demo/tusd-mint",
          "POST /api/inbox/{id}/approve",
          "POST /api/inbox/{id}/decline",
          "POST /api/listings/{id}/approve",
          "POST /api/listings/{id}/cancel",
          "POST /api/loans/{id}/enforce",
          "POST /api/loans/{id}/release-pledge",
          "POST /api/mode-a/{id}/confirm-payment",
          "POST /api/mode-a/{id}/sign-release",
          "POST /api/peer/mode-a-terms",
          "POST /api/reconcile",
          "POST /api/shipments/check",
        ].sort(),
      );

      const tags = new Set(document.tags.map((tag) => tag.name));
      for (const { path, operation } of operations) {
        expect(Object.keys(operation.responses ?? {}), path).not.toEqual([]);
        for (const tag of operation.tags ?? []) expect(tags, path).toContain(tag);
        // Every {name} in the path is a required path parameter of the operation.
        const inPath = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1]);
        const declared = (operation.parameters ?? [])
          .filter((parameter) => parameter.in === "path" && parameter.required === true)
          .map((parameter) => parameter.name);
        expect(declared.sort(), path).toEqual(inPath.sort());
      }
      // Every reference in the document points at something in it.
      const text = JSON.stringify(document);
      for (const match of text.matchAll(/"\$ref":"([^"]+)"/g)) {
        const target = (match[1] ?? "").replace(/^#\//, "").split("/");
        let node: unknown = document;
        for (const key of target) node = (node as Record<string, unknown> | undefined)?.[key];
        expect(node, match[1]).toBeDefined();
      }
      expect(Object.keys(document.components.securitySchemes).sort()).toEqual(["loanSystemKey", "session"]);
    },
    LIMIT_MS,
  );

  it(
    "holds no value of the environment it was built in",
    async () => {
      const text = JSON.stringify(await openApiDocument());
      // The builder's placeholders are not secrets, and even they stay out of the document.
      expect(text).not.toContain("placeholder");
      expect(text).not.toContain(Buffer.alloc(32).toString("base64"));
    },
    LIMIT_MS,
  );
});
