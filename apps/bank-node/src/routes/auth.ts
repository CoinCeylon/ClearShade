/*
 * Officer sign-in, sign-out and the current session (#30). The basic set the console shell
 * needs to start; #39 adds roles on routes and the CSRF check.
 *
 *   POST /api/auth/sign-in   { email, password }  ->  { officer, csrfToken } and the cookie
 *   POST /api/auth/sign-out                        ->  204, the session is revoked
 *   GET  /api/me                                   ->  { officer, csrfToken }, or 401
 *
 * Sign-in gives one answer for every failure: an unknown email, a wrong password and a disabled
 * officer are the same 401 with the same text, and each does the same work: one argon2id
 * verification (against a stand-in hash when there is no officer) and one audit row. So neither
 * the answer nor the time taken says whether an email belongs to an officer.
 */
import { sql } from "drizzle-orm";
import type { FastifyInstance, FastifyReply } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";

import { hashPassword, verifyPassword } from "../auth/passwords.js";
import { createRateLimiter } from "../auth/rate-limit.js";
import type { Officer } from "../auth/sessions.js";
import { officers } from "../db/schema.js";
import { forbidden, ProblemError, rateLimited, unauthenticated } from "../http/errors.js";
import { CSRF_HEADER, sameSecret } from "../http/guard.js";

const SignInBody = z.strictObject({
  email: z.email().max(254),
  password: z.string().min(1).max(256),
});

/** Attempts per address, and per email, before sign-in answers 429. */
export const SIGN_IN_LIMITS = {
  perAddress: { limit: 30, windowMs: 5 * 60_000 },
  perEmail: { limit: 5, windowMs: 15 * 60_000 },
} as const;

const SIGN_IN_FAILED = "The email or the password is not right.";

export type AuthOptions = {
  /** Replaces argon2 verification in tests that count the work done. */
  verifyPassword?: (hash: string, password: string) => Promise<boolean>;
  now?: () => number;
};

export async function authRoutes(instance: FastifyInstance, options: AuthOptions): Promise<void> {
  const app = instance.withTypeProvider<ZodTypeProvider>();
  const { deps } = app;
  const sessions = app.officerSessions;
  const { name: cookieName, options: cookieOptions } = app.sessionCookie;
  const verify = options.verifyPassword ?? verifyPassword;
  const byAddress = createRateLimiter({
    ...SIGN_IN_LIMITS.perAddress,
    ...(options.now ? { now: options.now } : {}),
  });
  const byEmail = createRateLimiter({
    ...SIGN_IN_LIMITS.perEmail,
    ...(options.now ? { now: options.now } : {}),
  });

  // What an unknown email is verified against, so that it costs what a wrong password costs.
  // Nobody can sign in with it: it belongs to no officer.
  const standInHash = await hashPassword("no officer has this password");

  const answer = (reply: FastifyReply, officer: Officer, csrfToken: string) => {
    void reply.header("cache-control", "no-store");
    return { officer, csrfToken };
  };

  // These two write their own audit rows, with the officer and never the password.
  const own = { access: "public", audit: false } as const;

  // With CONSOLE_ORIGIN set, the session cookie is set for that host and no other.
  const consoleOrigin = app.config.CONSOLE_ORIGIN;
  const consoleHost = consoleOrigin === undefined ? undefined : new URL(consoleOrigin).host;

  app.post("/auth/sign-in", { config: own, schema: { body: SignInBody } }, async (request, reply) => {
    if (consoleHost !== undefined && request.headers.host !== consoleHost)
      throw forbidden(`Open this bank's console at ${consoleOrigin ?? ""} to sign in.`);
    const email = request.body.email.trim().toLowerCase();

    // The address first: an address over its limit cannot use up an officer's attempts.
    const address = byAddress.take(request.ip);
    if (!address.allowed) throw rateLimited(address.retryAfterSeconds);
    const attempts = byEmail.take(email);
    if (!attempts.allowed) throw rateLimited(attempts.retryAfterSeconds);

    const rows = await deps.db
      .select({
        id: officers.id,
        name: officers.name,
        email: officers.email,
        role: officers.role,
        passwordHash: officers.passwordHash,
        disabledAt: officers.disabledAt,
      })
      .from(officers)
      .where(sql`lower(${officers.email}) = ${email}`);
    const found = rows[0];
    const officer = found !== undefined && found.disabledAt === null ? found : undefined;

    // Exactly one verification on every path.
    const matches = await verify(officer?.passwordHash ?? standInHash, request.body.password);

    if (officer === undefined || !matches) {
      await deps.audit({
        actor: "anonymous",
        action: "officer.sign_in_failed",
        ...(officer ? { subject: officer.id } : {}),
        requestId: request.id,
      });
      throw unauthenticated(SIGN_IN_FAILED);
    }

    // A new session for every sign-in. One the browser still held is ended, so a session that
    // was open before the sign-in (on a shared machine, or planted) is worth nothing after it.
    await sessions.revoke(request.cookies[cookieName]);
    const { token, csrfToken } = await sessions.create(officer.id);
    await deps.audit({
      actor: officer.id,
      action: "officer.sign_in",
      subject: officer.id,
      requestId: request.id,
    });
    byEmail.reset(email);
    void reply.setCookie(cookieName, token, cookieOptions);
    return answer(
      reply,
      { id: officer.id, name: officer.name, email: officer.email, role: officer.role },
      csrfToken,
    );
  });

  app.post("/auth/sign-out", { config: own }, async (request, reply) => {
    const session = await sessions.find(request.cookies[cookieName]);
    // Another site must not be able to sign an officer out: with a session, the token is needed.
    if (session !== null && !sameSecret(request.headers[CSRF_HEADER], session.csrfToken))
      throw new ProblemError("csrf-failed", { detail: "This page is out of date. Reload it and try again." });
    await sessions.revoke(request.cookies[cookieName]);
    if (session !== null)
      await deps.audit({
        actor: session.officer.id,
        action: "officer.sign_out",
        subject: session.officer.id,
        requestId: request.id,
      });
    void reply.clearCookie(cookieName, { ...cookieOptions, maxAge: 0 });
    return reply.header("cache-control", "no-store").code(204).send();
  });

  app.get("/me", { config: { access: "public" } }, async (request, reply) => {
    // Public, so that "nobody is signed in" is a plain 401 from this handler.
    const session = await app.requireSession(request);
    return answer(reply, session.officer, session.csrfToken);
  });
}
