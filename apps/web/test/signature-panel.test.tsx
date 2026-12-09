import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAdminRegistry, useMemberNames } from "@/app/(portal)/admin/admin-parts";
import { SignaturePanel, UpdateScreen } from "@/app/(portal)/admin/registry/updates/[id]/update-screen";
import { RegistryUpdateSchema } from "@/lib/api/registry-updates";
import { bytesToHex } from "@/lib/cardano/cbor";
import { cbor } from "@/lib/cardano/write";

import {
  AUTH_NFT,
  CHAIN_REGISTRY,
  chainRegistry,
  MEMBER_NAMES,
  NEW_KEY,
  NOW,
  PRACTICE_WITNESS,
  registryUpdate,
  signedBy,
  signedRegistry,
  SIGNER_1,
  SIGNER_2,
  SIGNER_3,
  signerNames,
  STRANGER,
  STRANGER_VKEY,
  UPDATE,
  UPDATE_ID,
  UPDATE_SPONSOR,
  UPDATE_TX,
  UPDATE_TX_ID,
  UPDATE_VALID_TO,
  UPDATE_WITNESSES,
  updateTx,
  VKEYS,
  witnessFor,
} from "./admin-fixtures";
import * as f from "./chain-fixtures";
import { json, problem, renderApp, seriousViolations, statusText, stubApi } from "./helpers";

/*
 * One prepared registry change: what its transaction does, read from its own bytes, and the
 * signatures collected for it (issue #57). A signature is pasted as a witness; no key is.
 */

const [VKEY_1, VKEY_2, VKEY_3] = VKEYS;

