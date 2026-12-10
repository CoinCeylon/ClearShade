import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UpdateScreen } from "@/app/(portal)/admin/registry/updates/[id]/update-screen";
import type { AdminRegistryRead } from "@/lib/admin/registry";

import {
  MEMBER_NAMES,
  NOW,
  REGISTRY_TOKEN,
  REGISTRY_UTXO,
  registryUpdate,
  signedRegistry,
  signerNames,
  UPDATE,
  UPDATE_ID,
} from "./admin-fixtures";
import { json, renderApp, stubApi } from "./helpers";

/*
 * The update page over a registry that was read from Cardano, as on a deployed platform
 * (issue #57). The other tests of this page run over the stand-in's registry, where practice
 * mode is offered; here it must not be.
 */

vi.mock("@/lib/admin/registry", async (original) => ({
  ...(await original<typeof import("@/lib/admin/registry")>()),
  readAdminRegistry: (): Promise<AdminRegistryRead> =>
    Promise.resolve({
      state: "ok",
      source: "cardano",
      token: REGISTRY_TOKEN,
      utxo: REGISTRY_UTXO,
      datum: signedRegistry(),
      chain: { blockHeight: 5_508_921, readAt: NOW },
    }),
}));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("an update over a registry read from Cardano", () => {
  it("shows the change and takes signatures, with no practice mode and no made-up signature", async () => {
    stubApi({ [MEMBER_NAMES]: json(200, signerNames()), [UPDATE]: json(200, registryUpdate()) });
    renderApp(<UpdateScreen id={UPDATE_ID} />);

    expect(await screen.findByText("0 of 2 admin signatures")).toBeVisible();
    expect(screen.getByRole("list", { name: "Changes to the registry" })).toBeVisible();
    expect(screen.getByLabelText("Witness")).toBeVisible();
    expect(screen.queryByText(/Practice mode/)).toBeNull();
    expect(screen.queryByText(/Nothing here was read from Cardano/)).toBeNull();
    expect(screen.queryByRole("button", { name: /made-up signature/ })).toBeNull();
  });
});
