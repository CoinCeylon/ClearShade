import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DraftScreen } from "@/app/(portal)/admin/registry/updates/new/draft-screen";

import {
  ADMIN_1,
  ADMIN_2,
  ADMIN_3,
  BUILD_UPDATE,
  CHAIN_REGISTRY,
  chainRegistry,
  MEMBER_NAMES,
  memberNames,
  NEW_KEY,
  registry,
  REGISTRY_UTXO,
  registryUpdate,
  UPDATE_ID,
} from "./admin-fixtures";
import * as f from "./chain-fixtures";
import { json, problem, renderApp, seriousViolations, stubApi } from "./helpers";

const router = { push: vi.fn() };
vi.mock("next/navigation", () => ({ useRouter: () => router }));
beforeEach(() => router.push.mockClear());

/*
 * The draft of a registry change: what it changes, what that will do, and that a draft the
 * validator would refuse cannot be built (issue #57).
 */

type Routes = Parameters<typeof stubApi>[0];
function open(more: Routes = {}) {
  const stub = stubApi({
    [CHAIN_REGISTRY]: json(200, chainRegistry()),
    [MEMBER_NAMES]: json(200, memberNames()),
    ...more,
  });
  return { ...stub, ...renderApp(<DraftScreen />) };
}
const form = async () => within(await screen.findByRole("form", { name: "Registry change" }));
const changes = () =>
  within(screen.getByRole("list", { name: "Changes to the registry" })).getAllByRole("listitem");
const texts = (items: HTMLElement[]) => items.map((item) => item.textContent.replace(/\s+/g, " ").trim());
const consequences = () => screen.queryByLabelText("Consequences of this change");
type Calls = ReturnType<typeof stubApi>["calls"];
const builds = (calls: Calls) => calls.filter((call) => call.key === BUILD_UPDATE);
/** What was sent to build an update. */
const sentBy = (call: Calls[number] | undefined) =>
  JSON.parse(call?.init?.body as string) as { datum: unknown; basedOn: unknown; signers: unknown };
const press = (name: string | RegExp) => userEvent.click(screen.getByRole("button", { name }));
const build = () => press("Build update");

async function addCarrier(code: string, key: string) {
  await press("Add a carrier");
  await userEvent.type(screen.getByLabelText("Code of new carrier 1"), code);
  await userEvent.type(screen.getByLabelText("Key hash of new carrier 1"), key);
}
async function setThreshold(value: string) {
  const field = screen.getByLabelText("Threshold");
  await userEvent.clear(field);
  if (value) await userEvent.type(field, value);
}

describe("the draft as it opens", () => {
  it("is the registry on Cardano, and changes nothing yet", async () => {
    open();
    const draft = await form();
    expect(draft.getByLabelText("Code of carrier Serendib Ocean Lines")).toHaveValue("DEMO");
    expect(draft.getByText(f.CARRIER)).toBeVisible();
    expect(draft.getByText("Bank A (Colombo)")).toBeVisible();
    expect(draft.getByText(f.BANK_C)).toBeVisible();
    expect(draft.getByLabelText("Threshold")).toHaveValue("2");
    expect(draft.getByText(/Nothing changes: this registry is the one on Cardano now/)).toBeVisible();
    expect(consequences()).toBeNull();
    // Nothing to hand to the script before something changes.
    expect(screen.queryByLabelText("Datum file")).toBeNull();
  });

  it("names the fewest admins that can sign: as many as the threshold", async () => {
    open();
    const draft = await form();
    expect(draft.getByRole("checkbox", { name: new RegExp(`Admin key 1.*${ADMIN_1}`) })).toBeChecked();
    expect(draft.getByRole("checkbox", { name: /Admin key 2/ })).toBeChecked();
    expect(draft.getByRole("checkbox", { name: /Admin key 3/ })).not.toBeChecked();
    expect(draft.getByText(/signed by the admins of the registry as it is now: 2 of 3/)).toBeVisible();
  });

  it("says that the demo's admin keys are all the team's", async () => {
    open();
    await form();
    expect(
      screen.getByText(/the team holds every admin key.*not decentralised governance today/),
    ).toBeVisible();
  });

  it("says in practice mode that nothing was read from Cardano", async () => {
    open();
    await form();
    expect(screen.getByText("Practice mode.")).toBeVisible();
  });

  it("has no field for a key to sign with", async () => {
    const { container } = open();
    await form();
    expect(container.querySelector('input[type="password"], input[type="file"]')).toBeNull();
    expect(container.textContent).not.toMatch(/seed phrase|private key|mnemonic/i);
  });

  it("has no serious accessibility problem, with a new row and an error showing", async () => {
    const { container } = open();
    await form();
    await addCarrier("new1", "12");
    await setThreshold("0");
    expect(await seriousViolations(container)).toEqual([]);
  });

  it("shows a missing registry as an error, and no draft", async () => {
    open({ [CHAIN_REGISTRY]: problem(404, "not-found") });
    expect(
      await screen.findByRole("heading", { name: "Registry not found: check deployments" }),
    ).toBeVisible();
    expect(screen.queryByRole("form", { name: "Registry change" })).toBeNull();
  });
});

