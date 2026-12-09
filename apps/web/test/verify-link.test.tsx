import { screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PrintSheet } from "@/app/(portal)/carrier/titles/[id]/print/print-sheet";
import { TitleDetailSchema } from "@/lib/api/titles";
import { verifyLink } from "@/lib/verify/deep-link";

import { json, problem, renderApp, stubApi } from "./helpers";
import { BL_SALT, DOC_SALT, TITLE_ID, titleDetail } from "./title-fixtures";

// The drawing is the library's job. What matters here is the text that goes into the code.
const drawn = vi.hoisted(() => ({ values: [] as string[] }));
vi.mock("@/components/qr-code", () => ({
  QrCode: ({ value, label }: { value: string; label: string }) => {
    drawn.values.push(value);
    return <img alt={label} data-value={value} />;
  },
}));

beforeEach(() => {
  drawn.values.length = 0;
});

describe("the link in a bill's QR code", () => {
  it("holds the title ID and the document salt, and nothing else", () => {
    const link = new URL(verifyLink("https://clearshade.example/", TITLE_ID, DOC_SALT));
    expect(link.origin + link.pathname).toBe("https://clearshade.example/verify");
    expect([...link.searchParams.keys()]).toEqual(["t", "s"]);
    expect(link.searchParams.get("t")).toBe(TITLE_ID);
    expect(link.searchParams.get("s")).toBe(DOC_SALT);
    expect(link.hash).toBe("");
  });

  it("is what the verify page's own reader expects", async () => {
    const { readDeepLink } = await import("@/lib/verify/deep-link");
    const link = new URL(verifyLink("http://localhost:3000", TITLE_ID, DOC_SALT));
    expect(readDeepLink(Object.fromEntries(link.searchParams))).toEqual({
      typed: TITLE_ID,
      salt: DOC_SALT,
      saltInvalid: false,
    });
  });
});

describe("the bill-number salt", () => {
  it("is dropped when the API's answer is read", () => {
    const answer = titleDetail();
    expect(answer.blSalt).toBe(BL_SALT);
    const title = TitleDetailSchema.parse(answer);
    expect(JSON.stringify(title)).not.toContain(BL_SALT);
    expect(Object.keys(title)).not.toContain("blSalt");
  });
});

describe("the printable QR page", () => {
  it("draws a code of the verify link, without the bill number or its salt", async () => {
    stubApi({ [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail()) });
    const { container } = renderApp(<PrintSheet id={TITLE_ID} />);

    const code = await screen.findByRole("img", {
      name: "QR code that opens this title on the ClearShade verify page",
    });
    const value = code.getAttribute("data-value")!;
    expect(value).toBe(`http://localhost:3000/verify?t=${TITLE_ID}&s=${DOC_SALT}`);
    for (const drawnValue of drawn.values) {
      expect(drawnValue).not.toContain(BL_SALT);
      expect(drawnValue).not.toContain("SOLU2612040017");
    }

    expect(screen.getByText("Scan to check this bill against Cardano")).toBeVisible();
    expect(screen.getByText(TITLE_ID)).toBeVisible();
    // The salt for the bill number is nowhere on the page, in text or in an attribute.
    expect(container.innerHTML).not.toContain(BL_SALT);
    expect(screen.getByRole("button", { name: "Print" })).toBeEnabled();
  });

  it("prints when asked", async () => {
    const print = vi.fn();
    vi.stubGlobal("print", print);
    stubApi({ [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail()) });
    renderApp(<PrintSheet id={TITLE_ID} />);

    (await screen.findByRole("button", { name: "Print" })).click();
    expect(print).toHaveBeenCalledOnce();
  });

  it("draws nothing when the platform gives no document salt", async () => {
    stubApi({ [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ docSalt: undefined })) });
    renderApp(<PrintSheet id={TITLE_ID} />);

    expect(await screen.findByText("The QR code cannot be made.")).toBeVisible();
    expect(screen.queryByRole("img", { name: /QR code/ })).toBeNull();
    expect(drawn.values).toEqual([]);
    expect(screen.getByRole("button", { name: "Print" })).toBeDisabled();
  });

  it("says a title is not confirmed yet", async () => {
    stubApi({ [`GET /v1/titles/${TITLE_ID}`]: json(200, titleDetail({ status: "issuing", history: [] })) });
    renderApp(<PrintSheet id={TITLE_ID} />);
    expect(await screen.findByText(/not confirmed on Cardano yet/)).toBeVisible();
  });

  it("treats another organisation's title as one that does not exist", async () => {
    stubApi({ [`GET /v1/titles/${TITLE_ID}`]: problem(404, "not-found") });
    renderApp(<PrintSheet id={TITLE_ID} />);
    expect(await screen.findByRole("heading", { name: "No such title" })).toBeVisible();
  });

  it("asks the API nothing for an address that is not a title ID", async () => {
    const { calls } = stubApi({});
    renderApp(<PrintSheet id="not-a-title" />);
    expect(await screen.findByRole("heading", { name: "No such title" })).toBeVisible();
    await waitFor(() => expect(calls).toEqual([]));
  });
});
