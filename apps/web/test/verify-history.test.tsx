import vectors from "@clearshade/shared/test-vectors/v1.json";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CheckerKey } from "@/app/verify/checker-key";
import { PdfCheck } from "@/app/verify/pdf-check";
import { TitleView } from "@/app/verify/title-view";
import type { PublicDeployments } from "@/lib/chain/deployments";

import * as f from "./chain-fixtures";
import { json, renderApp, seriousViolations, stubApi, stubVisibility } from "./helpers";

const chain = vi.hoisted(() => ({ deployments: undefined as PublicDeployments | undefined }));
vi.mock("@/lib/chain/deployments", () => ({
  get deployments() {
    return chain.deployments;
  },
}));

beforeEach(() => {
  chain.deployments = f.DEPLOYED;
});
afterEach(() => vi.unstubAllGlobals());

const EXPLORER = "https://preprod.cardanoscan.io/transaction/";
const keys = (calls: { key: string }[]) => calls.map((call) => call.key);

/** The demo title after the Buy: the importer holds it, and the registry lists its carrier. */
const afterTheBuy = [
  f.utxo(f.TITLE_TOKEN, f.TITLE_ADDRESS, f.titleData(f.STATUS.active, f.CARRIER, f.IMPORTER)),
  f.registryUtxo(),
];

/** The title view, with a button that takes it off the page and puts it back. */
function Toggle() {
  const [shown, setShown] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setShown((now) => !now)}>
        toggle
      </button>
      {shown ? <TitleView titleId={f.TITLE_ID} /> : null}
    </>
  );
}

