// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { GET, POST } from "@/app/mock-api/[...path]/route";
import { adminKey, UPDATE_LIFE } from "@/app/mock-api/admin";
import { resetStore } from "@/app/mock-api/store";
import { checkRegistryUpdateTx } from "@/lib/admin/check-registry-update-tx";
import { readAdminRegistry, type AdminRegistry } from "@/lib/admin/registry";
import { datumFile, type DatumFile } from "@/lib/admin/registry-draft";
import { readWitness } from "@/lib/admin/witness";
import { AuditPageSchema, MemberNameSchema } from "@/lib/api/admin";
import { RegistryUpdateSchema, type RegistryUpdate } from "@/lib/api/registry-updates";
import { TransactionSchema } from "@/lib/api/transactions";

import { NEW_KEY, STRANGER_VKEY, witnessFor } from "./admin-fixtures";
import * as f from "./chain-fixtures";

/*
 * A change to the registry, through the stand-in API as the browser goes: over its routes, with
 * the session cookie, the CSRF header and the idempotency key, and with each answer read by the
 * schema the pages read it with (issue #57). Above all: every call refuses every other role, the
 * transaction it builds is one the admin's own check lets through, and nothing is sent to
 * "Cardano" before every named admin has signed.
 */

const ORIGIN = "http://localhost:3000";
const session = (userId: string) => ({
  cookie: `cs_standin_session=${userId}`,
  "x-csrf-token": `standin-csrf-${userId}`,
});
const ADMIN = session("demo-admin");
const OTHERS = ["demo-carrier", "demo-exporter", "demo-importer"];

// The stand-in answers a read at once; a promise all the same, as the browser gets one.
const get = (path: string, headers: Record<string, string> = ADMIN) =>
  Promise.resolve(GET(new NextRequest(`${ORIGIN}/mock-api${path}`, { headers })));

let keys = 0;
function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = ADMIN,
  key: string | null = `key-${++keys}`,
) {
  return POST(
    new NextRequest(`${ORIGIN}/mock-api${path}`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        ...(key === null ? {} : { "idempotency-key": key }),
      },
      body: JSON.stringify(body),
    }),
  );
}

const Problem = z.object({ type: z.string(), status: z.number(), detail: z.string().optional() });
const problemOf = async (response: Response) => Problem.parse(await response.json());
const Updates = z.object({ items: z.array(RegistryUpdateSchema) });
const Witness = z.object({ witness: z.string() });

const START = Date.parse("2026-12-10T09:00:00.000Z");
const [ADMIN_1, ADMIN_2, ADMIN_3] = [adminKey(1), adminKey(2), adminKey(3)];

/** The registry as the admin's pages read it, with the stand-in's route in place of the network. */
async function registryNow(): Promise<AdminRegistry> {
  vi.stubGlobal("fetch", (input: string) => get(new URL(input, ORIGIN).pathname.replace(/^\/mock-api/, "")));
  const read = await readAdminRegistry(undefined, f.DEPLOYED, true);
  if (read.state !== "ok") throw new Error("the registry was not read");
  return read;
}

/** The registry with one more carrier: the change most of these tests make. */
const withCarrier = (registry: AdminRegistry, code = "NEW1", key = NEW_KEY): DatumFile => {
  const file = datumFile(registry.datum);
  return { ...file, carriers: [...file.carriers, { keyHash: key, code }] };
};

async function build(change: Partial<{ datum: unknown; basedOn: unknown; signers: unknown }> = {}) {
  const registry = await registryNow();
  return post("/v1/admin/registry-updates", {
    datum: withCarrier(registry),
    basedOn: registry.utxo,
    signers: [ADMIN_1, ADMIN_2],
    ...change,
  });
}
async function built(change?: Parameters<typeof build>[0]): Promise<RegistryUpdate> {
  const response = await build(change);
  expect(response.status).toBe(201);
  return RegistryUpdateSchema.parse(await response.json());
}
const updateNow = async (id: string) =>
  RegistryUpdateSchema.parse(await (await get(`/v1/admin/registry-updates/${id}`)).json());
const txNow = async (id: string) =>
  TransactionSchema.parse(await (await get(`/v1/transactions/${id}`)).json());

const practice = async (update: RegistryUpdate, key: string) =>
  Witness.parse(
    await (await get(`/v1/demo/admin/practice-witness?update=${update.id}&keyHash=${key}`)).json(),
  ).witness;
