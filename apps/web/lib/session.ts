"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { api, post, setCsrfToken } from "./api/client";
import { ApiError } from "./api/problem";
import { ROLES } from "./nav";

/*
 * The signed-in user, as the API reports it. The session itself is an httpOnly cookie that this
 * code cannot read; all it holds is the answer to `GET /v1/auth/session`.
 *
 * TODO(#15): these shapes follow the endpoints suggested in issue #17. Confirm them against the
 * API when its auth lands, then move the schemas to `@clearshade/shared`.
 */

export const SessionSchema = z.object({
  user: z.object({ id: z.string(), name: z.string(), email: z.string() }),
  organisation: z.object({ id: z.string(), name: z.string() }),
  role: z.enum(ROLES),
  csrfToken: z.string(),
  /** Decided by the API (`DEMO_MODE`), never by a public env flag. */
  demoMode: z.boolean(),
  /**
   * Whether this user administers their organisation (DESIGN §8.3: only an organisation admin
   * manages its API keys). Absent while the API does not say; the API decides either way.
   */
  orgAdmin: z.boolean().optional(),
});
export type Session = z.infer<typeof SessionSchema>;

export const DemoUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  organisation: z.string(),
  role: z.enum(ROLES),
});
export type DemoUser = z.infer<typeof DemoUserSchema>;

/** Sign-in form rules. The API requires 12 to 256 characters for a password (#15). */
export const SignInSchema = z.object({
  email: z.email("Enter your email address, like name@company.com"),
  password: z.string().min(1, "Enter your password").max(256, "Password is too long"),
});
export type SignInInput = z.infer<typeof SignInSchema>;

const SESSION_KEY = ["session"] as const;
const DEMO_USERS_KEY = ["demo-users"] as const;

/** Everything cached except the session itself and the public list of demo users. */
function isUserData(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[0] !== SESSION_KEY[0] && query.queryKey[0] !== DEMO_USERS_KEY[0];
}

async function fetchSession(): Promise<Session | null> {
  try {
    const session = SessionSchema.parse(await api<unknown>("/v1/auth/session"));
    setCsrfToken(session.csrfToken);
    return session;
  } catch (error) {
    // "Nobody is signed in" is an answer, not a failure.
    if (error instanceof ApiError && error.status === 401) {
      setCsrfToken(undefined);
      return null;
    }
    throw error;
  }
}

/** `data` is the session, `null` when nobody is signed in, or `undefined` while loading. */
export function useSession() {
  return useQuery({ queryKey: SESSION_KEY, queryFn: fetchSession, staleTime: 60_000 });
}

/**
 * The seeded demo users, or an empty list when the API runs with `DEMO_MODE=false` (the endpoint
 * is then absent and answers 404).
 */
export function useDemoUsers() {
  return useQuery({
    queryKey: DEMO_USERS_KEY,
    queryFn: async (): Promise<DemoUser[]> => {
      try {
        return z.array(DemoUserSchema).parse(await api<unknown>("/v1/auth/demo-users"));
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return [];
        throw error;
      }
    },
    staleTime: 5 * 60_000,
  });
}

/** Both ways of signing in end the same way: forget everything cached and read the new session. */
function useSessionMutation<TInput>(send: (input: TInput) => Promise<unknown>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: TInput): Promise<Session> => {
      await send(input);
      // Data cached for the previous user must not be shown to the next one.
      queryClient.removeQueries({ predicate: isUserData });
      const session = await queryClient.fetchQuery({
        queryKey: SESSION_KEY,
        queryFn: fetchSession,
        staleTime: 0,
      });
      if (!session)
        throw new ApiError({
          type: "urn:clearshade:problem:unauthenticated",
          title: "No session",
          status: 401,
        });
      return session;
    },
  });
}

export function useSignIn() {
  return useSessionMutation((input: SignInInput) => post("/v1/auth/sign-in", input));
}

export function useDemoSignIn() {
  return useSessionMutation((userId: string) => post("/v1/auth/demo-sign-in", { userId }));
}

export function useSignOut() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => post("/v1/auth/sign-out"),
    onSettled: () => {
      setCsrfToken(undefined);
      queryClient.removeQueries({ predicate: isUserData });
      queryClient.setQueryData(SESSION_KEY, null);
    },
  });
}

/**
 * Reseeds the demo database (DESIGN §11.2). The path is a proposal to agree with the platform
 * workstream; a 404 means the server has no such action and the button hides itself.
 */
export function useResetDemo() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => post("/v1/demo/reset"),
    onSuccess: () => queryClient.invalidateQueries(),
  });
}
