/*
 * A sample receiver for signed webhooks (issue #58). It checks the signature, ignores a repeat of
 * an event it has already printed, and prints each new event as one line.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";

import { verifyWebhook } from "@clearshade/shared";

const BODY_LIMIT = 1024 * 1024;

/** The bytes the API showed once, after the `whsec_` prefix. */
export function secretBytes(shown: string): Uint8Array {
  const raw = shown.startsWith("whsec_") ? shown.slice("whsec_".length) : shown;
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length === 0) throw new Error("the webhook secret is empty");
  return bytes;
}

export type Accepted = { status: 200; duplicate: boolean } | { status: 401 };

/**
 * Accepts one delivery. `seen` is the event ids already printed; a repeat is accepted and not
 * printed again.
 */
export function acceptWebhook(input: {
  secret: Uint8Array;
  rawBody: string;
  signature: string | undefined;
  eventId: string | undefined;
  nowSec: number;
  seen: Set<string>;
}): Accepted {
  if (
    input.signature === undefined ||
    !verifyWebhook(input.secret, input.rawBody, input.signature, input.nowSec)
  )
    return { status: 401 };
  const id = input.eventId ?? "";
  if (id !== "" && input.seen.has(id)) return { status: 200, duplicate: true };
  if (id !== "") input.seen.add(id);
  return { status: 200, duplicate: false };
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > BODY_LIMIT) {
        reject(new Error("body too large"));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export type Receiver = {
  port: number;
  close(): Promise<void>;
};

/** Listens for deliveries. Each new event is one JSON line passed to `write`. */
export function startWebhookReceiver(options: {
  secret: Uint8Array;
  port?: number;
  host?: string;
  now?: () => Date;
  write?: (line: string) => void;
}): Promise<Receiver> {
  const seen = new Set<string>();
  const now = options.now ?? (() => new Date());
  const write = options.write ?? ((line: string) => process.stdout.write(`${line}\n`));
  const server: Server = createServer((request, response) => {
    void (async () => {
      if (request.method !== "POST") {
        response.writeHead(404).end();
        return;
      }
      const rawBody = await readBody(request);
      const eventId = request.headers["clearshade-event-id"];
      const signature = request.headers["clearshade-signature"];
      const accepted = acceptWebhook({
        secret: options.secret,
        rawBody,
        signature: Array.isArray(signature) ? signature[0] : signature,
        eventId: Array.isArray(eventId) ? eventId[0] : eventId,
        nowSec: Math.floor(now().getTime() / 1000),
        seen,
      });
      if (accepted.status === 200 && !accepted.duplicate) write(rawBody);
      response.writeHead(accepted.status).end();
    })().catch(() => {
      if (!response.headersSent) response.writeHead(400).end();
    });
  });
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 0;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const address = server.address();
      const listening = address !== null && typeof address === "object" ? address.port : port;
      resolve({
        port: listening,
        close: () =>
          new Promise((done, fail) => {
            server.close((error) => (error === undefined ? done() : fail(error)));
          }),
      });
    });
  });
}
