import type { BankRole } from "./config";

/*
 * The console's menu. It decides what the browser shows, nothing more: the bank node checks every
 * request against the officer's rights (#39).
 */

/** The pages of the menu. src/app.tsx must give each one its screen. */
export type NavHref = "/inbox" | "/check" | "/portfolio" | "/listings" | "/releases" | "/claims" | "/alerts";

export type NavItem = {
  label: string;
  href: NavHref;
  /** Which kind of bank has this page. A bank with several roles sees the pages of each. */
  roles: readonly BankRole[];
};

export const NAV: readonly NavItem[] = [
  {
    label: "Inbox",
    href: "/inbox",
    roles: ["lender"],
  },
  {
    label: "Check a shipment",
    href: "/check",
    roles: ["lender"],
  },
  {
    label: "Portfolio",
    href: "/portfolio",
    roles: ["lender"],
  },
  {
    label: "Listings",
    href: "/listings",
    roles: ["lender"],
  },
  {
    label: "Mode A releases",
    href: "/releases",
    roles: ["lender", "importer-bank"],
  },
  {
    label: "Claims",
    href: "/claims",
    roles: ["lender"],
  },
  {
    label: "Alerts",
    href: "/alerts",
    roles: ["lender"],
  },
];

export function navFor(roles: readonly BankRole[]): NavItem[] {
  return NAV.filter((item) => item.roles.some((role) => roles.includes(role)));
}

/** The first page of the menu, or sign-in for a bank whose roles have no page. */
export function homeFor(roles: readonly BankRole[]): string {
  return navFor(roles)[0]?.href ?? "/sign-in";
}

/** The menu item to mark as the current page: the one whose path the address starts with. */
export function currentItem(roles: readonly BankRole[], pathname: string): NavItem | undefined {
  return navFor(roles).find((item) => pathname === item.href || pathname.startsWith(`${item.href}/`));
}

/**
 * Where to go after sign-in. `next` comes from the address bar, so it is used only if it is a page
 * of this console that the bank's roles have; anything else (another site, a missing page) is dropped.
 */
export function landingFor(roles: readonly BankRole[], next: string | null | undefined): string {
  if (next && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\")) {
    const pathname = next.split(/[?#]/)[0] ?? "";
    if (currentItem(roles, pathname)) return next;
  }
  return homeFor(roles);
}
