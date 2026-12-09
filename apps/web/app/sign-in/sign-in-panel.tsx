"use client";

import { Button, Field, Input, Notice, Skeleton } from "@clearshade/ui";
import { zodResolver } from "@hookform/resolvers/zod";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useId } from "react";
import { useForm } from "react-hook-form";

import { ApiError, explainError } from "@/lib/api/problem";
import { landingFor, PORTALS } from "@/lib/nav";
import {
  SignInSchema,
  useDemoSignIn,
  useDemoUsers,
  useSession,
  useSignIn,
  type SignInInput,
} from "@/lib/session";

/** What to say when sign-in fails. A wrong email and a wrong password read the same on purpose. */
export function signInFailure(error: unknown): { message: string; requestId?: string } {
  if (error instanceof ApiError && error.status === 401)
    return { message: "Email or password is incorrect." };
  const { message, requestId } = explainError(error);
  return { message, ...(requestId ? { requestId } : {}) };
}

export function SignInPanel() {
  const id = useId();
  const router = useRouter();
  const next = useSearchParams().get("next");

  const session = useSession();
  const demoUsers = useDemoUsers();
  const signIn = useSignIn();
  const demoSignIn = useDemoSignIn();
  const form = useForm<SignInInput>({
    resolver: zodResolver(SignInSchema),
    defaultValues: { email: "", password: "" },
  });
  const { errors } = form.formState;

  // Already signed in (or just signed in): go to the page asked for, if this role may open it.
  const role = session.data?.role;
  useEffect(() => {
    if (role) router.replace(landingFor(role, next));
  }, [role, next, router]);

  const busy = signIn.isPending || demoSignIn.isPending || Boolean(role);
  const failed = signIn.error ?? demoSignIn.error;
  const failure = failed ? signInFailure(failed) : undefined;

  return (
    <div className="grid gap-5">
      <form
        noValidate
        aria-labelledby={`${id}-title`}
        className="panel grid gap-4 p-6 sm:p-7"
        onSubmit={(event) => {
          demoSignIn.reset();
          void form.handleSubmit((values) => signIn.mutate(values))(event);
        }}
      >
        <h2 id={`${id}-title`} className="type-title text-2xl">
          Sign in
        </h2>

        {failure ? (
          <Notice role="alert" tone="refused">
            <p>{failure.message}</p>
            {failure.requestId ? (
              <p className="type-figures mt-1 text-sm text-muted">
                Request ID: <span className="select-all text-ink">{failure.requestId}</span>
              </p>
            ) : null}
          </Notice>
        ) : null}

        <Field id={`${id}-email`} label="Email" error={errors.email?.message}>
          <Input
            id={`${id}-email`}
            type="email"
            autoComplete="username"
            inputMode="email"
            spellCheck={false}
            aria-invalid={errors.email ? true : undefined}
            aria-describedby={errors.email ? `${id}-email-error` : undefined}
            {...form.register("email")}
          />
        </Field>
        <Field id={`${id}-password`} label="Password" error={errors.password?.message}>
          <Input
            id={`${id}-password`}
            type="password"
            autoComplete="current-password"
            aria-invalid={errors.password ? true : undefined}
            aria-describedby={errors.password ? `${id}-password-error` : undefined}
            {...form.register("password")}
          />
        </Field>

        <Button type="submit" size="lg" busy={signIn.isPending} disabled={busy} className="mt-1">
          {signIn.isPending ? "Signing in" : "Sign in"}
        </Button>
      </form>

      {/* The API offers demo users only when it runs in demo mode; otherwise this section is absent. */}
      {demoUsers.isPending ? (
        <div className="grid gap-2 sm:grid-cols-2" aria-hidden>
          <Skeleton className="h-16" />
          <Skeleton className="h-16" />
        </div>
      ) : demoUsers.data?.length ? (
        <section aria-labelledby={`${id}-demo`} className="grid gap-3">
          <div>
            <h2 id={`${id}-demo`} className="type-title text-lg">
              Or continue as a demo user
            </h2>
            <p className="text-sm text-muted">Fictional companies on test networks. No password needed.</p>
          </div>
          <ul className="grid gap-2 sm:grid-cols-2">
            {demoUsers.data.map((user) => (
              <li key={user.id}>
                <button
                  type="button"
                  disabled={busy}
                  aria-busy={(demoSignIn.isPending && demoSignIn.variables === user.id) || undefined}
                  onClick={() => {
                    signIn.reset();
                    demoSignIn.mutate(user.id);
                  }}
                  className="grid w-full gap-0.5 rounded-control border border-line bg-surface px-4 py-3 text-left transition-colors hover:border-ink/70 hover:bg-wash disabled:cursor-not-allowed disabled:opacity-55"
                >
                  <span className="font-medium text-ink">{PORTALS[user.role].title}</span>
                  <span className="truncate text-sm text-muted">{user.organisation}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