describe("what a change does", () => {
  it("lists a carrier that is added, with nothing to warn of", async () => {
    open();
    await form();
    await addCarrier("NEW1", NEW_KEY);
    expect(texts(changes())).toEqual([`AddedCarrier NEW1${NEW_KEY}`]);
    expect(consequences()).toBeNull();
  });

  it("warns that a removed carrier issues no new title, while its titles stay valid", async () => {
    open();
    await form();
    await press("Remove carrier Serendib Ocean Lines");
    expect(texts(changes())).toEqual([`RemovedCarrier DEMOSerendib Ocean Lines${f.CARRIER}`]);
    expect(consequences()).toHaveTextContent(
      "The removed carrier can issue no new title. Titles already issued stay valid",
    );
    expect(screen.getByText("Will be removed")).toBeVisible();
  });

  it("warns that a removed bank mints no tUSD-D and blocks a release that names it", async () => {
    open();
    await form();
    await press("Remove bank Bank C (Hamburg)");
    expect(texts(changes())).toEqual([`RemovedBankBank C (Hamburg)${f.BANK_C}`]);
    expect(consequences()).toHaveTextContent("The removed bank can mint no more tUSD-D.");
    expect(consequences()).toHaveTextContent(
      "names it as the buyer’s bank can no longer be released: the title contract requires the buyer’s bank to be in the registry",
    );
  });

  it("warns that a lower threshold weakens governance", async () => {
    open();
    await form();
    await setThreshold("1");
    expect(texts(changes())).toEqual(["ChangedThreshold 2 becomes 1"]);
    expect(consequences()).toHaveTextContent(
      "Fewer admins will be needed to change the registry: 1 instead of 2. This weakens the consortium’s control",
    );
  });

  it("warns when every admin will have to sign, and about a key that is added or removed", async () => {
    open();
    await form();
    await setThreshold("3");
    expect(consequences()).toHaveTextContent(
      "Every one of the 3 admins will have to sign each later change.",
    );
    expect(consequences()).not.toHaveTextContent("weakens");

    await setThreshold("2");
    await press("Remove admin Admin key 3");
    await press("Add an admin");
    await userEvent.type(screen.getByLabelText("Key hash of new admin 1"), NEW_KEY);
    expect(texts(changes())).toEqual([`AddedAdmin${NEW_KEY}`, `RemovedAdminAdmin key 3${ADMIN_3}`]);
    expect(consequences()).toHaveTextContent("The removed admin key can sign no later change.");
    expect(consequences()).toHaveTextContent("Check the new admin key with its holder before signing.");
  });

  it("shows a changed carrier code, and warns what it does to the shipment key", async () => {
    open();
    await form();
    const code = screen.getByLabelText("Code of carrier Serendib Ocean Lines");
    await userEvent.clear(code);
    await userEvent.type(code, "SOLU");
    expect(texts(changes())).toEqual([
      `ChangedCarrier code DEMO becomes SOLUSerendib Ocean Lines${f.CARRIER}`,
    ]);
    expect(consequences()).toHaveTextContent("would not be found by the double-financing check");
  });

  it("takes back a removal with Keep, and a new row with Discard", async () => {
    open();
    await form();
    await press("Remove bank Bank A (Colombo)");
    await press("Add a bank");
    await userEvent.type(screen.getByLabelText("Key hash of new bank 1"), NEW_KEY);
    expect(changes()).toHaveLength(2);

    await press("Keep bank Bank A (Colombo)");
    expect(texts(changes())).toEqual([`AddedBank${NEW_KEY}`]);
    await press("Discard new bank 1");
    expect(screen.queryByLabelText("Key hash of new bank 1")).toBeNull();
    expect(screen.getByText(/Nothing changes/)).toBeVisible();
  });

  it("stops checking the code of a carrier that is being removed, and locks it", async () => {
    open();
    await form();
    const code = () => screen.getByLabelText("Code of carrier Serendib Ocean Lines");
    await userEvent.clear(code());
    await userEvent.type(code(), "sol-1");
    expect(code()).toBeInvalid();
    expect(code()).toHaveAccessibleDescription("A carrier code is 1 to 16 upper-case letters or digits.");

    await press("Remove carrier Serendib Ocean Lines");
    expect(code()).toBeDisabled();
    expect(code()).toBeValid();
    expect(code()).not.toHaveAccessibleDescription();
    // What is left is a registry without that carrier, which the rules allow.
    expect(texts(changes())).toEqual([expect.stringMatching(/^RemovedCarrier /)]);

    await press("Keep carrier Serendib Ocean Lines");
    expect(code()).toBeEnabled();
    expect(code()).toBeInvalid();
  });

  it("gives the datum file for the registry script, and the command to try it with", async () => {
    open();
    await form();
    await addCarrier("NEW1", ` ${NEW_KEY.toUpperCase()} `);
    expect(JSON.parse(screen.getByLabelText("Datum file").textContent)).toEqual({
      version: 1,
      carriers: [
        { keyHash: f.CARRIER, code: "DEMO" },
        { keyHash: NEW_KEY, code: "NEW1" },
      ],
      banks: [f.LENDER, f.BANK_C],
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      threshold: 2,
    });
    expect(screen.getByLabelText("Command")).toHaveTextContent(
      "pnpm registry:update --network preprod --datum registry-next.json --admin admin-1 --admin admin-2 --dry-run",
    );
  });
});

