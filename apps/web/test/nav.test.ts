// @vitest-environment node
import { describe, expect, it } from "vitest";

import { canOpen, currentItem, homeFor, isRole, landingFor, navFor, roleForPath, ROLES } from "@/lib/nav";

describe("navFor", () => {
  // The menus named in issue #17.
  it.each([
    ["carrier", ["Titles", "Issue title", "Surrender requests", "API keys"]],
    ["exporter", ["Dashboard", "Titles", "Financing", "Sales"]],
    ["importer", ["Wallet", "Offers", "My titles"]],
    ["admin", ["Members", "Registry", "Health", "Audit log"]],
  ] as const)("%s sees its own menu", (role, labels) => {
    expect(navFor(role).map((item) => item.label)).toEqual(labels);
  });

  it.each(ROLES)("every %s link stays inside that role's part of the site", (role) => {
    for (const item of navFor(role))
      for (const path of [item.href, ...(item.also ?? [])]) expect(canOpen(role, path)).toBe(true);
    expect(navFor(role)[0]?.href).toBe(homeFor(role));
  });

  it("gives no two roles the same link", () => {
    const all = ROLES.flatMap((role) => navFor(role).map((item) => item.href));
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("role guard", () => {
  it.each(ROLES)("%s may open only its own pages", (role) => {
    for (const other of ROLES) {
      expect(canOpen(role, `/${other}`)).toBe(other === role);
      expect(canOpen(role, `/${other}/anything/deeper`)).toBe(other === role);
    }
  });

  it("matches the whole first path segment, not a prefix of it", () => {
    expect(roleForPath("/carrier")).toBe("carrier");
    expect(roleForPath("/carriers")).toBeUndefined();
    expect(roleForPath("/administrator")).toBeUndefined();
    expect(roleForPath("/")).toBeUndefined();
    expect(roleForPath("/verify")).toBeUndefined();
  });

  it("recognises only the four roles", () => {
    expect(isRole("exporter")).toBe(true);
    expect(isRole("bank")).toBe(false);
    expect(isRole(undefined)).toBe(false);
  });
});

describe("currentItem", () => {
  it("marks the most specific menu item", () => {
    expect(currentItem("exporter", "/exporter")?.label).toBe("Dashboard");
    expect(currentItem("exporter", "/exporter/titles")?.label).toBe("Titles");
    expect(currentItem("exporter", "/exporter/titles/abc123")?.label).toBe("Titles");
  });

  it("marks Sales on a sale's own pages, which live at another path", () => {
    expect(currentItem("exporter", "/exporter/listings/abc123/confirm")?.label).toBe("Sales");
    expect(currentItem("exporter", "/exporter/sales")?.label).toBe("Sales");
    // Not a path that only starts with the same letters.
    expect(currentItem("exporter", "/exporter/listings-archive")?.label).toBe("Dashboard");
  });

  it("marks nothing on another role's page", () => {
    expect(currentItem("exporter", "/carrier/titles/new")).toBeUndefined();
  });
});

describe("landingFor", () => {
  it("goes to the page asked for when the role may open it", () => {
    expect(landingFor("carrier", "/carrier/titles/new")).toBe("/carrier/titles/new");
  });

  it("goes home when nothing was asked for, or the page is another role's", () => {
    expect(landingFor("carrier", null)).toBe("/carrier/titles");
    expect(landingFor("carrier", "/exporter/financing")).toBe("/carrier/titles");
  });

  // `next` comes from the address bar, so an attacker can set it in a link they send.
  it.each([
    "https://evil.example/carrier",
    "//evil.example/carrier",
    "/\\evil.example",
    "javascript:alert(1)",
    "carrier/titles/new",
  ])("never leaves the site for %s", (next) => {
    expect(landingFor("carrier", next)).toBe("/carrier/titles");
  });
});
