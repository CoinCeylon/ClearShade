/*
 * A stand-in bank node, for building and showing the console before the real node exists.
 *
 * It serves the built console through the real console host (apps/bank-node/src/console-host.ts),
 * so the Content-Security-Policy, the page fallback and `GET /api/config` are the real ones. What
 * it fakes is the officer session: one fictional officer per bank, held in memory, gone when the
 * process stops. It is never deployed and no part of it is in the console's bundle.
 *
 * The real node now has all of this (#30, #39). The stand-in stays for work on the screens: it
 * needs no database, chain or wallet, and its story has every state a screen can show. What keeps
 * it honest is test/stand-in-contract.test.ts, which drives it with the console's own calls and
 * schemas, the same ones that drive the real node in apps/bank-node/test/console-contract.test.ts.
 *
 * This file is run by Node directly (type stripping), so it uses only syntax that can be erased.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { consoleConfigFromEnv, registerConsoleHost } from "@clearshade/bank-node/console-host";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { z } from "zod";

import { registerFinancing, type FinancingContext, type SharedRegistry } from "./stand-in-financing.ts";
import { createLoanBook, registerLoans } from "./stand-in-loans.ts";
import { registerSales } from "./stand-in-sales.ts";
import { problemBody } from "./stand-in-tx.ts";

/** The three banks of the demo. Fictional names, on addresses that exist only on this machine. */
export const STAND_IN_BANKS = {
  "bank-a": {
    displayName: "Bank A (Colombo)",
    roles: "lender",
    port: 4101,
    officer: {
      id: "officer-bank-a",
      name: "Nimali Perera",
      email: "officer@bank-a.example",
      role: "approver",
    },
  },
  "bank-b": {
    displayName: "Bank B (Colombo)",
    roles: "lender",
    port: 4102,
    officer: {
      id: "officer-bank-b",
      name: "Ruwan Jayasuriya",
      email: "officer@bank-b.example",
      role: "approver",
    },
  },
  "bank-c": {
    displayName: "Bank C (Hamburg)",
    roles: "importer-bank",
    port: 4103,
    officer: {
      id: "officer-bank-c",
      name: "Katrin Vogel",
      email: "officer@bank-c.example",
      role: "approver",
    },
  },
} as const;
export type StandInBankId = keyof typeof STAND_IN_BANKS;

export type StandInOptions = {
  bankId: StandInBankId;
  /** The officer's password for this run. Kept in memory only. */
  password: string;
  /** The folder made by `pnpm --filter @clearshade/bank-console build`. */
  consoleDist: string;
  /**
   * The one host name this node answers on, such as "bank-a.localhost:4101". A request for any
   * other name is sent there, so the session cookie is never set for plain "localhost", where the
   * browser would also send it to every other port on this machine.
   */
  canonicalHost?: string;
  /** For tests: the clock. */
  now?: () => number;
  /**
   * The stand-in for the registry on Midnight, shared by the banks of one run, so that one bank's
   * claim is what refuses the next bank. Without it the node has no financing screens' data.
   */
  registry?: SharedRegistry;
};

const SESSION_LIFE_MS = 8 * 60 * 60 * 1000;
const ATTEMPT_WINDOW_MS = 60_000;
const MAX_FAILED_ATTEMPTS = 5;

const SignInBody = z.strictObject({ email: z.string().max(320), password: z.string().max(256) });

type Session = { csrfToken: string; expiresAt: number };

const digest = (text: string) => createHash("sha256").update(text).digest();

function problem(reply: FastifyReply, status: number, reason: string, headers: Record<string, string> = {}) {
  return reply
    .code(status)
    .headers(headers)
    .header("cache-control", "no-store")
    .type("application/problem+json")
    .send(problemBody(status, reason));
}

/** One cookie name per bank, so three consoles open in one browser never read each other's. */
export const cookieName = (bankId: string) => `cs_${bankId.replaceAll("-", "_")}_session`;