describe("a draft the validator would refuse", () => {
  const refusedToBuild = async (calls: Calls, reason: string | RegExp) => {
    await build();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The change cannot be built yet.");
    expect(alert).toHaveTextContent(reason);
    expect(builds(calls)).toEqual([]);
    expect(router.push).not.toHaveBeenCalled();
  };

  it("cannot be built with a threshold of 0, and says why", async () => {
    const { calls } = open();
    await form();
    await setThreshold("0");
    expect(screen.getByLabelText("Threshold")).toBeInvalid();
    expect(screen.getByLabelText("Threshold")).toHaveAccessibleDescription(
      "The threshold must be at least 1.",
    );
    expect(screen.getByText("Correct the marked fields to see what the draft changes.")).toBeVisible();
    await refusedToBuild(calls, "Some of the draft is not valid. Each field is marked.");
  });

  it("cannot be built with a threshold above the number of admins, and says why", async () => {
    const { calls } = open();
    await form();
    await setThreshold("4");
    expect(screen.getByLabelText("Threshold")).toHaveAccessibleDescription(
      "The threshold is 4, but there are only 3 admins.",
    );
    await refusedToBuild(calls, "Some of the draft is not valid.");
  });

  it("cannot be built once an admin is removed below the threshold", async () => {
    const { calls } = open();
    await form();
    await press("Remove admin Admin key 2");
    await press("Remove admin Admin key 3");
    expect(screen.getByLabelText("Threshold")).toHaveAccessibleDescription(
      "The threshold is 2, but there is only 1 admin.",
    );
    await refusedToBuild(calls, "Some of the draft is not valid.");
  });

  it("cannot be built with a carrier code another carrier has, and says why", async () => {
    const { calls } = open();
    await form();
    await addCarrier("DEMO", NEW_KEY);
    const code = screen.getByLabelText("Code of new carrier 1");
    expect(code).toBeInvalid();
    expect(code).toHaveAccessibleDescription("Another carrier already has this code.");
    await refusedToBuild(calls, "Some of the draft is not valid.");
  });

  it("marks a code in lower case, a key of the wrong length, and a key that is there already", async () => {
    open();
    await form();
    await addCarrier("new1", "abcd");
    expect(screen.getByLabelText("Code of new carrier 1")).toHaveAccessibleDescription(
      "A carrier code is 1 to 16 upper-case letters or digits.",
    );
    expect(screen.getByLabelText("Key hash of new carrier 1")).toHaveAccessibleDescription(
      "A key hash is 56 hexadecimal characters (28 bytes).",
    );

    await press("Add a bank");
    await userEvent.type(screen.getByLabelText("Key hash of new bank 1"), f.LENDER);
    expect(screen.getByLabelText("Key hash of new bank 1")).toHaveAccessibleDescription(
      "This key is already among the banks.",
    );
  });

  it("does not mark an empty new row until the admin tries to build", async () => {
    const { calls } = open();
    await form();
    await press("Add a bank");
    const key = screen.getByLabelText("Key hash of new bank 1");
    expect(key).toBeValid();
    await refusedToBuild(calls, "Some of the draft is not valid.");
    expect(key).toBeInvalid();
    expect(key).toHaveAccessibleDescription("A key hash is 56 hexadecimal characters (28 bytes).");
  });

  it("cannot be built while it changes nothing", async () => {
    const { calls } = open();
    await form();
    await refusedToBuild(calls, "The draft changes nothing yet.");
  });

  it("cannot be built with fewer signers than the registry's threshold", async () => {
    const { calls } = open();
    await form();
    await addCarrier("NEW1", NEW_KEY);
    await userEvent.click(screen.getByRole("checkbox", { name: /Admin key 2/ }));
    await refusedToBuild(
      calls,
      "The registry needs 2 admin signatures. Choose at least that many admins to sign.",
    );

    // With the signer back, it builds.
    await userEvent.click(screen.getByRole("checkbox", { name: /Admin key 3/ }));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("building the update", () => {
  const built = () => ({ [BUILD_UPDATE]: json(201, registryUpdate()) });

  it("sends the new registry, the output it replaces and the signers, then opens the update", async () => {
    const { calls } = open(built());
    await form();
    await addCarrier("NEW1", NEW_KEY);
    await userEvent.click(screen.getByRole("checkbox", { name: /Admin key 2/ }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Admin key 3/ }));
    await build();

    await waitFor(() => expect(router.push).toHaveBeenCalledWith(`/admin/registry/updates/${UPDATE_ID}`));
    const [sent] = builds(calls);
    expect(sentBy(sent)).toEqual({
      datum: {
        version: 1,
        carriers: [
          { keyHash: f.CARRIER, code: "DEMO" },
          { keyHash: NEW_KEY, code: "NEW1" },
        ],
        banks: [f.LENDER, f.BANK_C],
        admins: [ADMIN_1, ADMIN_2, ADMIN_3],
        threshold: 2,
      },
      basedOn: REGISTRY_UTXO,
      signers: [ADMIN_1, ADMIN_3],
    });
    expect(new Headers(sent?.init?.headers).get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(builds(calls)).toHaveLength(1);
  });

  it("sends what was removed as left out, and the threshold as a number", async () => {
    const { calls } = open(built());
    await form();
    await press("Remove carrier Serendib Ocean Lines");
    await press("Remove bank Bank A (Colombo)");
    await setThreshold("3");
    await build();
    await waitFor(() => expect(builds(calls)).toHaveLength(1));
    expect(sentBy(builds(calls)[0]).datum).toEqual({
      version: 1,
      carriers: [],
      banks: [f.BANK_C],
      admins: [ADMIN_1, ADMIN_2, ADMIN_3],
      threshold: 3,
    });
  });

  it("says why when the platform refuses the draft, and stays on the page", async () => {
    open({
      [BUILD_UPDATE]: problem(400, "validation-error", {
        detail: "The new registry breaks the registry's rules.",
      }),
    });
    await form();
    await addCarrier("NEW1", NEW_KEY);
    await build();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "The update was not built. The new registry breaks the registry's rules.",
    );
    expect(within(alert).queryByRole("button")).toBeNull();
    expect(router.push).not.toHaveBeenCalled();
    // The draft is still there to correct.
    expect(screen.getByLabelText("Code of new carrier 1")).toHaveValue("NEW1");
  });

  it("offers to read the registry again when it has moved on, and starts the draft again from it", async () => {
    let moved = false;
    const next = registry({ banks: [f.LENDER] });
    const { calls } = open({
      [CHAIN_REGISTRY]: () =>
        json(200, moved ? chainRegistry(next, { txHash: "6f".repeat(32), index: 0 }) : chainRegistry()),
      [BUILD_UPDATE]: problem(409, "conflict", {
        detail: "The registry on Cardano has changed since this draft was made.",
        requestId: "req-77",
      }),
    });
    await form();
    await addCarrier("NEW1", NEW_KEY);
    await build();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The registry on Cardano has changed since this draft was made.");
    expect(alert).toHaveTextContent("Request ID: req-77");

    moved = true;
    await userEvent.click(within(alert).getByRole("button", { name: "Read the registry again" }));
    // A fresh draft of the registry as it is now: the bank is gone, and so is the row that was typed.
    await waitFor(() => expect(screen.queryByText("Bank C (Hamburg)")).toBeNull());
    expect(screen.queryByLabelText("Code of new carrier 1")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls.filter((call) => call.key === CHAIN_REGISTRY)).toHaveLength(2);
  });

  it("says so when the platform cannot be reached", async () => {
    open({ [BUILD_UPDATE]: problem(503, "dependency-unavailable") });
    await form();
    await addCarrier("NEW1", NEW_KEY);
    await build();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The update was not built. A network service we rely on is not responding.",
    );
  });
});
