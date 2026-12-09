import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";

import { CONFIG_KEY } from "../config";
import { api, post, setCsrfToken } from "./client";
import { ApiError } from "./problem";

/*
 * The signed-in officer, as the bank node reports them. The session itself is an httpOnly cookie
 * that this code cannot read; all it holds is the answer to `GET /api/me`.
 *
 * TODO(#39): these paths and shapes are the ones proposed on issue #36. Confirm them against the
 * console API's OpenAPI when it lands.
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

export const SESSION_KEY = ["session"] as const;

/** Everything cached except the session itself and the node's public configuration. */
function isOfficerData(query: { queryKey: readonly unknown[] }): boolean {
  return query.queryKey[0] !== SESSION_KEY[0] && query.queryKey[0] !== CONFIG_KEY[0];
}

async function fetchSession(): Promise<Session | null> {
  try {
    const session = SessionSchema.parse(await api<unknown>("/api/me"));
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

export function useSignIn() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: SignInInput): Promise<Session> => {
      const session = SessionSchema.parse(await post<unknown>("/api/auth/sign-in", input));
      setCsrfToken(session.csrfToken);
      // Data cached for the previous officer must not be shown to the next one.
      queryClient.removeQueries({ predicate: isOfficerData });
      queryClient.setQueryData(SESSION_KEY, session);
      return session;
    },
  });
}

export function useSignOut() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => post("/api/auth/sign-out"),
    // The console forgets the officer whether or not the node answered; the shell then leaves.
    onSettled: () => {
      setCsrfToken(undefined);
      queryClient.removeQueries({ predicate: isOfficerData });
      queryClient.setQueryData(SESSION_KEY, null);
    },
  });
}
