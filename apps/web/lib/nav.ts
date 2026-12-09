/*
 * Which role sees which menu, and which part of the site belongs to which role.
 *
 * This decides what the browser shows, nothing more. The API checks every request against the
 * role matrix in DESIGN §8.3, and the validators check again on-chain.
 */

export const ROLES = ["carrier", "exporter", "importer", "admin"] as const;
export type Role = (typeof ROLES)[number];

export type NavItem = {
  label: string;
  href: string;
  /** Other paths whose pages belong under this item: a sale's own pages live at /exporter/listings. */
  also?: string[];
};

export type Portal = {
  /** Shown in the header beside the organisation name. */
  title: string;
  home: string;
  items: NavItem[];
};

export const PORTALS: Record<Role, Portal> = {
  carrier: {
    title: "Carrier",
    home: "/carrier/titles",
    items: [
      { label: "Titles", href: "/carrier/titles" },
      { label: "Issue title", href: "/carrier/titles/new" },
      { label: "Surrender requests", href: "/carrier/surrenders" },
      { label: "API keys", href: "/carrier/api-keys" },
    ],
  },
  exporter: {
    title: "Exporter",
    home: "/exporter",
    items: [
      { label: "Dashboard", href: "/exporter" },
      { label: "Titles", href: "/exporter/titles" },
      { label: "Financing", href: "/exporter/financing" },
      { label: "Sales", href: "/exporter/sales", also: ["/exporter/listings"] },
    ],
  },
  importer: {
    title: "Importer",
    home: "/importer",
    items: [
      { label: "Wallet", href: "/importer" },
      { label: "Offers", href: "/importer/offers" },
      { label: "My titles", href: "/importer/titles" },
    ],
  },
  admin: {
    title: "Consortium admin",
    home: "/admin",
    items: [
      { label: "Members", href: "/admin" },
      { label: "Registry", href: "/admin/registry" },
      { label: "Health", href: "/admin/health" },
      { label: "Audit log", href: "/admin/audit-log" },
    ],
  },
};

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (ROLES as readonly string[]).includes(value);
}

export function navFor(role: Role): NavItem[] {
  return PORTALS[role].items;
}

export function homeFor(role: Role): string {
  return PORTALS[role].home;
}

/** The role a path belongs to, or undefined for a path outside the four portals. */
export function roleForPath(pathname: string): Role | undefined {
  const first = pathname.split("/")[1];
  return isRole(first) ? first : undefined;
}

export function canOpen(role: Role, pathname: string): boolean {
  return roleForPath(pathname) === role;
}

/** The menu item to mark as the current page: the one with the longest path that the URL starts with. */
export function currentItem(role: Role, pathname: string): NavItem | undefined {
  const under = (path: string) => pathname === path || pathname.startsWith(`${path}/`);
  return navFor(role)
    .flatMap((item) => [item.href, ...(item.also ?? [])].filter(under).map((path) => ({ item, path })))
    .sort((a, b) => b.path.length - a.path.length)[0]?.item;
}

/**
 * Where to go after sign-in. `next` comes from the URL, so it is trusted only if it is a path on
 * this site that the role may open; anything else (another site, another role's page) is dropped.
 */
export function landingFor(role: Role, next: string | null | undefined): string {
  if (next && next.startsWith("/") && !next.startsWith("//") && !next.includes("\\") && canOpen(role, next))
    return next;
  return homeFor(role);
}
