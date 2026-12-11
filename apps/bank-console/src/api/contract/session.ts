import { z } from "zod";

import { api, post, setCsrfToken } from "../client.js";
import { ApiError } from "../problem.js";

/*
 * The signed-in officer, as the bank node reports them: what the console sends and accepts back.
 * No React here (see ./financing.ts for why). The session itself is an httpOnly cookie that this
 * code cannot read; all it holds is the answer to `GET /api/me`, and the CSRF token in memory.
 */

/**
 * What an officer may do (#39): an `officer` reads, an `approver` also decides. The console hides
 * what a role cannot do; the node is what refuses it.
 */
export const OFFICER_ROLES = ["officer", "approver"] as const;

export const SessionSchema = z.object({
  officer: z.object({ id: z.string(), name: z.string(), email: z.string(), role: z.enum(OFFICER_ROLES) }),
  csrfToken: z.string(),
});
export type Session = z.infer<typeof SessionSchema>;

export const SignInSchema = z.object({
  email: z.email("Enter your email address, like name@bank.example"),
  password: z.string().min(1, "Enter your password").max(256, "Password is too long"),
});
export type SignInInput = z.infer<typeof SignInSchema>;

/**
 * `GET /api/me`: the session, or null when nobody is signed in (the node answers 401, which is
 * an answer and not a failure). Keeps the CSRF token for the state changes that follow.
 */
export async function fetchSession(): Promise<Session | null> {
  try {
    const session = SessionSchema.parse(await api<unknown>("/api/me"));
    setCsrfToken(session.csrfToken);
    return session;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      setCsrfToken(undefined);
      return null;
    }
    throw error;
  }
}

/** `POST /api/auth/sign-in`. The node sets the session cookie; the CSRF token is kept in memory. */
export async function signIn(input: SignInInput): Promise<Session> {
  const session = SessionSchema.parse(await post<unknown>("/api/auth/sign-in", input));
  setCsrfToken(session.csrfToken);
  return session;
}

/** `POST /api/auth/sign-out`. The node answers 204 and ends the session. */
export const signOut = (): Promise<void> => post<void>("/api/auth/sign-out");
