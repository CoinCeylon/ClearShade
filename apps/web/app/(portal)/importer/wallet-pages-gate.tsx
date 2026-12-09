"use client";

import { ErrorState } from "@clearshade/ui";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { CargoLoading } from "@/components/cargo";
import { isWalletPage } from "@/lib/csp";

/*
 * Makes sure the importer's pages run under their own security policy.
 *
 * The wallet library compiles WebAssembly, and the policy allows that on the importer's pages only
 * (lib/csp.ts). A browser takes its policy from the page it LOADED: someone who signs in on
 * /sign-in and is then moved to /importer without a page load is still under the sign-in page's
 * policy, where the wallet library would be refused. So when these pages find they were reached
 * that way, they load themselves once, and arrive under the right policy.
 *
 * The reload must not repeat for ever. If the page that comes back is still not an importer page,
 * the gate stops and says so. It knows by a time it keeps in this tab: set when it asks for the
 * reload, and removed as soon as a page loaded as an importer page shows, so that a later arrival
 * from another page is not mistaken for a reload that did not help.
 */

/** Whether the document in this tab was loaded from an importer address. Moving within the app does not change it. */
export function loadedAsWalletPage(): boolean {
  const [entry] = performance.getEntriesByType("navigation");
  if (!entry) return false;
  try {
    return isWalletPage(new URL(entry.name).pathname);
  } catch {
    return false;
  }
}

/** When this tab asked to be loaded again and has not shown an importer page since. A time: nothing about the user. */
export const RELOADED_AT = "clearshade.wallet-pages-reloaded";
/** Arriving here again this soon after a reload means reloading does not help: stop and say so. */
const RELOAD_ONCE_WITHIN_MS = 15_000;

function reloadedJustNow(): boolean {
  try {
    // Nothing stored reads as the year 1970 and an unreadable value as no number: neither is "just now".
    const at = Number(window.sessionStorage.getItem(RELOADED_AT));
    return Date.now() - at < RELOAD_ONCE_WITHIN_MS;
  } catch {
    // No storage: without a memory of the first reload, a second could become a loop.
    return true;
  }
}

/** Keeps the time of the reload about to be asked for. False if it could not be kept. */
function noteReload(): boolean {
  try {
    window.sessionStorage.setItem(RELOADED_AT, String(Date.now()));
    return true;
  } catch {
    return false;
  }
}

/** The reload helped: the next arrival from another page starts afresh. */
function forgetReload(): void {
  try {
    window.sessionStorage.removeItem(RELOADED_AT);
  } catch {
    // No storage, so nothing was kept.
  }
}

const reloadPage = () => window.location.reload();

export function WalletPagesGate({
  children,
  reload = reloadPage,
}: {
  children: ReactNode;
  /** Tests pass their own. */
  reload?: () => void;
}) {
  const [state, setState] = useState<"checking" | "ready" | "stuck">("checking");

  // Decided once: a second look while the reload is under way would find "reloaded just now".
  const decided = useRef(false);

  useEffect(() => {
    if (decided.current) return;
    decided.current = true;
    if (loadedAsWalletPage()) {
      forgetReload();
      setState("ready");
    } else if (reloadedJustNow()) setState("stuck");
    // A reload that could not be remembered could be the first of many: leave it to the user.
    else if (noteReload()) reload();
    else setState("stuck");
  }, [reload]);

  if (state === "ready") return children;
  if (state === "stuck")
    return (
      <ErrorState
        title="The wallet pages could not be opened"
        message="These pages need a fresh page load before a wallet can be used, and loading again did not help. Reload the page. If it happens again, open this address in a new tab."
        onRetry={reload}
      />
    );
  return (
    <div className="grid min-h-[40dvh] place-items-center">
      <CargoLoading label="Opening the wallet pages" />
    </div>
  );
}
