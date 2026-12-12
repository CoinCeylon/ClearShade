import { Badge, Button, cn, ErrorState, LoadingState } from "@clearshade/ui";
import { Link, Navigate, Outlet, useLocation } from "react-router";

import { explainError } from "../api/problem";
import { useSession, useSignOut, type Session } from "../api/session";
import { currentItem, homeFor, navFor } from "../nav";
import { useConfig } from "../providers";
import { BankName, PrivateNote, ServedBy } from "./frame";

/*
 * The frame around every signed-in page: which bank, which officer, the menu and the way out.
 *
 * What is drawn here is a convenience. The bank node decides what an officer may read or do.
 */
export function Shell() {
  const location = useLocation();
  const session = useSession();

  if (session.isError) {
    const { message, requestId, retry } = explainError(session.error);
    return (
      <main className="mx-auto grid min-h-dvh max-w-2xl content-center p-6">
        <ErrorState
          title="Your session could not be checked"
          message={message}
          requestId={requestId}
          onRetry={retry === "safe" ? () => void session.refetch() : undefined}
        />
      </main>
    );
  }

  // Nobody is signed in, or the session has ended: sign in, then come back to this page.
  if (session.data === null) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={`/sign-in?next=${encodeURIComponent(next)}`} replace />;
  }

  if (!session.data) {
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <LoadingState label="Checking your session" />
      </main>
    );
  }

  return <Frame session={session.data} />;
}

function Frame({ session }: { session: Session }) {
  const { roles, displayName } = useConfig();
  const { pathname } = useLocation();
  const signOut = useSignOut();
  const current = currentItem(roles, pathname);

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-50 rounded-full bg-accent px-5 py-2 font-medium text-accent-ink focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to main content
      </a>

      {/* The bank's colour across the top of every page. */}
      <div aria-hidden className="h-1.5 bg-accent" />

      <header className="sticky top-0 z-30 border-b border-line bg-canvas/90 backdrop-blur-md">
        <div className="mx-auto flex min-h-16 w-full max-w-[90rem] flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2 sm:px-8">
          <Link to={homeFor(roles)} className="min-w-0 rounded-control" aria-label={`${displayName}, home`}>
            <BankName />
          </Link>
          <Badge tone="accent">Bank console</Badge>
          <div className="ml-auto flex min-w-0 items-center gap-3">
            <p className="min-w-0 truncate text-muted">
              <span className="sr-only">Signed in as </span>
              {session.officer.name}
            </p>
            <Button
              variant="secondary"
              busy={signOut.isPending}
              disabled={signOut.isPending}
              onClick={() => signOut.mutate()}
            >
              Sign out
            </Button>
          </div>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-[90rem] flex-1 content-start gap-x-8 px-4 sm:px-8 md:grid-cols-[13.5rem_minmax(0,1fr)]">
        <nav
          aria-label={`${displayName} menu`}
          className="bank-nav min-w-0 rounded-panel px-2 py-3 md:sticky md:top-24 md:self-start md:py-4"
        >
          <ul className="flex gap-1 overflow-x-auto md:grid md:overflow-visible">
            {navFor(roles).map((item) => {
              const active = item.href === current?.href;
              return (
                <li key={item.href} className="shrink-0">
                  <Link
                    to={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex min-h-10 items-center rounded-full px-4 font-medium whitespace-nowrap transition-colors",
                      active ? "bg-accent text-accent-ink" : "text-muted hover:bg-wash hover:text-ink",
                    )}
                  >
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <main id="main" tabIndex={-1} className="grid min-w-0 content-start gap-5 pb-16 outline-none md:py-8">
          <PrivateNote />
          <Outlet />
        </main>
      </div>

      <ServedBy />
    </div>
  );
}
