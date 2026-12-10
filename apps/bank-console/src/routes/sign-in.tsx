import { Button, Field, Input, LoadingState, Notice } from "@clearshade/ui";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Navigate, useSearchParams } from "react-router";

import { ApiError, explainError } from "../api/problem";
import { SignInSchema, useSession, useSignIn } from "../api/session";
import { landingFor } from "../nav";
import { useConfig } from "../providers";
import { BankName, PrivateNote, ServedBy } from "./frame";

/** What to say when sign-in fails. A wrong email and a wrong password read the same on purpose. */
export function signInFailure(error: unknown): { message: string; requestId?: string } {
  if (error instanceof ApiError && error.status === 401)
    return { message: "The email or the password is not right." };
  const { message, requestId } = explainError(error);
  return { message, ...(requestId ? { requestId } : {}) };
}

type FieldErrors = { email?: string; password?: string };

export function SignIn() {
  const { displayName, roles } = useConfig();
  const [params] = useSearchParams();
  const session = useSession();
  const signIn = useSignIn();

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errors, setErrors] = useState<FieldErrors>({});
  const emailInput = useRef<HTMLInputElement>(null);
  const passwordInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    document.title = `Sign in · ${displayName}`;
  }, [displayName]);

  // Already signed in, or just signed in: go to the page asked for, if this bank has it.
  if (session.data) return <Navigate to={landingFor(roles, params.get("next"))} replace />;

  function submit(event: FormEvent) {
    event.preventDefault();
    const parsed = SignInSchema.safeParse({ email: email.trim(), password });
    if (!parsed.success) {
      const found: FieldErrors = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0];
        if ((field === "email" || field === "password") && !found[field]) found[field] = issue.message;
      }
      setErrors(found);
      (found.email ? emailInput : passwordInput).current?.focus();
      return;
    }
    setErrors({});
    signIn.mutate(parsed.data, {
      // A refused password is cleared and takes the focus, ready to be typed again.
      onError: (error) => {
        if (!(error instanceof ApiError && error.status === 401)) return;
        setPassword("");
        passwordInput.current?.focus();
      },
    });
  }

  const failure = signIn.error ? signInFailure(signIn.error) : undefined;
  // The session is read before the form is offered, so a signed-in officer never sees it flash.
  const checking = session.isPending;

  return (
    <div className="flex min-h-dvh flex-col">
      <div aria-hidden className="h-1.5 bg-accent" />
      <main className="mx-auto grid w-full max-w-md flex-1 content-center gap-6 px-4 py-10">
        <header className="grid gap-4">
          <h1 className="grid gap-3">
            <BankName size="lg" />
            <span className="text-lg font-normal text-muted">Bank console</span>
          </h1>
          <PrivateNote />
        </header>

        {checking ? (
          <LoadingState label="Checking your session" className="panel" />
        ) : (
          <form
            noValidate
            aria-labelledby="sign-in-title"
            className="panel grid gap-4 p-6 sm:p-7"
            onSubmit={submit}
          >
            <h2 id="sign-in-title" className="type-title text-2xl">
              Sign in
            </h2>

            {session.isError ? (
              <Notice role="alert" tone="refused">
                <p>{explainError(session.error).message}</p>
              </Notice>
            ) : null}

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

            <Field id="sign-in-email" label="Email" error={errors.email}>
              <Input
                ref={emailInput}
                id="sign-in-email"
                name="email"
                type="email"
                autoComplete="username"
                inputMode="email"
                spellCheck={false}
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                aria-invalid={errors.email ? true : undefined}
                aria-describedby={errors.email ? "sign-in-email-error" : undefined}
              />
            </Field>
            <Field id="sign-in-password" label="Password" error={errors.password}>
              <Input
                ref={passwordInput}
                id="sign-in-password"
                name="password"
                type="password"
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? "sign-in-password-error" : undefined}
              />
            </Field>

            <Button
              type="submit"
              size="lg"
              busy={signIn.isPending}
              disabled={signIn.isPending}
              className="mt-1"
            >
              {signIn.isPending ? "Signing in" : "Sign in"}
            </Button>
          </form>
        )}
      </main>
      <ServedBy />
    </div>
  );
}