const sign = async (update: RegistryUpdate, key: string) =>
  post(`/v1/transactions/${update.transactionId}/witnesses`, { witnessSet: await practice(update, key) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START);
  resetStore();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("who may change the registry", () => {
  it.each(OTHERS)("refuses every registry update call to %s", async (user) => {
    const update = await built();
    const them = session(user);
    for (const path of [
      "/v1/admin/registry-updates",
      `/v1/admin/registry-updates/${update.id}`,
      `/v1/demo/admin/practice-witness?update=${update.id}&keyHash=${ADMIN_1}`,
    ]) {
      const response = await get(path, them);
      expect(response.status).toBe(403);
      expect((await problemOf(response)).type).toBe("urn:clearshade:problem:forbidden");
    }

    const registry = await registryNow();
    const refused = await post(
      "/v1/admin/registry-updates",
      { datum: withCarrier(registry, "NEW2"), basedOn: registry.utxo, signers: [ADMIN_1, ADMIN_2] },
      them,
    );
    expect(refused.status).toBe(403);
    expect(Updates.parse(await (await get("/v1/admin/registry-updates")).json()).items).toHaveLength(1);
  });

  it.each(OTHERS)("does not let %s add a witness: to them the transaction does not exist", async (user) => {
    const update = await built();
    const witnessSet = await practice(update, ADMIN_1);
    const response = await post(
      `/v1/transactions/${update.transactionId}/witnesses`,
      { witnessSet },
      session(user),
    );
    expect(response.status).toBe(404);
    expect((await updateNow(update.id)).signatures).toEqual([]);
  });

  it("refuses someone who is not signed in, and a request without the CSRF token", async () => {
    expect((await get("/v1/admin/registry-updates", {})).status).toBe(401);
    expect((await post("/v1/admin/registry-updates", {}, {})).status).toBe(401);
    const response = await post("/v1/admin/registry-updates", {}, { cookie: ADMIN.cookie });
    expect(response.status).toBe(403);
    expect((await problemOf(response)).type).toBe("urn:clearshade:problem:csrf-failed");
  });

  it("needs an idempotency key to build, and builds once for one key", async () => {
    const registry = await registryNow();
    const body = { datum: withCarrier(registry), basedOn: registry.utxo, signers: [ADMIN_1, ADMIN_2] };
    const without = await post("/v1/admin/registry-updates", body, ADMIN, null);
    expect(without.status).toBe(400);
    expect((await problemOf(without)).type).toBe("urn:clearshade:problem:idempotency-key-required");

    const first = RegistryUpdateSchema.parse(
      await (await post("/v1/admin/registry-updates", body, ADMIN, "same")).json(),
    );
    const second = RegistryUpdateSchema.parse(
      await (await post("/v1/admin/registry-updates", body, ADMIN, "same")).json(),
    );
    expect(second.id).toBe(first.id);
    expect(Updates.parse(await (await get("/v1/admin/registry-updates")).json()).items).toHaveLength(1);
  });

  it("has nothing at an update that does not exist, or at another admin path to post to", async () => {
    expect((await get("/v1/admin/registry-updates/ru-nothing")).status).toBe(404);
    expect((await post("/v1/admin/members", {})).status).toBe(404);
  });
});

describe("building an update", () => {
  it("builds a transaction the admin's own check lets through, saying what was asked for", async () => {
    const registry = await registryNow();
    const update = await built();
    expect(update).toMatchObject({
      status: "built",
      createdBy: "Dilini Jayasuriya",
      basedOn: registry.utxo,
      signers: [ADMIN_1, ADMIN_2],
      signatures: [],
      validTo: new Date(START + UPDATE_LIFE).toISOString(),
    });

    const summary = checkRegistryUpdateTx(update.unsignedTx, {
      token: registry.token,
      utxo: registry.utxo,
      current: registry.datum,
      now: Date.now(),
    });
    expect(datumFile(summary.next)).toEqual(withCarrier(registry));
    expect(summary.signers).toEqual([ADMIN_1, ADMIN_2]);
    expect(summary.otherSigners).toEqual([]);
    expect(summary.validUntil).toBe(START + UPDATE_LIFE);
  });

  it("shows the transaction as waiting for each named admin and the fee sponsor", async () => {
    const update = await built({ signers: [ADMIN_3, ADMIN_1] });
    const tx = await txNow(update.transactionId);
    expect(tx).toMatchObject({ purpose: "registry_update", status: "built", validTo: update.validTo });
    expect(tx.requiredSigners).toEqual([
      { role: "admin key 3", signed: false },
      { role: "admin key 1", signed: false },
      { role: "fee sponsor", signed: false },
    ]);
  });

  it("lists the updates newest first, and gives each by its ID", async () => {
    const first = await built();
    vi.setSystemTime(START + 60_000);
    const registry = await registryNow();
    const second = await built({ datum: withCarrier(registry, "NEW2") });
    const list = Updates.parse(await (await get("/v1/admin/registry-updates")).json()).items;
    expect(list.map((update) => update.id)).toEqual([second.id, first.id]);
    expect(await updateNow(first.id)).toEqual(list[1]);
  });

  it("does not change the registry by building", async () => {
    const before = await registryNow();
    await built();
    expect(await registryNow()).toEqual(before);
  });

  /** The problem a refused build is answered with: its status, type and detail. */
  const refusedWith = async (change: Parameters<typeof build>[0]) => problemOf(await build(change));

  it.each([
    ["a threshold of 0", (file: DatumFile) => ({ ...file, threshold: 0 })],
    ["a threshold above the number of admins", (file: DatumFile) => ({ ...file, threshold: 4 })],
    [
      "a carrier code another carrier has",
      (file: DatumFile) => ({
        ...file,
        carriers: [...file.carriers, { keyHash: NEW_KEY, code: "SOLU" }],
      }),
    ],
    [
      "a carrier code in lower case",
      (file: DatumFile) => ({
        ...file,
        carriers: [...file.carriers, { keyHash: NEW_KEY, code: "new1" }],
      }),
    ],
    ["a bank twice", (file: DatumFile) => ({ ...file, banks: [...file.banks, file.banks[0]!] })],
    ["an admin twice", (file: DatumFile) => ({ ...file, admins: [...file.admins, file.admins[0]!] })],
    [
      "a key of the wrong length",
      (file: DatumFile) => ({ ...file, banks: [...file.banks, "ab".repeat(27)] }),
    ],
    ["another version", (file: DatumFile) => ({ ...file, version: 2 })],
    ["a field the datum does not have", (file: DatumFile) => ({ ...file, note: "x" })],
  ])("refuses a registry with %s", async (_, change) => {
    const registry = await registryNow();
    const refused = await refusedWith({ datum: change(datumFile(registry.datum)) });
    expect(refused).toMatchObject({ status: 400, type: "urn:clearshade:problem:validation-error" });
    expect(Updates.parse(await (await get("/v1/admin/registry-updates")).json()).items).toEqual([]);
  });

  it.each([
    ["fewer signers than the threshold", [ADMIN_1], /needs 2 admin signatures/],
    ["no signer", [], undefined],
    ["a signer named twice", [ADMIN_1, ADMIN_1], /named once/],
    ["a signer that is no admin", [ADMIN_1, NEW_KEY], /must be an admin/],
    ["a signer that is not a key hash", [ADMIN_1, "admin-2"], undefined],
  ])("refuses %s", async (_, signers, detail) => {
    const refused = await refusedWith({ signers });
    expect(refused).toMatchObject({ status: 400, type: "urn:clearshade:problem:validation-error" });
    if (detail) expect(refused.detail).toMatch(detail);
  });

  it("refuses a draft made from a registry output that is not the current one", async () => {
    const registry = await registryNow();
    for (const basedOn of [
      { txHash: "6f".repeat(32), index: 0 },
      { ...registry.utxo, index: 1 },
    ]) {
      const refused = await refusedWith({ basedOn });
      expect(refused).toMatchObject({ status: 409, type: "urn:clearshade:problem:conflict" });
      expect(refused.detail).toMatch(/has changed since this draft was made/);
    }
  });

  it("builds with every admin named", async () => {
    const all = await built({ signers: [ADMIN_1, ADMIN_2, ADMIN_3] });
    expect(all.signers).toHaveLength(3);
  });
});

describe("collecting signatures", () => {
  it("gives a made-up witness only for one of its own made-up admin keys", async () => {
    const update = await built();
    const read = readWitness(await practice(update, ADMIN_2));
    expect(read.witnesses.map((witness) => witness.keyHash)).toEqual([ADMIN_2]);

    const missing = (query: string) => get(`/v1/demo/admin/practice-witness?${query}`);
    expect((await missing(`update=${update.id}&keyHash=${NEW_KEY}`)).status).toBe(404);
    expect((await missing(`update=ru-nothing&keyHash=${ADMIN_1}`)).status).toBe(404);
    expect((await missing(`keyHash=${ADMIN_1}`)).status).toBe(404);
  });

  it("counts one signature and sends nothing: the transaction waits for the other admin", async () => {
    const update = await built();
    const response = await sign(update, ADMIN_1);
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ status: "built" });

    vi.setSystemTime(START + 5 * 60_000);
    const waiting = await updateNow(update.id);
    expect(waiting.status).toBe("built");
    expect(waiting.signatures).toEqual([{ keyHash: ADMIN_1, signedAt: new Date(START).toISOString() }]);
    expect((await txNow(update.transactionId)).requiredSigners).toEqual([
      { role: "admin key 1", signed: true },
      { role: "admin key 2", signed: false },
      { role: "fee sponsor", signed: false },
    ]);
  });

  it("expires cleanly with one signature only, and the registry stays as it was", async () => {
    const before = await registryNow();
    const update = await built();
    await sign(update, ADMIN_1);

    vi.setSystemTime(START + UPDATE_LIFE - 1);
    expect((await updateNow(update.id)).status).toBe("built");
    vi.setSystemTime(START + UPDATE_LIFE);
    expect((await updateNow(update.id)).status).toBe("expired");
    expect((await txNow(update.transactionId)).status).toBe("expired");

    const late = await sign(update, ADMIN_2);
    expect(late.status).toBe(409);
    expect((await problemOf(late)).detail).toMatch(/validity has ended/);

    vi.setSystemTime(START + UPDATE_LIFE + 60 * 60_000);
    expect((await updateNow(update.id)).status).toBe("expired");
    expect((await updateNow(update.id)).signatures).toHaveLength(1);
    expect(await registryNow()).toEqual(before);
  });

  it("sends the transaction with the last signature, and replaces the registry once it is confirmed", async () => {
    const before = await registryNow();
    const update = await built();
    await sign(update, ADMIN_1);
    vi.setSystemTime(START + 60_000);
    const last = await sign(update, ADMIN_2);
    expect(last.status).toBe(202);
    expect(await last.json()).toEqual({ status: "signed" });

    const signed = await updateNow(update.id);
    expect(signed.status).toBe("signed");
    expect(signed.signatures.map((signature) => signature.keyHash)).toEqual([ADMIN_1, ADMIN_2]);
    // Signed is not confirmed: the registry is still the old one.
    expect(await registryNow()).toEqual(before);

    vi.setSystemTime(START + 60_000 + 3000);
    expect((await updateNow(update.id)).status).toBe("submitted");
    expect(await registryNow()).toEqual(before);

    vi.setSystemTime(START + 60_000 + 15_000);
    expect((await updateNow(update.id)).status).toBe("confirmed");
    const after = await registryNow();
    expect(datumFile(after.datum)).toEqual(withCarrier(before));
    // Another output holds the registry now.
    expect(after.utxo).not.toEqual(before.utxo);
    expect(after.token).toEqual(before.token);
  });

  it("takes both signatures in one witness set", async () => {
    const update = await built();
    const both = [await practice(update, ADMIN_1), await practice(update, ADMIN_2)].flatMap(
      (witness) => readWitness(witness).witnesses,
    );
    const response = await post(`/v1/transactions/${update.transactionId}/witnesses`, {
      witnessSet: readWitness(witnessFor(...both.map((witness) => witness.vkey))).witnessSet,
    });
    expect(await response.json()).toEqual({ status: "signed" });
    expect((await updateNow(update.id)).signatures).toHaveLength(2);
  });

  it("needs every named admin, not only as many as the threshold", async () => {
    const update = await built({ signers: [ADMIN_1, ADMIN_2, ADMIN_3] });
    await sign(update, ADMIN_1);
    expect(await (await sign(update, ADMIN_3)).json()).toEqual({ status: "built" });
    expect((await updateNow(update.id)).status).toBe("built");
    expect(await (await sign(update, ADMIN_2)).json()).toEqual({ status: "signed" });
  });

  it("refuses a witness from a key that is no admin, and one from an admin the transaction does not name", async () => {
    const update = await built();
    const stranger = await post(`/v1/transactions/${update.transactionId}/witnesses`, {
      witnessSet: witnessFor(STRANGER_VKEY),
    });
    expect(stranger.status).toBe(422);
    expect(await problemOf(stranger)).toMatchObject({
      type: "urn:clearshade:problem:witness-not-a-signer",
      detail: "This signature is from a key that is not an admin of the registry.",
    });

    const unnamed = await sign(update, ADMIN_3);
    expect(unnamed.status).toBe(422);
    expect((await problemOf(unnamed)).detail).toMatch(/does not name it as a signer/);

    // One stranger in a set spoils the set: the admin's own witness beside it is not taken either.
    const mixed = readWitness(await practice(update, ADMIN_1)).witnesses[0]!;
    const set = await post(`/v1/transactions/${update.transactionId}/witnesses`, {
      witnessSet: witnessFor(mixed.vkey, STRANGER_VKEY),
    });
    expect(set.status).toBe(422);
    expect((await updateNow(update.id)).signatures).toEqual([]);
  });

  it("refuses the same admin's signature twice", async () => {
    const update = await built();
    await sign(update, ADMIN_1);
    const again = await sign(update, ADMIN_1);
    expect(again.status).toBe(409);
    expect((await problemOf(again)).detail).toBe("This admin's signature has already been collected.");
    expect((await updateNow(update.id)).signatures).toHaveLength(1);
  });

  it("refuses anything more once every signature is in", async () => {
    const update = await built();
    await sign(update, ADMIN_1);
    await sign(update, ADMIN_2);
    const more = await sign(update, ADMIN_2);
    expect(more.status).toBe(409);
    expect((await problemOf(more)).detail).toMatch(/has already arrived/);
  });

  it.each([
    ["nothing", {}],
    ["words", { witnessSet: "admin-1" }],
    ["a number", { witnessSet: 7 }],
    ["a whole transaction", { witnessSet: "84a0a0f5f6" }],
    ["a witness set without a signature", { witnessSet: "a10080" }],
  ])("refuses %s for a witness", async (_, body) => {
    const update = await built();
    const response = await post(`/v1/transactions/${update.transactionId}/witnesses`, body);
    expect(response.status).toBe(400);
    expect((await problemOf(response)).type).toBe("urn:clearshade:problem:validation-error");
  });

  it("needs an idempotency key for a witness", async () => {
    const update = await built();
    const witnessSet = await practice(update, ADMIN_1);
    const response = await post(
      `/v1/transactions/${update.transactionId}/witnesses`,
      { witnessSet },
      ADMIN,
      null,
    );
    expect(response.status).toBe(400);
    expect((await updateNow(update.id)).signatures).toEqual([]);
  });
});

