import type { BankRole } from "./config";

/*
 * The console's menu. It decides what the browser shows, nothing more: the bank node checks every
 * request against the officer's rights (#39).
 */

export type NavItem = {
  label: string;
  href: string;
  /** Which kind of bank has this page. A bank with several roles sees the pages of each. */
  roles: readonly BankRole[];
  /** What the page will hold, shown until #46 builds it. */
  holds: string;
};

export const NAV: readonly NavItem[] = [
  {
    label: "Inbox",
    href: "/inbox",
    roles: ["lender"],
    holds: "Financing requests that exporters have sent to your bank, with the due-diligence results.",
  },
  {
    label: "Check a shipment",
    href: "/check",
    roles: ["lender"],
    holds: "Ask whether a shipment is already financed, by carrier and bill number.",
  },
  {
    label: "Portfolio",
    href: "/portfolio",
    roles: ["lender"],
    holds: "The loans your bank has made against titles, and the state of each title on Cardano.",
  },
  {
    label: "Listings",
    href: "/listings",
    roles: ["lender"],
    holds: "Sales of titles pledged to your bank that wait for your approval.",
  },
  {
    label: "Mode A releases",
    href: "/releases",
    roles: ["lender", "importer-bank"],
    holds: "Bank-confirmed sales in which your bank confirms a payment or signs the release.",
  },
  {
    label: "Claims",
    href: "/claims",
    roles: ["lender"],
    holds: "Your bank’s claims in the private financing registry, with their expiry dates.",
  },
  {
    label: "Alerts",
    href: "/alerts",
    roles: ["lender"],
    holds: "Differences found between your bank’s claims and its pledges on Cardano.",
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