beforeEach(() => {
  // The page checks the transaction's validity against the clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

type Routes = Parameters<typeof stubApi>[0];
function open(update: Record<string, unknown> = {}, more: Routes = {}) {
  const stub = stubApi({
    [CHAIN_REGISTRY]: json(200, chainRegistry(signedRegistry())),
    [MEMBER_NAMES]: json(200, signerNames()),
    [UPDATE]: json(200, registryUpdate(update)),
    ...more,
  });
  return { ...stub, ...renderApp(<UpdateScreen id={UPDATE_ID} />) };
}
const count = () => screen.findByText(/^\d+ of \d+ admin signatures?$/);
const signers = () =>
  within(screen.getByRole("list", { name: "Signers" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent.replace(/\s+/g, " ").trim());
const changes = () =>
  within(screen.getByRole("list", { name: "Changes to the registry" }))
    .getAllByRole("listitem")
    .map((item) => item.textContent.replace(/\s+/g, " ").trim());
const witnessBox = () => screen.getByLabelText("Witness");
/** What a screen reader says with the witness box: the texts its description points at. */
const described = () =>
  (witnessBox().getAttribute("aria-describedby") ?? "")
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ");
const sent = (calls: { key: string; init: RequestInit | undefined }[]) =>
  calls.filter((call) => call.key === UPDATE_WITNESSES);
/** Pastes text into the witness box, as an admin does, and presses the button. */
async function paste(text: string) {
  await userEvent.clear(witnessBox());
  if (text) {
    witnessBox().focus();
    await userEvent.paste(text);
  }
  await userEvent.click(screen.getByRole("button", { name: "Add signature" }));
}

const txView = (status: string, signed: boolean[] = [true, true]) => ({
  id: UPDATE_TX_ID,
  purpose: "registry_update",
  status,
  txHash: "e7".repeat(32),
  requiredSigners: [
    { role: "admin key 1", signed: signed[0] },
    { role: "admin key 2", signed: signed[1] },
    { role: "fee sponsor", signed: status !== "built" },
  ],
  validTo: new Date(UPDATE_VALID_TO).toISOString(),
  ...(status === "submitted" ? { confirmations: { have: 1, need: 3 } } : {}),
});

describe("the update as the platform gives it", () => {
  it("is read by the page's schema", () => {
    expect(RegistryUpdateSchema.safeParse(registryUpdate()).success).toBe(true);
    expect(RegistryUpdateSchema.safeParse(registryUpdate({ unsignedTx: "not hex" })).success).toBe(false);
    expect(RegistryUpdateSchema.safeParse(registryUpdate({ signers: [] })).success).toBe(false);
    expect(RegistryUpdateSchema.safeParse(registryUpdate({ status: "paused" })).success).toBe(false);
  });
});

describe("what the transaction changes", () => {
  it("is read from the transaction's own bytes and held against the registry on Cardano", async () => {
    open();
    await count();
    expect(changes()).toEqual([`AddedCarrier NEW1${NEW_KEY}`]);
    expect(screen.getByText(/Read from the transaction’s own bytes/)).toBeVisible();
    expect(screen.getByText(/Fee 0\.412345 ADA, paid by the fee sponsor/)).toBeVisible();
    expect(screen.queryByText(/other key/)).toBeNull();
    // The stand-in's registry was not read from Cardano, and the page says so.
    expect(screen.getByText(/Nothing here was read from Cardano, and its keys are made up/)).toBeVisible();
  });

  it("warns of what the bytes would do, whatever the update was prepared as", async () => {
    const next = signedRegistry({ banks: [f.LENDER], threshold: 1 });
    open({ unsignedTx: updateTx(undefined, next) });
    await count();
    expect(changes()).toEqual([`RemovedBankBank C (Hamburg)${f.BANK_C}`, "ChangedThreshold 2 becomes 1"]);
    const warnings = screen.getByLabelText("Consequences of this change");
    expect(warnings).toHaveTextContent("The removed bank can mint no more tUSD-D.");
    expect(warnings).toHaveTextContent("1 instead of 2. This weakens");
  });

  it("says when the transaction names a signer that is no admin", async () => {
    open({ unsignedTx: updateTx(undefined, undefined, [SIGNER_1, SIGNER_2, UPDATE_SPONSOR]) });
    await count();
    expect(
      screen.getByText(/It also names 1 other key as signer that is not an admin of the registry\./),
    ).toBeVisible();
    // Only the admins are asked for a signature here.
    expect(signers()).toHaveLength(2);
  });

  it("shows when it was prepared, by whom, and until when it is valid", async () => {
    open();
    await count();
    expect(screen.getByRole("heading", { name: /^Prepared / })).toBeVisible();
    expect(screen.getByText("Waiting for signatures")).toBeVisible();
    expect(screen.getByText(/By Dilini Jayasuriya\. Valid until /)).toBeVisible();
    expect(screen.getByText(/the team holds every admin key/)).toBeVisible();
  });
});

describe("a transaction that must not be signed", () => {
  const refused = async (update: Record<string, unknown>, reason: RegExp, more: Routes = {}) => {
    open(update, more);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Do not sign this transaction.");
    expect(alert).toHaveTextContent(reason);
    // No signature is collected for it, and it is not shown as a change.
    expect(screen.queryByRole("form", { name: "Add a signature" })).toBeNull();
    expect(screen.queryByLabelText("Witness")).toBeNull();
    expect(screen.queryByRole("list", { name: "Changes to the registry" })).toBeNull();
    expect(within(alert).getByRole("link", { name: "Prepare the change again" })).toHaveAttribute(
      "href",
      "/admin/registry/updates/new",
    );
  };

  it("gets no signature box when it mints a second registry token", async () => {
    await refused(
      { unsignedTx: updateTx((body) => (body.mint = [{ ...AUTH_NFT }])) },
      /makes or destroys tokens/,
    );
  });

  it("gets none when it sends the registry's token elsewhere", async () => {
    await refused(
      { unsignedTx: updateTx((body) => (body.outputs[0]!.address = `60${UPDATE_SPONSOR}`)) },
      /does not return the registry to its address/,
    );
  });

  it("gets none when the registry on Cardano has moved on since it was built", async () => {
    await refused({}, /does not spend the output that holds the registry on Cardano now/, {
      [CHAIN_REGISTRY]: json(200, chainRegistry(signedRegistry(), { txHash: "6f".repeat(32), index: 0 })),
    });
  });

  it("gets none when it names too few of the current admins", async () => {
    await refused(
      { unsignedTx: updateTx(undefined, undefined, [SIGNER_1]), signers: [SIGNER_1] },
      /names fewer of the current admins as signers than the registry’s threshold/,
    );
  });

  it("gets none once its validity has ended, even if the platform still calls it waiting", async () => {
    vi.setSystemTime(UPDATE_VALID_TO);
    await refused({}, /validity has ended\. Prepare the update again/);
  });

  it("gets none when its bytes cannot be read", async () => {
    await refused({ unsignedTx: "84a0" }, /could not be read in full/);
  });

  it("shows no signature box either while the registry cannot be read", async () => {
    open({}, { [CHAIN_REGISTRY]: problem(404, "not-found") });
    expect(
      await screen.findByRole("heading", { name: "Registry not found: check deployments" }),
    ).toBeVisible();
    expect(screen.queryByLabelText("Witness")).toBeNull();
  });
});

describe("counting signatures", () => {
  it("starts at none of the admins the transaction names", async () => {
    open();
    expect(await count()).toHaveTextContent("0 of 2 admin signatures");
    expect(signers()).toEqual([`Admin key 1${SIGNER_1}Waiting`, `Admin key 2${SIGNER_2}Waiting`]);
  });

  it("counts each admin whose signature the platform has accepted", async () => {
    open({ signatures: signedBy(SIGNER_2) });
    expect(await count()).toHaveTextContent("1 of 2 admin signatures");
    const [first, second] = signers();
    expect(first).toBe(`Admin key 1${SIGNER_1}Waiting`);
    expect(second).toMatch(new RegExp(`^Admin key 2${SIGNER_2}Signed`));
  });

  it("counts toward the signers in the transaction's bytes, not toward what the platform lists", async () => {
    // The platform says two signers; the bytes name three. Every one of the three must sign.
    open({
      unsignedTx: updateTx(undefined, undefined, [SIGNER_1, SIGNER_2, SIGNER_3]),
      signatures: signedBy(SIGNER_1, SIGNER_3),
    });
    expect(await count()).toHaveTextContent("2 of 3 admin signatures");
    expect(signers().map((signer) => signer.slice(0, 11))).toEqual([
      "Admin key 1",
      "Admin key 2",
      "Admin key 3",
    ]);
  });

  it("does not count a signature from a key the transaction does not name", async () => {
    open({ signatures: signedBy(STRANGER, SIGNER_3) });
    expect(await count()).toHaveTextContent("0 of 2 admin signatures");
  });

  it("says one signature when one is all it takes", async () => {
    open(
      { unsignedTx: updateTx(undefined, undefined, [SIGNER_3]), signers: [SIGNER_3] },
      { [CHAIN_REGISTRY]: json(200, chainRegistry(signedRegistry({ threshold: 1 }))) },
    );
    expect((await count()).textContent).toBe("0 of 1 admin signature");
  });

  it("names an admin the platform has no name for by its key", async () => {
    open({}, { [MEMBER_NAMES]: json(200, { items: [] }) });
    await count();
    expect(signers()[0]).toBe(`Admin ${SIGNER_1.slice(0, 8)}…${SIGNER_1}Waiting`);
  });
});

describe("adding a signature", () => {
  /** A platform that keeps what it accepted, as the real one does. */
  function platform(start: string[] = []) {
    const accepted = [...start];
    return {
      accepted,
      routes: {
        [UPDATE]: () =>
          json(
            200,
            registryUpdate({
              signatures: signedBy(...accepted),
              status: accepted.length === 2 ? "signed" : "built",
            }),
          ),
        [UPDATE_TX]: json(200, txView("signed")),
      } satisfies Routes,
    };
  }

  it("sends the witness, and nothing else that was pasted, then counts it", async () => {
    const { accepted, routes } = platform();
    const { calls } = open(
      {},
      {
        ...routes,
        [UPDATE_WITNESSES]: () => {
          accepted.push(SIGNER_2);
          return json(202, { status: "built" });
        },
      },
    );
    await count();
    // As cardano-cli writes it: one key witness, wrapped in a JSON file.
    const single = bytesToHex(
      cbor.array([cbor.uint(0), cbor.array([cbor.bytes(VKEY_2), cbor.bytes("5a".repeat(64))])]),
    );
    const asked = () => calls.filter((entry) => entry.key === UPDATE).length;
    const before = asked();
    await paste(JSON.stringify({ type: "TxWitness ConwayEra", description: "", cborHex: single }));

    await waitFor(() => expect(statusText()).toContain("The signature of Admin key 2 was added."));
    // The update is read again at once, well before the next poll is due.
    await waitFor(() => expect(asked()).toBeGreaterThan(before), { timeout: 1500 });
    const [call] = sent(calls);
    expect(JSON.parse(call!.init!.body as string)).toEqual({ witnessSet: witnessFor(VKEY_2) });
    expect(new Headers(call!.init!.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent(calls)).toHaveLength(1);

    expect(await screen.findByText("1 of 2 admin signatures")).toBeVisible();
    expect(witnessBox()).toHaveValue("");
    expect(witnessBox()).toBeValid();
  });

  it("moves on to the transaction's progress when the last signature is in", async () => {
    const { accepted, routes } = platform([SIGNER_1]);
    open(
      {},
      {
        ...routes,
        [UPDATE_WITNESSES]: () => {
          accepted.push(SIGNER_2);
          return json(202, { status: "signed" });
        },
      },
    );
    expect(await count()).toHaveTextContent("1 of 2 admin signatures");
    await paste(witnessFor(VKEY_2));

    expect(await screen.findByRole("heading", { name: "On its way to Cardano" })).toBeVisible();
    expect(await screen.findByText(/^Registry update: /)).toBeVisible();
    // Nothing more to sign.
    expect(screen.queryByLabelText("Witness")).toBeNull();
  });

  it("takes two admins' signatures pasted as one witness set", async () => {
    const { calls } = open({}, { [UPDATE_WITNESSES]: json(202, { status: "signed" }) });
    await count();
    await paste(witnessFor(VKEY_2, VKEY_1));
    await waitFor(() =>
      expect(statusText()).toContain("The signature of Admin key 2 and Admin key 1 was added."),
    );
    expect(JSON.parse(sent(calls)[0]!.init!.body as string)).toEqual({
      witnessSet: witnessFor(VKEY_2, VKEY_1),
    });
  });

  const notSent = async (calls: Parameters<typeof sent>[0], text: string, message: string) => {
    await paste(text);
    expect(witnessBox()).toBeInvalid();
    expect(described()).toContain(message);
    // The warning about what never to paste stays with the field.
    expect(described()).toContain("Never paste a private key or a seed phrase here.");
    expect(sent(calls)).toEqual([]);
    expect(statusText()).not.toContain("was added");
  };

  it("rejects a witness from a key that is no admin, before anything is sent", async () => {
    const { calls } = open();
    await count();
    await notSent(
      calls,
      witnessFor(STRANGER_VKEY),
      "This signature is from a key that is not an admin of the registry.",
    );
  });

  it("rejects a witness from an admin the transaction does not name", async () => {
    const { calls } = open();
    await count();
    await notSent(
      calls,
      witnessFor(VKEY_3),
      "This signature is from an admin’s key, but this transaction does not name that admin as a signer.",
    );
  });

  it("rejects a set in which one witness is from a stranger", async () => {
    const { calls } = open();
    await count();
    await notSent(calls, witnessFor(VKEY_1, STRANGER_VKEY), "not an admin of the registry");
  });

  it("rejects a signature that has been collected already", async () => {
    const { calls } = open({ signatures: signedBy(SIGNER_1) });
    await count();
    await notSent(calls, witnessFor(VKEY_1), "The signature of Admin key 1 has already been collected.");
  });

  it.each([
    ["nothing", "", "Paste the witness first."],
    ["words", "admin-1.json", "This is not a witness: expected hexadecimal"],
    ["the whole transaction", updateTx(), "This is a whole transaction. Paste only the witness"],
    ["a witness set without a signature", "a10080", "This witness set holds no signature."],
  ])("rejects %s", async (_, text, message) => {
    const { calls } = open();
    await count();
    await notSent(calls, text, message);
  });

  it("clears the refusal as soon as the box is changed", async () => {
    open();
    await count();
    await paste("admin-1.json");
    expect(witnessBox()).toBeInvalid();
    await userEvent.type(witnessBox(), "a");
    expect(witnessBox()).toBeValid();
  });

  it.each([
    [
      "is not from a signer",
      problem(422, "witness-not-a-signer", { detail: "This signature is from a key that is not an admin." }),
      "The platform refused this signature: it is not from an admin this transaction names as a signer.",
    ],
    [
      "does not verify",
      problem(422, "witness-invalid"),
      "The platform refused this signature: it is not a signature of this transaction by that key.",
    ],
    [
      "came too late",
      problem(409, "conflict", { detail: "The transaction's validity has ended. Prepare the update again." }),
      "The transaction's validity has ended. Prepare the update again.",
    ],
    [
      "could not be taken just now",
      problem(503, "dependency-unavailable"),
      "A network service we rely on is not responding.",
    ],
  ])("says why when the platform answers that a witness %s", async (_, answer, message) => {
    const { calls } = open({}, { [UPDATE_WITNESSES]: answer });
    await count();
    await paste(witnessFor(VKEY_1));
    await waitFor(() => expect(witnessBox()).toBeInvalid());
    expect(described()).toContain(message);
    expect(sent(calls)).toHaveLength(1);
    // What was pasted is kept, and the count has not moved.
    expect(witnessBox()).toHaveValue(witnessFor(VKEY_1));
    expect(screen.getByText("0 of 2 admin signatures")).toBeVisible();
    expect(statusText()).not.toContain("was added");
  });

  it("gives the transaction to sign, and never asks for a key", async () => {
    const { container } = open();
    await count();
    expect(screen.getByLabelText("Unsigned transaction")).toHaveValue(updateTx());
    expect(screen.getByLabelText("Unsigned transaction")).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Copy the unsigned transaction" })).toBeVisible();
    expect(screen.getByText(UPDATE_TX_ID)).toBeVisible();
    expect(screen.getByText("Never paste a private key or a seed phrase here.")).toBeVisible();
    expect(container.querySelector('input[type="password"], input[type="file"]')).toBeNull();
  });

  it("has no serious accessibility problem, with a refusal showing", async () => {
    const { container } = open({ signatures: signedBy(SIGNER_1) });
    await count();
    await paste("admin-1.json");
    expect(await seriousViolations(container)).toEqual([]);
  });
});

describe("practice mode", () => {
  it("fills in a made-up signature for a waiting admin, and leaves sending to the admin", async () => {
    const asked: Record<string, string>[] = [];
    const { calls } = open(
      { signatures: signedBy(SIGNER_1) },
      {
        [PRACTICE_WITNESS]: ({ query }) => {
          asked.push(Object.fromEntries(query));
          return json(200, { witness: witnessFor(VKEY_2) });
        },
      },
    );
    await count();
    expect(screen.getByText(/The stand-in’s admin keys are made up/)).toBeVisible();
    // Only for an admin whose signature is still missing.
    expect(screen.queryByRole("button", { name: /made-up signature for Admin key 1/ })).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Fill in a made-up signature for Admin key 2" }),
    );

    await waitFor(() => expect(witnessBox()).toHaveValue(witnessFor(VKEY_2)));
    expect(asked).toEqual([{ update: UPDATE_ID, keyHash: SIGNER_2 }]);
    expect(sent(calls)).toEqual([]);
  });

  it("says so when the stand-in has no made-up signature for a key", async () => {
    open({}, { [PRACTICE_WITNESS]: problem(404, "not-found") });
    await count();
    await userEvent.click(
      screen.getByRole("button", { name: "Fill in a made-up signature for Admin key 1" }),
    );
    await waitFor(() => expect(described()).toContain("The stand-in has no made-up signature for this key."));
    expect(witnessBox()).toHaveValue("");
  });

  it("is not offered once a platform API answers", () => {
    stubApi({});
    renderApp(
      <SignaturePanel
        update={RegistryUpdateSchema.parse(registryUpdate())}
        signers={[SIGNER_1, SIGNER_2]}
        admins={[SIGNER_1, SIGNER_2, SIGNER_3]}
        names={undefined}
        practice={false}
      />,
    );
    expect(screen.getByText("0 of 2 admin signatures")).toBeVisible();
    expect(screen.queryByText(/Practice mode/)).toBeNull();
    expect(screen.queryByRole("button", { name: /made-up signature/ })).toBeNull();
  });
});

describe("practice mode with nobody left to sign", () => {
  it("offers no made-up signature", () => {
    stubApi({});
    renderApp(
      <SignaturePanel
        update={RegistryUpdateSchema.parse(registryUpdate({ signatures: signedBy(SIGNER_1, SIGNER_2) }))}
        signers={[SIGNER_1, SIGNER_2]}
        admins={[SIGNER_1, SIGNER_2, SIGNER_3]}
        names={undefined}
        practice
      />,
    );
    expect(screen.getByText("2 of 2 admin signatures")).toBeVisible();
    expect(screen.queryByText(/Practice mode/)).toBeNull();
  });
});

describe("after the signatures", () => {
  it("shows the transaction on its way, and no signature box", async () => {
    open(
      { status: "submitted", signatures: signedBy(SIGNER_1, SIGNER_2) },
      { [UPDATE_TX]: json(200, txView("submitted")) },
    );
    expect(
      await screen.findByText("Registry update: sent to Cardano. 1 of 3 blocks have confirmed it."),
    ).toBeVisible();
    expect(screen.getByText("Sent to Cardano")).toBeVisible();
    // Its validity no longer matters to the reader: it was sent in time.
    expect(screen.getByText("By Dilini Jayasuriya.")).toBeVisible();
    expect(screen.queryByText(/Valid until/)).toBeNull();
    expect(screen.queryByLabelText("Witness")).toBeNull();
    expect(screen.queryByText(/The registry on Cardano is the new one/)).toBeNull();
  });

  it("shows the node's own words when Cardano refuses it", async () => {
    const nodeMessage = "BadInputsUTxO: the registry output was already spent";
    open(
      { status: "failed", signatures: signedBy(SIGNER_1, SIGNER_2) },
      {
        [UPDATE_TX]: json(200, {
          ...txView("failed"),
          error: { title: "The Cardano node rejected the transaction.", nodeMessage },
        }),
      },
    );
    expect(await screen.findByText(nodeMessage)).toBeVisible();
    expect(screen.getByText("Failed")).toBeVisible();
  });

  /** Shows how many carriers the registry has, as any other admin screen that reads it would. */
  function Probe() {
    const registry = useAdminRegistry();
    const names = useMemberNames();
    return (
      <p>
        carriers: {registry.data?.state === "ok" ? registry.data.datum.carriers.length : "?"}, names:{" "}
        {names.data?.length ?? "?"}
      </p>
    );
  }

  it("reads the registry again once the update is confirmed, so every screen shows the new one", async () => {
    let confirmed = false;
    const next = signedRegistry({
      carriers: [...signedRegistry().carriers, { key: NEW_KEY, codeHex: "4e455731", code: "NEW1" }],
    });
    const { calls } = stubApi({
      [CHAIN_REGISTRY]: () => json(200, chainRegistry(confirmed ? next : signedRegistry())),
      [MEMBER_NAMES]: () => json(200, confirmed ? { items: signerNames().items.slice(0, 2) } : signerNames()),
      [UPDATE]: () =>
        json(
          200,
          registryUpdate({
            status: confirmed ? "confirmed" : "submitted",
            signatures: signedBy(SIGNER_1, SIGNER_2),
          }),
        ),
      [UPDATE_TX]: () => json(200, txView(confirmed ? "confirmed" : "submitted")),
    });
    renderApp(
      <>
        <UpdateScreen id={UPDATE_ID} />
        <Probe />
      </>,
    );
    const all = signerNames().items.length;
    expect(await screen.findByText(`carriers: 1, names: ${all}`)).toBeVisible();
    expect(await screen.findByText("Sent to Cardano")).toBeVisible();
    // An update that is only on its way changes nothing: the registry is not read again for it.
    const reads = (key: string) => calls.filter((call) => call.key === key).length;
    expect(reads(CHAIN_REGISTRY)).toBe(1);
    expect(reads(MEMBER_NAMES)).toBe(1);

    confirmed = true;
    // The page asks again every few seconds while the update is on its way.
    expect(
      await screen.findByText(/The registry on Cardano is the new one/, undefined, { timeout: 8000 }),
    ).toBeVisible();
    expect(screen.getByRole("link", { name: "See the members" })).toHaveAttribute("href", "/admin");
    // Both the registry and the platform's names for its keys are read again.
    expect(await screen.findByText("carriers: 2, names: 2")).toBeVisible();
  }, 15_000);

  it("says that an expired update was never sent, with how far it got, and offers to prepare it again", async () => {
    const { calls } = open({ status: "expired", signatures: signedBy(SIGNER_1) });
    const notice = (await screen.findByText("This change expired.")).closest("div")!;
    expect(notice).toHaveTextContent(
      "with 1 of 2 signatures, so it was never sent to Cardano. The registry is unchanged.",
    );
    expect(within(notice).getByRole("link", { name: "Prepare it again" })).toHaveAttribute(
      "href",
      "/admin/registry/updates/new",
    );
    expect(screen.queryByLabelText("Witness")).toBeNull();
    // Nothing is left to follow.
    expect(calls.map((call) => call.key)).not.toContain(UPDATE_TX);
  });
});

describe("an update that cannot be loaded", () => {
  it("says there is no such change", async () => {
    open({}, { [UPDATE]: problem(404, "not-found") });
    expect(await screen.findByRole("heading", { name: "No such registry change" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("link", { name: "Back to the registry" })).toHaveAttribute(
      "href",
      "/admin/registry",
    );
  });

  it("offers to try again when the platform is down, and shows the change when it is back", async () => {
    let down = true;
    open(
      {},
      { [UPDATE]: () => (down ? problem(503, "dependency-unavailable") : json(200, registryUpdate())) },
    );
    expect(
      await screen.findByRole("heading", { name: "The registry change could not be loaded" }),
    ).toBeVisible();
    down = false;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await count()).toHaveTextContent("0 of 2 admin signatures");
  });
});