describe("two updates of the same registry", () => {
  it("lets one go first, and refuses the other's last signature while it is on its way and after", async () => {
    const registry = await registryNow();
    const first = await built();
    const second = await built({ datum: withCarrier(registry, "NEW2", "9c".repeat(28)) });
    await sign(first, ADMIN_1);
    await sign(second, ADMIN_1);
    await sign(first, ADMIN_2);

    // The first is on its way: the second cannot be sent beside it.
    const busy = await sign(second, ADMIN_2);
    expect(busy.status).toBe(409);
    expect((await problemOf(busy)).detail).toMatch(/Another registry update is on its way/);

    // The first is confirmed: the output the second would spend is gone.
    vi.setSystemTime(START + 20_000);
    expect((await updateNow(first.id)).status).toBe("confirmed");
    const gone = await sign(second, ADMIN_2);
    expect(gone.status).toBe(409);
    expect((await problemOf(gone)).detail).toMatch(/has changed since this update was built/);
    expect((await updateNow(second.id)).signatures).toHaveLength(1);

    const after = await registryNow();
    expect(after.datum.carriers.map((carrier) => carrier.code)).toEqual(["SOLU", "NEW1"]);
    // The page's own check refuses the second for the same reason.
    expect(() =>
      checkRegistryUpdateTx(second.unsignedTx, {
        token: after.token,
        utxo: after.utxo,
        current: after.datum,
        now: Date.now(),
      }),
    ).toThrow("registry-not-spent");
  });

  it("builds the next update on the new output, and applies it in turn", async () => {
    const first = await built();
    await sign(first, ADMIN_1);
    await sign(first, ADMIN_2);
    vi.setSystemTime(START + 20_000);
    const middle = await registryNow();

    const file = datumFile(middle.datum);
    const change = { ...file, banks: file.banks.slice(1), threshold: 3 };
    // The old output is no longer one to build on.
    expect((await build({ datum: change, basedOn: first.basedOn })).status).toBe(409);

    const second = await built({ datum: change, signers: [ADMIN_3, ADMIN_1] });
    expect(second.basedOn).toEqual(middle.utxo);
    await sign(second, ADMIN_3);
    expect(await (await sign(second, ADMIN_1)).json()).toEqual({ status: "signed" });
    vi.setSystemTime(START + 40_000);
    const after = await registryNow();
    expect(after.datum.banks).toEqual(middle.datum.banks.slice(1));
    expect(after.datum.threshold).toBe(3);
    expect(after.utxo).not.toEqual(middle.utxo);
  });
});

