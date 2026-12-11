/*
 * Who may do what (DESIGN §8.3). One matrix, default deny.
 *
 * A role comes from the caller: a signed-in person has the role of their membership (carrier,
 * exporter, importer, admin), an API key has its key role (bank_node, carrier), and a request
 * with no credentials is `public`. A permission not listed for a role is refused.
 *
 * This is the role check only. Rules about one object ("the holder of this title", "the bank this
 * request was addressed to", "a key of my own organisation") are checked by the endpoint, because
 * they need the object.
 */

export const ROLES = ["carrier", "exporter", "importer", "bank_node", "admin", "public"] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = {
  "title:issue": ["carrier"],
  "title:approve-surrender": ["carrier"],
  "document:upload": ["exporter"],
  // The same exporter, reading the documents it uploaded for a title it holds.
  "document:read": ["exporter"],
  "check:run": ["exporter"],
  // The exporter that ran it, and a bank that exporter asked for finance (checked on the check itself).
  "check:read": ["exporter", "bank_node"],
  "financing:request": ["exporter"],
  // The exporter that asked, and the bank that was asked (checked on the request itself).
  "financing:read": ["exporter", "bank_node"],
  // The bank that was asked, with a reason code.
  "financing:decline": ["bank_node"],
  "title:transfer": ["exporter", "importer"],
  "title:request-surrender": ["exporter", "importer"],
  // The one address of both halves of a surrender (DESIGN §8.2). Which half a caller may do is
  // still decided by the two permissions above, in the endpoint.
  "title:surrender": ["carrier", "exporter", "importer"],
  "listing:create": ["exporter", "importer"],
  // The holder cancels its listing; the lender's node may; and once a listing has expired anyone
  // signed in may (DESIGN §5.4 CancelListing). Who it is this time is the endpoint's rule.
  "listing:cancel": ["carrier", "exporter", "importer", "bank_node"],
  "listing:buy": ["importer"],
  "tx:build-pledge": ["bank_node"],
  "tx:build-enforce": ["bank_node"],
  "tx:build-cancel": ["bank_node"],
  "tx:build-release": ["bank_node"],
  "bl:lookup": ["bank_node"],
  "member:manage": ["admin"],
  // Any organisation's keys: the platform admin only.
  "api-key:manage": ["admin"],
  // The caller's own organisation's keys: its organisation admin (checked with `orgAdmin` below).
  "api-key:manage-own": ["carrier", "exporter", "importer", "admin"],
  "title:verify": ["carrier", "exporter", "importer", "bank_node", "admin", "public"],
  // The event feed of the caller's own organisation (DESIGN §8.2: organisations and bank nodes).
  "events:read": ["carrier", "exporter", "importer", "bank_node", "admin"],
  // Titles and transactions, to their parties (DESIGN §8.2). Which title or transaction is the endpoint's rule.
  "title:read": ["carrier", "exporter", "importer", "bank_node"],
  "tx:read": ["carrier", "exporter", "importer", "bank_node"],
  // An outside signer's witness: a bank's node for its one-time key, a holder's or a buyer's own wallet.
  "tx:witness": ["exporter", "importer", "bank_node"],
  // Listings, to their parties: the seller, the buyer, the lender's node, the buyer's bank's node (#43).
  "listing:read": ["exporter", "importer", "bank_node"],
  // The lender's node approves the sale of a title pledged to it, with its share or the terms' hash.
  "listing:approve": ["bank_node"],
  // The organisations that can hold a title, for the portals' pickers.
  "organisation:list": ["carrier", "exporter", "importer"],
  // Linking an organisation's own wallet by signing with it.
  "wallet:link": ["exporter", "importer"],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

/** What a route declares: a permission, or `public` for a route anyone may call (sign-in, ping). */
export type RoutePermission = Permission | "public";

/** Permissions that also need the caller to administer their organisation, unless they are the platform admin. */
const NEEDS_ORG_ADMIN: readonly Permission[] = ["api-key:manage-own"];

export function isPermission(value: string): value is Permission {
  return Object.hasOwn(PERMISSIONS, value);
}

/** Whether the matrix gives `role` this permission. */
export function roleMay(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}

/** The caller, as far as the role check needs to know it. */
export type Caller =
  | { kind: "public" }
  | { kind: "user"; role: Exclude<Role, "bank_node" | "public">; orgAdmin: boolean }
  | { kind: "api_key"; role: Extract<Role, "bank_node" | "carrier">; scopes: readonly string[] };

export type Decision =
  { allowed: true } | { allowed: false; reason: "unauthenticated" | "role" | "scope" | "org-admin" };

/**
 * The decision for one caller and one permission.
 *
 * An API key needs the permission twice: its role must have it, and its own scopes must name it.
 * A permission that the public has needs neither a role nor a scope.
 */
export function decide(caller: Caller, permission: RoutePermission): Decision {
  if (permission === "public") return { allowed: true };
  if (roleMay("public", permission)) return { allowed: true };
  if (caller.kind === "public") return { allowed: false, reason: "unauthenticated" };
  if (!roleMay(caller.role, permission)) return { allowed: false, reason: "role" };
  if (caller.kind === "api_key")
    return caller.scopes.includes(permission) ? { allowed: true } : { allowed: false, reason: "scope" };
  if (NEEDS_ORG_ADMIN.includes(permission) && caller.role !== "admin" && !caller.orgAdmin)
    return { allowed: false, reason: "org-admin" };
  return { allowed: true };
}

/**
 * What a key of each role may be given as a scope: permissions of its role.
 */
export const KEY_SCOPES = {
  bank_node: [
    "events:read",
    "bl:lookup",
    "check:read",
    "financing:read",
    "financing:decline",
    "tx:build-pledge",
    "tx:build-release",
    "tx:build-enforce",
    "tx:build-cancel",
    "tx:witness",
    "tx:read",
    "title:read",
    "listing:read",
    "listing:approve",
    "listing:cancel",
  ],
  carrier: ["title:issue", "title:approve-surrender", "events:read", "title:read", "tx:read"],
} as const satisfies Record<Extract<Role, "bank_node" | "carrier">, readonly string[]>;
