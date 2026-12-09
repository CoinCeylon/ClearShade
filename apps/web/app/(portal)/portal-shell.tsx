"use client";

import {
  Badge,
  Button,
  cn,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  ErrorState,
} from "@clearshade/ui";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState, type ReactNode } from "react";

import { PageMasthead } from "@/components/page-masthead";
import { PortholeLoading, Sea } from "@/components/sea";
import { Wordmark } from "@/components/wordmark";
import { explainError } from "@/lib/api/problem";
import { canOpen, currentItem, homeFor, navFor, PORTALS, roleForPath, type Role } from "@/lib/nav";
import { useSession, useSignOut, type Session } from "@/lib/session";

import { DemoBar } from "./demo-bar";

/*
 * The frame around every portal page: who is signed in, their menu, and the way out.
 *
 * The role check here only decides what to draw. It is a convenience for the user, not a control:
 * the API refuses any request the role may not make (DESIGN §8.3).
 */
export function PortalShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const session = useSession();
  const signedOut = session.data === null;

  useEffect(() => {
    if (signedOut) router.replace(`/sign-in?next=${encodeURIComponent(pathname)}`);
  }, [signedOut, pathname, router]);

  // If the role changes while a page is open (the demo role switcher, or a sign-in in another tab),
  // go to the new role's home instead of showing "forbidden" for the page the old role was on.
  const role = session.data?.role;
  const [settledRole, setSettledRole] = useState<Role>();
  const switching =
    role !== undefined && settledRole !== undefined && settledRole !== role && !canOpen(role, pathname);
  useEffect(() => {
    if (!role) return;
    if (switching) router.replace(homeFor(role));
    else if (settledRole !== role) setSettledRole(role);
  }, [role, settledRole, switching, router]);

  if (session.isError) {
    const { message, requestId, retry } = explainError(session.error);
    return (
      <main className="mx-auto grid min-h-dvh max-w-2xl content-center p-6">
        <ErrorState
          title="We could not check your session"
          message={message}
          requestId={requestId}
          onRetry={retry === "safe" ? () => void session.refetch() : undefined}
        />
      </main>
    );
  }

  if (!session.data || switching) {
    const label = switching ? "Changing role" : signedOut ? "Taking you to sign-in" : "Checking your session";
    return (
      <main className="grid min-h-dvh place-items-center p-6">
        <PortholeLoading label={label} />
      </main>
    );
  }

  return (
    <Frame session={session.data}>
      {canOpen(session.data.role, pathname) ? children : <Forbidden session={session.data} />}
    </Frame>
  );
}

function Frame({ session, children }: { session: Session; children: ReactNode }) {
  const pathname = usePathname();
  const portal = PORTALS[session.role];
  const current = currentItem(session.role, pathname);

  return (
    <div className="flex min-h-dvh flex-col">
      <a
        href="#main"
        className="sr-only z-50 rounded-control bg-accent px-4 py-2 font-semibold text-accent-ink focus:not-sr-only focus:fixed focus:top-3 focus:left-3"
      >
        Skip to main content
      </a>

      {session.demoMode ? <DemoBar session={session} /> : null}

      <header className="panel-glass sticky top-0 z-30 border-b border-swell/50">
        <div className="mx-auto flex h-16 w-full max-w-[90rem] items-center gap-4 px-4 sm:px-8">
          <Link href={homeFor(session.role)} className="rounded-control" aria-label="ClearShade, home">
            <Wordmark />
          </Link>
          <div className="ml-auto flex min-w-0 items-center gap-3">
            <p className="hidden min-w-0 truncate text-mist sm:block">{session.organisation.name}</p>
            <Badge tone="accent">{portal.title}</Badge>
            <UserMenu session={session} />
          </div>
        </div>
      </header>

      <div className="mx-auto grid w-full max-w-[90rem] flex-1 gap-x-8 px-4 sm:px-8 md:grid-cols-[13.5rem_minmax(0,1fr)]">
        <nav aria-label={`${portal.title} menu`} className="py-4 md:py-8">
          <ul className="flex gap-1 overflow-x-auto md:sticky md:top-24 md:grid md:overflow-visible">
            {navFor(session.role).map((item) => {
              const active = item.href === current?.href;
              return (
                <li key={item.href} className="shrink-0">
                  <Link
                    href={item.href}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                      "flex min-h-10 items-center gap-3 rounded-control px-3 whitespace-nowrap transition-colors",
                      active ? "bg-deck text-foam" : "text-mist hover:bg-deck/50 hover:text-foam",
                    )}
                  >
                    <span aria-hidden className={cn("lamp", !active && "opacity-0")} />
                    {item.label}
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>

        <main id="main" tabIndex={-1} className="relative isolate min-w-0 pb-16 outline-none md:py-8">
          {/* Live sea behind the top of every page, fading into the page below. It belongs to the
              shell, so the ship keeps sailing while the user moves between pages. Each page's
              PageMasthead sits on top of it. */}
          <div className="sea-band absolute inset-x-0 top-0 -z-10 overflow-hidden rounded-t-panel md:top-8">
            <Sea mode="passage" focusX={0.2} className="absolute inset-0" />
            <div aria-hidden className="scrim-left absolute inset-0" />
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}

function UserMenu({ session }: { session: Session }) {
  const signOut = useSignOut();

  return (
    // Not modal: the page behind stays scrollable, and no scroll-lock style tag is needed.
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" aria-label={`Account: ${session.user.name}`}>
          <span className="max-w-40 truncate">{session.user.name}</span>
          <svg
            aria-hidden
            viewBox="0 0 12 12"
            className="size-3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <path d="m2.5 4.5 3.5 3.5 3.5-3.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuLabel>
          <span className="block text-foam">{session.user.name}</span>
          <span className="block">{session.user.email}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={signOut.isPending}
          // The local session is cleared whether or not the server answered; the shell then leaves.
          onSelect={() => signOut.mutate()}
        >
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Shown in place of a page that belongs to another role. The address bar keeps the URL asked for. */
function Forbidden({ session }: { session: Session }) {
  const pathname = usePathname();
  const owner = roleForPath(pathname);
  const portal = PORTALS[session.role];

  return (
    <PageMasthead title="This page is for another role">
      <p>
        Error 403. You are signed in as {session.user.name} of {session.organisation.name}, with the{" "}
        {portal.title.toLowerCase()} role.
        {owner ? ` This page belongs to the ${PORTALS[owner].title.toLowerCase()} portal.` : ""} To use it,
        sign in with an account that has that role.
      </p>
      <Link
        href={portal.home}
        className="inline-flex h-10 items-center rounded-control bg-accent px-4 font-semibold text-accent-ink hover:brightness-110"
      >
        Go to {portal.items[0]?.label ?? "my portal"}
      </Link>
    </PageMasthead>
  );
}