function readCookie(request: FastifyRequest, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

export async function buildStandIn(options: StandInOptions): Promise<FastifyInstance> {
  const bank = STAND_IN_BANKS[options.bankId];
  const now = options.now ?? Date.now;
  const cookie = cookieName(options.bankId);
  const sessions = new Map<string, Session>();
  const failures = new Map<string, number[]>();
  const expected = { email: digest(bank.officer.email), password: digest(options.password) };

  const app = Fastify();

  if (options.canonicalHost) {
    const host = options.canonicalHost;
    app.addHook("onRequest", async (request, reply) => {
      if (request.headers.host !== host) return reply.redirect(`http://${host}${request.url}`, 308);
    });
  }

  // As on the real node: nothing a screen reads may be kept by a browser or anything in between.
  app.addHook("onSend", async (request, reply, payload) => {
    if (request.url.startsWith("/api/") && !reply.hasHeader("cache-control"))
      void reply.header("cache-control", "no-store");
    return payload;
  });

  await registerConsoleHost(app, {
    config: consoleConfigFromEnv({
      BANK_ID: options.bankId,
      BANK_DISPLAY_NAME: bank.displayName,
      BANK_ROLES: bank.roles,
    }),
    consoleDist: options.consoleDist,
  });

  function sessionOf(request: FastifyRequest): Session | undefined {
    const id = readCookie(request, cookie);
    const session = id ? sessions.get(id) : undefined;
    if (!id || !session) return undefined;
    if (session.expiresAt <= now()) {
      sessions.delete(id);
      return undefined;
    }
    return session;
  }

  const answer = (session: Session) => ({ officer: bank.officer, csrfToken: session.csrfToken });

  app.get("/api/me", (request, reply) => {
    const session = sessionOf(request);
    reply.header("cache-control", "no-store");
    return session ? answer(session) : problem(reply, 401, "Not signed in");
  });

  app.post("/api/auth/sign-in", (request, reply) => {
    reply.header("cache-control", "no-store");

    const recent = (failures.get(request.ip) ?? []).filter((at) => at > now() - ATTEMPT_WINDOW_MS);
    failures.set(request.ip, recent);
    if (recent.length >= MAX_FAILED_ATTEMPTS) {
      const wait = Math.max(1, Math.ceil((recent[0]! + ATTEMPT_WINDOW_MS - now()) / 1000));
      return problem(reply, 429, "Too many attempts", { "retry-after": String(wait) });
    }

    const body = SignInBody.safeParse(request.body);
    if (!body.success) return problem(reply, 400, "Email and password are required");

    // Both are compared every time, and in constant time, so the answer says nothing about which was wrong.
    const emailRight = timingSafeEqual(digest(body.data.email.trim().toLowerCase()), expected.email);
    const passwordRight = timingSafeEqual(digest(body.data.password), expected.password);
    if (!emailRight || !passwordRight) {
      recent.push(now());
      return problem(reply, 401, "Email or password is incorrect");
    }

    failures.delete(request.ip);
    const id = randomBytes(32).toString("base64url");
    const session = { csrfToken: randomBytes(32).toString("base64url"), expiresAt: now() + SESSION_LIFE_MS };
    sessions.set(id, session);
    // Host-only (no Domain), never readable by script, never sent from another site. The real node
    // adds `Secure`, which a browser would refuse on this machine's plain http.
    reply.header(
      "set-cookie",
      `${cookie}=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_LIFE_MS / 1000}`,
    );
    return answer(session);
  });

  app.post("/api/auth/sign-out", (request, reply) => {
    const session = sessionOf(request);
    if (session) {
      const sent = request.headers["x-csrf-token"];
      const right = typeof sent === "string" && timingSafeEqual(digest(sent), digest(session.csrfToken));
      if (!right) return problem(reply, 403, "This page is out of date. Reload it and try again.");
      sessions.delete(readCookie(request, cookie)!);
    }
    reply.header("set-cookie", `${cookie}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return reply.code(204).send();
  });

  if (options.registry) {
    const book = createLoanBook(options.bankId, now());
    // True when an officer is signed in and, for a write, sent the CSRF token. Otherwise it answers.
    const officer: FinancingContext["officer"] = (request, reply, write) => {
      const session = sessionOf(request);
      if (!session) {
        void problem(reply, 401, "Not signed in");
        return false;
      }
      const sent = request.headers["x-csrf-token"];
      if (write && !(typeof sent === "string" && timingSafeEqual(digest(sent), digest(session.csrfToken)))) {
        void problem(reply, 403, "This page is out of date. Reload it and try again.");
        return false;
      }
      return true;
    };
    const shared = { bankId: options.bankId, now, registry: options.registry, officer };
    registerFinancing(app, { ...shared, onLoan: book.add });
    registerLoans(app, { ...shared, book });
    const bankNames = Object.fromEntries(
      Object.entries(STAND_IN_BANKS).map(([id, { displayName }]) => [id, displayName]),
    );
    registerSales(app, { ...shared, book, bankNames });
  }

  return app;
}