describe("a title's history", () => {
  it("is not asked for until the section comes into view", async () => {
    const view = stubVisibility();
    const { calls } = stubApi(f.chainRoutes(afterTheBuy, f.DEMO_LIFE));
    renderApp(<TitleView titleId={f.TITLE_ID} />);

    const history = await screen.findByRole("region", { name: "History" });
    expect(keys(calls).sort()).toEqual(["GET /api/chain/tip", "POST /api/chain/asset_utxos"]);
    expect(within(history).getByText("Reading the history from Cardano")).toBeInTheDocument();

    view.reveal();
    expect(await within(history).findByText("Issued")).toBeInTheDocument();
    expect(keys(calls).slice(2)).toEqual(["GET /api/chain/asset_txs", "POST /api/chain/tx_info"]);
    // Still nothing but the chain relay: no platform API, and no cookie sent.
    expect(calls.every((call) => call.key.includes("/api/chain/"))).toBe(true);
    expect(calls.every((call) => call.init?.credentials === "omit")).toBe(true);
  });

  it("shows the demo title after the Buy: the importer holds it, and every step links to the explorer", async () => {
    stubApi(f.chainRoutes(afterTheBuy, f.DEMO_LIFE));
    const { container } = renderApp(<TitleView titleId={f.TITLE_ID} />);

    const card = await screen.findByRole("region", { name: "Title" });
    expect(within(card).getByText(f.IMPORTER)).toBeInTheDocument();

    const history = screen.getByRole("region", { name: "History" });
    await within(history).findByText("Issued");
    const rows = within(history).getAllByRole("listitem");
    // Newest first.
    expect(rows.map((row) => row.querySelector("span")?.textContent)).toEqual([
      "Sold (atomic swap)",
      "Listed",
      "Pledged",
      "Issued",
    ]);
    expect(rows.map((row) => within(row).getByRole("link").getAttribute("href"))).toEqual(
      [4, 3, 2, 1].map((tag) => EXPLORER + f.txHashOf(tag)),
    );
    for (const row of rows) {
      const link = within(row).getByRole("link");
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    // Each link says which event it is for, so a list of links makes sense on its own.
    expect(within(rows[0]!).getByRole("link")).toHaveAccessibleName(
      /^View transaction: Sold \(atomic swap\), /,
    );

    // The holder after each event is a key hash: the buyer after the sale, the exporter before.
    expect(within(rows[0]!).getByText(f.IMPORTER)).toBeInTheDocument();
    expect(within(rows[1]!).getByText(f.EXPORTER)).toBeInTheDocument();
    expect(within(rows[0]!).getByText("9 Dec 2026, 07:46 UTC")).toBeInTheDocument();
    expect(within(history).getByText("Public on Cardano")).toBeInTheDocument();
    expect(history).toHaveTextContent("Showing 4 of 4 transactions.");
    expect(within(history).queryByRole("button", { name: "Show earlier transactions" })).toBeNull();
    // No company or bank is named anywhere on the page, and no amount.
    expect(container).not.toHaveTextContent(/Hanse|Ceylon|Serendib|Bank [ABC]\b|tUSD/);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("shows a change it does not recognise, rather than hiding it", async () => {
    const odd = f.txInfoRow(2, { inputs: [f.titleOutput()], outputs: [f.titleOutput()] });
    stubApi(f.chainRoutes([f.titleUtxo(), f.registryUtxo()], [f.DEMO_LIFE[0]!, odd]));
    renderApp(<TitleView titleId={f.TITLE_ID} />);

    const history = await screen.findByRole("region", { name: "History" });
    const row = (await within(history).findByText("Unrecognised change")).closest("li");
    expect(row).toHaveTextContent("changed the title in a way this page does not recognise");
    expect(within(row!).getByRole("link")).toHaveAttribute("href", EXPLORER + f.txHashOf(2));
  });

  it("pages a long history ten transactions at a time", async () => {
    // Issued, then handed back and forth 22 times.
    const hands = [f.EXPORTER, f.IMPORTER];
    const life = [
      f.DEMO_LIFE[0]!,
      ...Array.from({ length: 22 }, (_, n) =>
        f.txInfoRow(n + 2, {
          inputs: [f.titleOutput(f.STATUS.active, hands[n % 2])],
          outputs: [f.titleOutput(f.STATUS.active, hands[(n + 1) % 2])],
        }),
      ),
    ];
    const { calls } = stubApi(f.chainRoutes([f.titleUtxo(), f.registryUtxo()], life));
    renderApp(<TitleView titleId={f.TITLE_ID} />);

    const history = await screen.findByRole("region", { name: "History" });
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(10));
    expect(history).toHaveTextContent("Showing 10 of 23 transactions.");
    expect(within(history).queryByText("Issued")).toBeNull();

    await userEvent.click(within(history).getByRole("button", { name: "Show earlier transactions" }));
    await waitFor(() => expect(within(history).getAllByRole("listitem")).toHaveLength(20));
    await userEvent.click(within(history).getByRole("button", { name: "Show earlier transactions" }));
    expect(await within(history).findByText("Issued")).toBeInTheDocument();
    expect(history).toHaveTextContent("Showing 23 of 23 transactions.");
    expect(within(history).queryByRole("button", { name: "Show earlier transactions" })).toBeNull();

    // One list of transactions, then one request per page of ten.
    expect(keys(calls).filter((key) => key.endsWith("asset_txs"))).toHaveLength(1);
    const pages = calls.filter((call) => call.key.endsWith("tx_info"));
    expect(
      pages.map(
        (call) => (JSON.parse(call.init?.body as string) as { _tx_hashes: string[] })._tx_hashes.length,
      ),
    ).toEqual([10, 10, 3]);
  });

  it("says when the history cannot be read, keeps the title, and reads again on Retry", async () => {
    let up = false;
    const routes = f.chainRoutes([f.titleUtxo(), f.registryUtxo()], f.DEMO_LIFE);
    const { calls } = stubApi({
      ...routes,
      "GET /api/chain/asset_txs": () =>
        up ? routes["GET /api/chain/asset_txs"].clone() : json(502, { title: "Koios could not be reached" }),
    });
    renderApp(<TitleView titleId={f.TITLE_ID} />);

    const history = await screen.findByRole("region", { name: "History" });
    const alert = await within(history).findByRole("alert");
    expect(alert).toHaveTextContent("History unavailable. Could not reach Cardano. Try again in a moment.");
    // The title itself was read and stays on the page; nothing is taken from the platform instead.
    expect(screen.getByRole("region", { name: "Title" })).toHaveTextContent(f.EXPORTER);
    expect(calls.every((call) => call.key.includes("/api/chain/"))).toBe(true);

    up = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(history).findByText("Issued")).toBeInTheDocument();
    expect(within(history).queryByRole("alert")).toBeNull();
  });

  it("uses the cached history when the title is opened again within 20 seconds", async () => {
    const { calls } = stubApi(f.chainRoutes(afterTheBuy, f.DEMO_LIFE));
    renderApp(<Toggle />);
    await within(await screen.findByRole("region", { name: "History" })).findByText("Issued");
    expect(calls).toHaveLength(4);

    // Leave the title and come back to it, as the search box does.
    await userEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(screen.queryByRole("region", { name: "History" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "toggle" }));
    expect(
      await within(await screen.findByRole("region", { name: "History" })).findByText("Issued"),
    ).toBeInTheDocument();
    expect(calls).toHaveLength(4);
  });
});

describe("a retired title", () => {
  const life = [...f.DEMO_LIFE, f.SURRENDER];

  it("is shown as retired, with its burn transaction and its history", async () => {
    stubApi(f.chainRoutes([f.registryUtxo()], life));
    const { container } = renderApp(<TitleView titleId={f.TITLE_ID} />);

    const card = await screen.findByRole("region", { name: "Title" });
    expect(within(card).getByText("Retired")).toBeInTheDocument();
    expect(card).toHaveTextContent("Retired: surrendered to the carrier on 9 Dec 2026, 07:56 UTC.");
    expect(within(card).getByRole("link", { name: /surrender transaction/ })).toHaveAttribute(
      "href",
      EXPLORER + f.txHashOf(5),
    );
    expect(screen.queryByText(/No title with this ID/)).toBeNull();
    // A retired title has no live datum to check a document against.
    expect(screen.queryByRole("region", { name: "Check a document" })).toBeNull();

    const history = screen.getByRole("region", { name: "History" });
    const rows = within(history).getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Surrendered");
    expect(rows[0]).toHaveTextContent("The title’s token was burned. No one holds it.");
    expect(rows).toHaveLength(5);
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("is not called retired when its history does not end with a surrender", async () => {
    stubApi(f.chainRoutes([f.registryUtxo()], f.DEMO_LIFE));
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    expect(await screen.findByRole("heading", { name: "No live title with this ID" })).toBeInTheDocument();
    expect(screen.getByText(/Do not rely on it/)).toBeInTheDocument();
    expect(screen.queryByText("Retired")).toBeNull();
    expect(screen.getByRole("region", { name: "History" })).toBeInTheDocument();
  });

  it("says the chain could not be read when the history that would tell is unavailable", async () => {
    stubApi({ ...f.chainRoutes([f.registryUtxo()]), "GET /api/chain/asset_txs": json(502, {}) });
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not reach Cardano");
    expect(screen.queryByText(/No title with this ID/)).toBeNull();
  });
});

describe("the document check", () => {
  const SALT = vectors.fixtures.docSalt;
  const COMMITMENT = vectors.expected.docCommitment;
  const file = (text: string, name: string, type = "application/pdf") => new File([text], name, { type });
  const original = () => file(vectors.fixtures.pdfUtf8, "bill-of-lading.pdf");
  const other = () => file("%PDF-1.7\nAnother document\n%%EOF\n", "invoice.pdf");

  const show = (props: Partial<Parameters<typeof PdfCheck>[0]> = {}) => {
    // Any request at all fails the test: the check must not use the network.
    const { fetchStub } = stubApi({});
    const view = renderApp(<PdfCheck docCommitment={COMMITMENT} {...props} />);
    return { fetchStub, ...view, input: screen.getByLabelText("Bill of lading PDF") };
  };

  it("says the file is checked in the browser and never uploaded", async () => {
    const { container } = show();
    const section = screen.getByRole("region", { name: "Check a document" });
    expect(section).toHaveTextContent("Checked in your browser. The file is never uploaded.");
    // One salt field and one file button. Never a bill number.
    expect(within(section).getAllByRole("textbox")).toHaveLength(1);
    expect(section).toHaveTextContent("It is not the bill number.");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("matches the original PDF when the salt came with the link, without any request", async () => {
    const { input, fetchStub } = show({ initialSalt: SALT });
    await userEvent.upload(input, original());

    const result = await screen.findByText("Matches the document the carrier issued.");
    expect(result.closest("[role=status]")).toHaveTextContent(
      "bill-of-lading.pdf is the PDF this title was issued for.",
    );
    expect(screen.getByText(vectors.expected.pdfSha256)).toBeInTheDocument();
    // A match is about the document, not the goods.
    expect(screen.getByText(/It does not prove that the goods or the trade are genuine/)).toBeInTheDocument();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("does not match any other PDF", async () => {
    const { input, fetchStub } = show({ initialSalt: SALT });
    await userEvent.upload(input, other());
    expect(await screen.findByText("Does not match.")).toBeInTheDocument();
    expect(screen.queryByText("Matches the document the carrier issued.")).toBeNull();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("asks for the salt when there is none yet, then checks with the one typed", async () => {
    const { input } = show();
    await userEvent.upload(input, original());
    const salt = screen.getByLabelText("Document salt");
    expect(salt).toHaveAttribute("aria-invalid", "true");
    expect(salt).toHaveAccessibleDescription("A document salt is 64 hexadecimal characters");
    expect(screen.queryByText(/Matches|Does not match/)).toBeNull();

    await userEvent.type(salt, SALT.toUpperCase());
    expect(salt).not.toHaveAttribute("aria-invalid");
    await userEvent.click(screen.getByRole("button", { name: "Check document" }));
    expect(await screen.findByText("Matches the document the carrier issued.")).toBeInTheDocument();
  });

  it("does not match the right PDF with the wrong salt, and drops the result when the salt changes", async () => {
    const { input } = show({ initialSalt: vectors.fixtures.blSalt });
    await userEvent.upload(input, original());
    expect(await screen.findByText("Does not match.")).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Document salt"), "{backspace}");
    expect(screen.queryByText("Does not match.")).toBeNull();
  });

  it("asks for a file when Check is pressed without one", async () => {
    show({ initialSalt: SALT });
    await userEvent.click(screen.getByRole("button", { name: "Check document" }));
    expect(await screen.findByText("Choose a PDF to check.")).toBeInTheDocument();
  });

  it("refuses a file that is not a PDF", async () => {
    const { input } = show({ initialSalt: SALT });
    // A browser's file dialog filters by type; a dropped or renamed file can still be anything.
    fireEvent.change(input, { target: { files: [file("just text", "notes.pdf", "text/plain")] } });
    const refusal = await screen.findByText("This file is not a PDF.");
    expect(refusal.closest("[role=status]")).toHaveTextContent("notes.pdf was not checked.");
  });

  it("refuses a file that is too large", async () => {
    const { input } = show({ initialSalt: SALT });
    const huge = original();
    Object.defineProperty(huge, "size", { value: 25 * 1024 * 1024 + 1 });
    fireEvent.change(input, { target: { files: [huge] } });
    expect(await screen.findByText("This file is larger than 25 MB.")).toBeInTheDocument();
  });

  it("checks a file that is dropped on the drop zone", async () => {
    const { input } = show({ initialSalt: SALT });
    const zone = input.parentElement!;
    fireEvent.drop(zone, { dataTransfer: { files: [original()] } });
    expect(await screen.findByText("Matches the document the carrier issued.")).toBeInTheDocument();
  });

  it("works with the keyboard alone", async () => {
    show();
    await userEvent.tab();
    expect(screen.getByLabelText("Document salt")).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByLabelText("Bill of lading PDF")).toHaveFocus();
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Check document" })).toHaveFocus();
  });
});

describe("the checker's key and the report hash", () => {
  const KEY = "5a".repeat(32);

  it("shows nothing for an unpledged title when no key is published", () => {
    const { container } = renderApp(
      <dl>
        <CheckerKey reportHash={null} publicKey={null} />
      </dl>,
    );
    expect(container.querySelector("dt")).toBeNull();
  });

  it("shows the report hash of a pledge and the published key", () => {
    renderApp(
      <dl>
        <CheckerKey reportHash={f.REPORT_HASH} publicKey={KEY} />
      </dl>,
    );
    expect(screen.getByText(f.REPORT_HASH)).toBeInTheDocument();
    expect(screen.getByText(KEY)).toBeInTheDocument();
    expect(screen.getByText(/written on Cardano when the title was pledged/)).toBeInTheDocument();
    expect(screen.getByText(/it is not read from the chain/)).toBeInTheDocument();
  });

  it("shows a pledged title's report hash on its card", async () => {
    stubVisibility();
    stubApi(f.chainRoutes([f.titleUtxo(f.STATUS.pledged), f.registryUtxo()]));
    renderApp(<TitleView titleId={f.TITLE_ID} />);
    const card = await screen.findByRole("region", { name: "Title" });
    expect(within(card).getByText("Report hash").nextElementSibling).toHaveTextContent(f.REPORT_HASH);
  });
});
