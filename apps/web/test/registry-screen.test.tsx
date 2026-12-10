import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { RegistryScreen } from "@/app/(portal)/admin/registry/registry-screen";

import {
  CHAIN_REGISTRY,
  chainRegistry,
  NOW,
  registry,
  registryUpdate,
  signedBy,
  SIGNER_1,
  SIGNER_2,
  UPDATES,
} from "./admin-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

/* The admin's Registry page: the registry as it is, and the changes that were prepared (issue #57). */

type Routes = Parameters<typeof stubApi>[0];
function open(items: unknown[] = [], more: Routes = {}) {
  const stub = stubApi({
    [CHAIN_REGISTRY]: json(200, chainRegistry()),
    [UPDATES]: json(200, { items }),
    ...more,
  });
  return { ...stub, ...renderApp(<RegistryScreen />) };
}
const rows = async () => {
  const table = await screen.findByRole("table", { name: "Prepared registry changes" });
  return within(table)
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row));
};

describe("the registry now", () => {
  it("says who is in it and how many admins must sign, and leads to a new change", async () => {
    open();
    expect(await screen.findByText(/1 carrier, 2 banks and 3 admins\./)).toBeVisible();
    expect(screen.getByText("2 of 3")).toBeVisible();
    expect(screen.getByRole("link", { name: "Prepare a change" })).toHaveAttribute(
      "href",
      "/admin/registry/updates/new",
    );
    expect(screen.getByRole("link", { name: "See every member" })).toHaveAttribute("href", "/admin");
    expect(
      screen.getByText(/the team holds every admin key.*not decentralised governance today/),
    ).toBeVisible();
    expect(screen.getByText("Practice mode.")).toBeVisible();
  });

  it("counts one of each as one", async () => {
    const one = registry({ banks: [registry().banks[0]!], admins: [registry().admins[0]!], threshold: 1 });
    open([], { [CHAIN_REGISTRY]: json(200, chainRegistry(one)) });
    expect(await screen.findByText(/1 carrier, 1 bank and 1 admin\./)).toBeVisible();
    expect(screen.getByText(/admin must sign a change/)).toBeVisible();
  });

  it("shows a missing registry as an error, with no way to prepare a change, and the list all the same", async () => {
    open([], { [CHAIN_REGISTRY]: problem(404, "not-found") });
    expect(
      await screen.findByRole("heading", { name: "Registry not found: check deployments" }),
    ).toBeVisible();
    expect(screen.queryByRole("link", { name: "Prepare a change" })).toBeNull();
    expect(await screen.findByRole("heading", { name: "No change has been prepared" })).toBeVisible();
  });
});

describe("the prepared changes", () => {
  it("says so when there is none", async () => {
    open();
    expect(await screen.findByRole("heading", { name: "No change has been prepared" })).toBeVisible();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("lists each with its state and how many of its signatures are in", async () => {
    open([
      registryUpdate({ id: "ru-3", signatures: signedBy(SIGNER_1) }),
      registryUpdate({
        id: "ru-2",
        status: "confirmed",
        signatures: signedBy(SIGNER_1, SIGNER_2),
        createdAt: new Date(NOW - 3_600_000).toISOString(),
      }),
      registryUpdate({ id: "ru-1", status: "expired", createdBy: undefined }),
    ]);
    const [waiting, confirmed, expired] = await rows();
    expect(waiting!.getByText("Waiting for signatures")).toBeVisible();
    expect(waiting!.getByText("1 of 2")).toBeVisible();
    expect(waiting!.getByText("Dilini Jayasuriya")).toBeVisible();
    expect(waiting!.getByRole("link", { name: /^Open the change prepared / })).toHaveAttribute(
      "href",
      "/admin/registry/updates/ru-3",
    );
    expect(confirmed!.getByText("Confirmed")).toBeVisible();
    expect(confirmed!.getByText("2 of 2")).toBeVisible();
    expect(expired!.getByText("Expired")).toBeVisible();
    expect(expired!.getByText("0 of 2")).toBeVisible();
    expect(expired!.getByText("Not recorded")).toBeVisible();
  });

  it("names each of the other states", async () => {
    open(
      ["signed", "submitted", "failed"].map((status, index) => registryUpdate({ id: `ru-${index}`, status })),
    );
    const list = await rows();
    expect(list.map((row) => row.getAllByRole("cell")[2]!.textContent)).toEqual([
      "Signed",
      "Sent to Cardano",
      "Failed",
    ]);
  });

  it("offers to try again when the list cannot be loaded, and shows it when it can", async () => {
    let down = true;
    open([], {
      [UPDATES]: () =>
        down ? problem(503, "dependency-unavailable") : json(200, { items: [registryUpdate()] }),
    });
    expect(
      await screen.findByRole("heading", { name: "The prepared changes could not be loaded" }),
    ).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await rows()).toHaveLength(1);
  });

  it("does not offer to try again when the admin's role is refused", async () => {
    open([], { [UPDATES]: problem(403, "forbidden") });
    expect(
      await screen.findByRole("heading", { name: "The prepared changes could not be loaded" }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("asks again while a change is waiting or on its way, and stops when all are done", async () => {
    let status = "built";
    const { calls } = open([], { [UPDATES]: () => json(200, { items: [registryUpdate({ status })] }) });
    const asked = () => calls.filter((call) => call.key === UPDATES).length;
    expect(await screen.findByText("Waiting for signatures")).toBeVisible();
    status = "confirmed";
    expect(await screen.findByText("Confirmed", undefined, { timeout: 8000 })).toBeVisible();
    const done = asked();
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(asked()).toBe(done);
  }, 15_000);

  it("has no serious accessibility problem", async () => {
    const { container } = open([registryUpdate()]);
    await rows();
    expect(await seriousViolations(container)).toEqual([]);
  });
});
