/*
 * Sign-in, sign-out and the current session (DESIGN §8.2, §8.1).
 *
 *   POST /v1/auth/sign-in        email and password; sets the session cookie; 204
 *   POST /v1/auth/sign-out       ends the session and clears the cookie; 204
 *   GET  /v1/auth/session        who is signed in, and the CSRF token for this session
 *   GET  /v1/auth/demo-users     only when DEMO_MODE=true: the seeded demo users
 *   POST /v1/auth/demo-sign-in   only when DEMO_MODE=true: sign in as one of them, no password
 *
 * Sign-in gives one answer, the same 401, for an unknown email, a wrong password and a disabled
 * user, and takes the same time for each: an unknown email is checked against a made-up hash.
 * The session cookie is HttpOnly, SameSite=Strict and Secure; the token in it is never stored,
 * returned in a body or logged.
 */
import { randomBytes } from "node:crypto";

import type { FastifyReply, FastifyRequest } from "fastify";
import type { FastifyPluginCallbackZod } from "fastify-type-provider-zod";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import { writeAudit } from "../../auth/audit.js";
import { csrfTokenFor } from "../../auth/csrf.js";
import { hashPassword, needsRehash, verifyPassword } from "../../auth/password.js";
import { LIMITS, MINUTE_MS } from "../../auth/rate-limit.js";
import {
  createSession,
  revokeSession,
  SESSION_ABSOLUTE_MS,
  SESSION_COOKIE,
  sessionCookieOptions,
} from "../../auth/sessions.js";
import { memberships, organisations, users } from "../../db/schema.js";
import { SEED_USERS } from "../../db/seed.js";
import { forbidden, problemResponses, unauthenticated, validationError } from "../../errors.js";

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

const SignIn = z.strictObject({
  email: z.email().max(254),
  password: z.string().min(PASSWORD_MIN).max(PASSWORD_MAX),
  /** Needed only by a user who belongs to more than one organisation. */
  organisationId: z.uuid().optional().describe("For a user who belongs to several organisations."),
});

const DemoSignIn = z.strictObject({ userId: z.uuid() });

const ROLE = z.enum(["carrier", "exporter", "importer", "admin"]);

const Session = z
  .strictObject({
    user: z.strictObject({ id: z.uuid(), name: z.string(), email: z.string() }),
    organisation: z.strictObject({ id: z.uuid(), name: z.string() }),
    role: ROLE,
    /** To send back in `X-CSRF-Token` on every request that changes something. */
    csrfToken: z.string(),
    demoMode: z.boolean(),
    /** Whether this user may manage the organisation's own API keys. */
    orgAdmin: z.boolean(),
  })
  .describe("The signed-in user.");

const DemoUsers = z
  .array(z.strictObject({ id: z.uuid(), name: z.string(), organisation: z.string(), role: ROLE }))
  .describe("The seeded demo users.");

const NoContent = z.undefined().describe("Done. No body.");

const SESSION_SECURITY = [{ session: [] }];
const DEMO_EMAILS = SEED_USERS.map((user) => user.email);

/**
 * What an unknown email is checked against, so that it takes as long as a known one: the hash of a
 * random password that nobody knows. Made once per process, when the routes are registered and not
 * at the first unknown email, so that the first one takes no longer than the rest.
 */
let madeUp: Promise<string> | undefined;
function madeUpHash(): () => Promise<string> {
  if (madeUp === undefined) {
    madeUp = hashPassword(randomBytes(24).toString("base64url"));
    madeUp.catch(() => undefined); // a failure is met where the hash is awaited
  }
  const hash = madeUp;
  return () => hash;
}

/** The same 401 for every reason a sign-in can fail. */
const signInFailed = () => unauthenticated("The email or password is not right.");

