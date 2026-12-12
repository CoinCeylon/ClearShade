import { expect, test, type Page } from "@playwright/test";

/*
 * Walks the seeded demo through the real screens (#62). It signs in as each demo user the API
 * offers when DEMO_MODE is on, and it opens each bank console on its own host. It does not
 * submit a chain transaction: that spends Preprod funds and is the manual demo in docs/RUN.md.
 */

const PORTALS: { button: RegExp; url: RegExp; heading: string }[] = [
  { button: /^Carrier\b/, url: /\/carrier\/titles$/, heading: "Titles" },
  { button: /^Exporter\b/, url: /\/exporter$/, heading: "Dashboard" },
  { button: /^Importer\b/, url: /\/importer$/, heading: "Wallet" },
  { button: /^Consortium admin\b/, url: /\/admin$/, heading: "Members" },
];

async function continueAs(page: Page, button: RegExp, url: RegExp, heading: string) {
  await page.goto("/sign-in");
  const control = page.getByRole("button", { name: button });
  await expect(control).toBeEnabled();
  await control.click();
  await expect(page).toHaveURL(url);
  await expect(page.getByRole("heading", { name: heading, level: 1 })).toBeVisible();
}

test.describe("seeded demo portals", () => {
  test("the public verify page reads Cardano without a login", async ({ page }) => {
    await page.goto("/verify");
    await expect(page.getByRole("heading", { name: "Verify a title", level: 1 })).toBeVisible();
    await expect(page.getByRole("button", { name: "Verify" })).toBeVisible();
  });

  for (const portal of PORTALS) {
    test(`${portal.heading} opens for the demo ${portal.button.source} user`, async ({ page }) => {
      await continueAs(page, portal.button, portal.url, portal.heading);
    });
  }

  test("the exporter can open financing", async ({ page }) => {
    await continueAs(page, /^Exporter\b/, /\/exporter$/, "Dashboard");
    await page.getByRole("link", { name: "Financing" }).click();
    await expect(page.getByRole("heading", { name: "Financing", level: 1 })).toBeVisible();
  });

  test("the carrier can open issue", async ({ page }) => {
    await continueAs(page, /^Carrier\b/, /\/carrier\/titles$/, "Titles");
    await page.getByRole("link", { name: "Issue title" }).click();
    await expect(page.getByRole("heading", { name: "Issue a title", level: 1 })).toBeVisible();
  });

  test("the importer offers page belongs to the connected wallet", async ({ page }) => {
    await continueAs(page, /^Importer\b/, /\/importer$/, "Wallet");
    await page.getByRole("link", { name: "Offers" }).click();
    await expect(page.getByRole("heading", { name: "Offers", level: 1 })).toBeVisible();
    await expect(
      page.getByText("Connect Lace or Eternl").or(page.getByText("No offers for this wallet")),
    ).toBeVisible();
  });
});

test.describe("bank consoles", () => {
  const banks = [
    { name: "Bank A", url: "http://bank-a.localhost:4101/" },
    { name: "Bank B", url: "http://bank-b.localhost:4102/" },
    { name: "Bank C", url: "http://bank-c.localhost:4103/" },
  ];

  for (const bank of banks) {
    test(`${bank.name} serves its own sign-in`, async ({ page }) => {
      await page.goto(bank.url);
      await expect(page.getByRole("heading", { name: "Sign in", level: 2 })).toBeVisible();
      await expect(page.getByText("Bank console")).toBeVisible();
    });
  }
});
