import { buttonClass, EmptyState } from "@clearshade/ui";
import { useEffect } from "react";
import { Link, useLocation } from "react-router";

import { currentItem, homeFor, NAV, navFor } from "../nav";
import { useConfig } from "../providers";

/** An address with no page behind it, or a page that a bank of this kind does not have. */
export function NotFound() {
  const { roles, displayName } = useConfig();
  const { pathname } = useLocation();
  const home = navFor(roles)[0];
  useEffect(() => {
    document.title = `Page not found · ${displayName}`;
  }, [displayName]);
  const under = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
  // A page of the console that is not in this bank's menu, as against an address that is nothing.
  const otherRole = !currentItem(roles, pathname) && NAV.some((item) => under(item.href));

  return (
    <EmptyState
      title={otherRole ? "Your bank does not have this page" : "There is no page at this address"}
      action={
        home ? (
          <Link to={homeFor(roles)} className={buttonClass("primary", "md")}>
            Go to {home.label}
          </Link>
        ) : undefined
      }
    >
      <p>
        {otherRole
          ? `This page belongs to a role that ${displayName} does not have in the consortium.`
          : "Check the address, or choose a page from the menu."}
      </p>
    </EmptyState>
  );
}