export const authRoutes: FastifyPluginCallbackZod = (app, _options, done) => {
  const { db } = app.deps;
  const { config } = app;
  const cookieOptions = sessionCookieOptions(config.COOKIE_SECURE);

  const hashOfNothing = madeUpHash();

  /** 20 a minute per address on the routes that start a session. */
  const perAddress = {
    max: LIMITS.signInPerAddress,
    timeWindow: MINUTE_MS,
    keyGenerator: (request: FastifyRequest) => `sign-in:${request.ip}`,
  };

  type Member = { userId: string; organisationId: string; role: z.infer<typeof ROLE> };

  /** Starts a session for a user who has just proved who they are, and sets the cookie. */
  async function startSession(request: FastifyRequest, reply: FastifyReply, member: Member, action: string) {
    const now = app.now();
    // A new session on every sign-in: one that came with the request ends here.
    if (request.principal.kind === "user") await revokeSession(db, request.principal.sessionId, now);
    const session = await createSession(db, {
      ...member,
      ip: request.ip,
      userAgent: request.headers["user-agent"],
      now,
      ...(app.deps.random === undefined ? {} : { random: app.deps.random }),
    });
    await db.update(users).set({ lastSignInAt: now }).where(eq(users.id, member.userId));
    await writeAudit(
      db,
      request,
      {
        action,
        target: { type: "session", id: session.id },
        outcome: "success",
        actor: { userId: member.userId, organisationId: member.organisationId },
      },
      now,
    );
    void reply.setCookie(SESSION_COOKIE, session.token, {
      ...cookieOptions,
      maxAge: SESSION_ABSOLUTE_MS / 1000,
    });
    return reply.code(204).header("cache-control", "no-store").send();
  }

  const membershipsOf = (userId: string) =>
    db
      .select({ organisationId: memberships.organisationId, role: memberships.role })
      .from(memberships)
      .where(eq(memberships.userId, userId));

  app.post(
    "/auth/sign-in",
    {
      config: { permission: "public", csrf: "origin-only", rateLimit: perAddress },
      schema: {
        tags: ["Auth"],
        summary: "Sign in with email and password. Sets the session cookie.",
        security: [],
        body: SignIn,
        response: { 204: NoContent, ...problemResponses(400, 401, 403, 429) },
      },
    },
    async (request, reply) => {
      const email = request.body.email.toLowerCase();
      await app.limiters.signInPerEmail.count(request, `${request.ip}|${email}`);

      const [user] = await db
        .select({ id: users.id, passwordHash: users.passwordHash, disabledAt: users.disabledAt })
        .from(users)
        .where(eq(users.email, email));
      const matches = await verifyPassword(
        user?.passwordHash ?? (await hashOfNothing()),
        request.body.password,
      );
      if (user === undefined || !matches || user.disabledAt !== null) {
        // The domain only: enough to see a pattern, not enough to name a person.
        await writeAudit(
          db,
          request,
          {
            action: "auth.sign-in",
            outcome: "denied",
            details: { emailDomain: email.slice(email.lastIndexOf("@") + 1) },
          },
          app.now(),
        );
        throw signInFailed();
      }

      const all = await membershipsOf(user.id);
      const wanted = request.body.organisationId;
      if (all.length === 0) throw forbidden("This user belongs to no organisation.");
      const membership =
        wanted === undefined
          ? all.length === 1
            ? all[0]
            : undefined
          : all.find((entry) => entry.organisationId === wanted);
      if (membership === undefined)
        throw validationError([
          {
            path: "organisationId",
            message:
              wanted === undefined
                ? "This user belongs to several organisations: say which one."
                : "This user does not belong to that organisation.",
          },
        ]);

      if (needsRehash(user.passwordHash))
        await db
          .update(users)
          .set({ passwordHash: await hashPassword(request.body.password) })
          .where(eq(users.id, user.id));

      return startSession(request, reply, { userId: user.id, ...membership }, "auth.sign-in");
    },
  );

  app.post(
    "/auth/sign-out",
    {
      config: { permission: "public" },
      schema: {
        tags: ["Auth"],
        summary: "End the session and clear the cookie. Does nothing if nobody is signed in.",
        security: SESSION_SECURITY,
        response: { 204: NoContent, ...problemResponses(403) },
      },
    },
    async (request, reply) => {
      if (request.principal.kind === "user") {
        const now = app.now();
        await revokeSession(db, request.principal.sessionId, now);
        await writeAudit(
          db,
          request,
          {
            action: "auth.sign-out",
            target: { type: "session", id: request.principal.sessionId },
            outcome: "success",
          },
          now,
        );
      }
      void reply.clearCookie(SESSION_COOKIE, cookieOptions);
      return reply.code(204).header("cache-control", "no-store").send(undefined);
    },
  );

  app.get(
    "/auth/session",
    {
      config: { permission: "public" },
      schema: {
        tags: ["Auth"],
        summary: "Who is signed in, and the CSRF token of this session. 401 if nobody is.",
        security: SESSION_SECURITY,
        response: { 200: Session, ...problemResponses(401) },
      },
    },
    (request, reply) => {
      const principal = request.principal;
      if (principal.kind !== "user") throw unauthenticated("Nobody is signed in.");
      void reply.header("cache-control", "no-store");
      return {
        user: principal.session.user,
        organisation: principal.session.organisation,
        role: principal.role,
        csrfToken: csrfTokenFor(config.SESSION_SECRET, principal.sessionId),
        demoMode: config.DEMO_MODE,
        orgAdmin: principal.role === "admin" || principal.orgAdmin,
      };
    },
  );

  // The two demo routes exist only in demo mode. Without it their addresses are a 404.
  if (!config.DEMO_MODE) {
    done();
    return;
  }

  const demoUsers = () =>
    db
      .select({
        id: users.id,
        name: users.displayName,
        organisation: organisations.name,
        organisationId: organisations.id,
        role: memberships.role,
      })
      .from(users)
      .innerJoin(memberships, eq(memberships.userId, users.id))
      .innerJoin(organisations, eq(organisations.id, memberships.organisationId))
      .where(and(inArray(users.email, DEMO_EMAILS), isNull(users.disabledAt)))
      .orderBy(users.email);

  app.get(
    "/auth/demo-users",
    {
      config: { permission: "public" },
      schema: {
        tags: ["Auth"],
        summary: "Demo mode only: the seeded demo users, for the sign-in page's buttons.",
        security: [],
        response: { 200: DemoUsers, ...problemResponses() },
      },
    },
    async () =>
      (await demoUsers()).map(({ id, name, organisation, role }) => ({ id, name, organisation, role })),
  );

  app.post(
    "/auth/demo-sign-in",
    {
      config: { permission: "public", csrf: "origin-only", rateLimit: perAddress },
      schema: {
        tags: ["Auth"],
        summary: "Demo mode only: sign in as a seeded demo user, without a password.",
        security: [],
        body: DemoSignIn,
        response: { 204: NoContent, ...problemResponses(400, 403, 429) },
      },
    },
    async (request, reply) => {
      // Seeded demo users only: no other account can be entered without its password.
      const user = (await demoUsers()).find((candidate) => candidate.id === request.body.userId);
      if (user === undefined) throw validationError([{ path: "userId", message: "Not a demo user." }]);
      return startSession(
        request,
        reply,
        { userId: user.id, organisationId: user.organisationId, role: user.role },
        "auth.demo-sign-in",
      );
    },
  );
  done();
};