describe("what the rest of the admin's screens see of an update", () => {
  const actions = async (filter: string) =>
    AuditPageSchema.parse(await (await get(`/v1/admin/audit-log?action=${filter}`)).json()).items;

  it("records the build, each signature and the confirmation in the audit log", async () => {
    const update = await built();
    vi.setSystemTime(START + 60_000);
    await sign(update, ADMIN_1);
    vi.setSystemTime(START + 120_000);
    await sign(update, ADMIN_2);

    const before = await actions("registry.update");
    expect(before.map((entry) => entry.action)).toEqual([
      "registry.update.witness-added",
      "registry.update.witness-added",
      "registry.update.built",
    ]);
    expect(before.every((entry) => entry.target === `Registry update ${update.id}`)).toBe(true);
    expect(before.every((entry) => entry.transactionId === update.transactionId)).toBe(true);
    expect(before.at(-1)).toMatchObject({
      at: new Date(START).toISOString(),
      actor: { name: "Dilini Jayasuriya" },
    });

    vi.setSystemTime(START + 180_000);
    const [confirmed] = await actions("registry.update.confirmed");
    expect(confirmed).toMatchObject({
      actor: { name: "Platform worker" },
      transactionId: update.transactionId,
    });
    expect(confirmed?.txHash).toMatch(/^[0-9a-f]{64}$/);
    // Confirmed when Cardano confirmed it, not when someone next looked.
    expect(Date.parse(confirmed!.at)).toBeLessThan(START + 180_000);
    expect(Date.parse(confirmed!.at)).toBeGreaterThan(START + 120_000);
    // Once, however often the log is read.
    expect(await actions("registry.update.confirmed")).toHaveLength(1);
  });

  it("records nothing for an update that was refused", async () => {
    await build({ signers: [ADMIN_1] });
    expect(await actions("registry.update")).toEqual([]);
  });

  it("has no name for a key that an update added: Cardano holds the key, the platform has yet to learn the name", async () => {
    const update = await built();
    await sign(update, ADMIN_1);
    await sign(update, ADMIN_2);
    vi.setSystemTime(START + 20_000);

    const after = await registryNow();
    expect(after.datum.carriers.map((carrier) => carrier.key)).toContain(NEW_KEY);
    const names = z
      .object({ items: z.array(MemberNameSchema) })
      .parse(await (await get("/v1/admin/members")).json()).items;
    expect(names.some((name) => name.keyHash === NEW_KEY)).toBe(false);
    expect(names.filter((name) => name.kind === "carrier").map((name) => name.name)).toEqual([
      "Serendib Ocean Lines",
    ]);
  });

  it("counts the confirmed update as the last confirmed transaction", async () => {
    const update = await built();
    await sign(update, ADMIN_1);
    await sign(update, ADMIN_2);
    vi.setSystemTime(START + 20_000);
    const health = z
      .object({ lastConfirmedTransaction: z.object({ id: z.string(), purpose: z.string() }) })
      .parse(await (await get("/v1/admin/health")).json());
    expect(health.lastConfirmedTransaction).toEqual({ id: update.transactionId, purpose: "registry_update" });
  });
});
