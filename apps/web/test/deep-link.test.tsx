import { screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import VerifyPage from "@/app/verify/page";
import type { PublicDeployments } from "@/lib/chain/deployments";
import { readDeepLink, verifyLink } from "@/lib/verify/deep-link";

import * as f from "./chain-fixtures";
import { renderApp, stubApi, stubVisibility } from "./helpers";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));

const chain = vi.hoisted(() => ({ deployments: undefined as PublicDeployments | undefined }));
vi.mock("@/lib/chain/deployments", () => ({
  get deployments() {
    return chain.deployments;
  },
}));

beforeEach(() => {
  chain.deployments = f.DEPLOYED;
  stubVisibility();
});
afterEach(() => vi.unstubAllGlobals());

const SALT = "40".repeat(32);
const open = async (query: Record<string, string | string[]>) =>
  renderApp(await VerifyPage({ searchParams: Promise.resolve(query) }));

describe("readDeepLink", () => {
  it("reads the title ID and the document salt, in one spelling", () => {
    expect(readDeepLink({ t: f.TITLE_ID, s: SALT.toUpperCase() })).toEqual({
      typed: f.TITLE_ID,
      salt: SALT,
      saltInvalid: false,
    });
  });

  it("is not a link to a title without `t`", () => {
    expect(readDeepLink({})).toBeNull();
    expect(readDeepLink({ s: SALT })).toBeNull();
  });

  it("opens the title without a salt when the link has none", () => {
    expect(readDeepLink({ t: f.TITLE_ID })).toEqual({ typed: f.TITLE_ID, salt: null, saltInvalid: false });
    expect(readDeepLink({ t: f.TITLE_ID, s: "" })?.saltInvalid).toBe(false);
  });

  it("ignores a malformed salt and says it did", () => {
    for (const wrong of ["BL-2026-0412", SALT.slice(2), `${SALT}ff`, "<script>"])
      expect(readDeepLink({ t: f.TITLE_ID, s: wrong })).toEqual({
        typed: f.TITLE_ID,
        salt: null,
        saltInvalid: true,
      });
  });

  it("takes the first value when a parameter is repeated", () => {
    expect(readDeepLink({ t: [f.TITLE_ID, "other"], s: [SALT, "other"] })).toMatchObject({
      typed: f.TITLE_ID,
      salt: SALT,
    });
  });

  it("reads back the link the carrier portal prints", () => {
    const link = new URL(verifyLink("http://localhost:3000/", f.TITLE_ID, SALT));
    expect(link.href).toBe(`http://localhost:3000/verify?t=${f.TITLE_ID}&s=${SALT}`);
    expect(readDeepLink(Object.fromEntries(link.searchParams))).toEqual({
      typed: f.TITLE_ID,
      salt: SALT,
      saltInvalid: false,
    });
  });
});

describe("opening /verify from a bill's QR code", () => {
  it("shows the title directly, with the document salt filled in", async () => {
    stubApi(f.chainRoutes([f.titleUtxo(), f.registryUtxo()]));
    await open({ t: f.TITLE_ID.toUpperCase(), s: SALT });

    expect(await screen.findByRole("region", { name: "Title" })).toBeInTheDocument();
    expect(screen.getByLabelText("Title ID")).toHaveValue(f.TITLE_ID);
    expect(screen.getByLabelText("Document salt")).toHaveValue(SALT);
    expect(screen.getByLabelText("Document salt")).not.toHaveAttribute("aria-invalid");
    // Someone who scanned a bill came to check the document: that section comes before the history.
    const check = screen.getByRole("region", { name: "Check a document" });
    const history = screen.getByRole("region", { name: "History" });
    expect(check.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("ignores a malformed salt, says so, and still shows the title", async () => {
    stubApi(f.chainRoutes([f.titleUtxo(), f.registryUtxo()]));
    await open({ t: f.TITLE_ID, s: "not-a-salt" });

    expect(await screen.findByRole("region", { name: "Title" })).toBeInTheDocument();
    const salt = screen.getByLabelText("Document salt");
    expect(salt).toHaveValue("");
    expect(salt).toHaveAttribute("aria-invalid", "true");
    expect(salt).toHaveAccessibleDescription(
      "The document salt in this link is not valid. Paste it from the bill.",
    );
    expect(screen.queryByText("not-a-salt")).not.toBeInTheDocument();
  });

  it("refuses a malformed title ID with a message, and reads nothing", async () => {
    const { fetchStub } = stubApi({});
    await open({ t: "BL-2026-0412", s: SALT });

    expect(screen.getByText("A title ID is 64 hexadecimal characters")).toBeInTheDocument();
    expect(screen.queryByLabelText("Document salt")).not.toBeInTheDocument();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("is the search form and the registry when the address names no title", async () => {
    stubApi(f.chainRoutes([f.registryUtxo()]));
    await open({});
    expect(screen.getByRole("heading", { level: 1, name: "Verify a title" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Consortium registry" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Document salt")).not.toBeInTheDocument();
  });
});
