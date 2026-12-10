import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { midnightConfig } from "@clearshade/midnight";
import { deployRegistry, memberLeafOf, type RegistryTransport } from "@clearshade/midnight/registry";
import { simulatedRegistry, type SimulatedRegistry } from "@clearshade/midnight/testing";
import { describe, expect, it } from "vitest";

import {
  MidnightNotReady,
  startMidnight,
  type MidnightService,
  type OpenedWallet,
  type StartMidnightOptions,
} from "../src/midnight/client.js";
import {
  checkCardanoDeployment,
  DeploymentError,
  readMidnightDeployment,
} from "../src/midnight/deployment.js";
import { secretForms, TEST_SECRETS } from "./helpers.js";

/** TEST VALUES: fixed byte patterns, never used anywhere real. */
const ADMIN_SECRET = Uint8Array.from(Buffer.alloc(32, 0xe5));
const MEMBER_SECRET = Uint8Array.from(Buffer.from(TEST_SECRETS.memberSecret, "hex"));
const SEED = TEST_SECRETS.walletSeed;

const CONFIG = midnightConfig("undeployed");
const DUST = 10n ** 15n;

type Fake = {
  wallet: OpenedWallet;
  /** Lets the wallet's sync finish. */
  finishSync: () => void;
  failSync: (error: Error) => void;
  stopped: () => number;
};

function fakeWallet(transport: RegistryTransport, dust = 500n * DUST): Fake {
  let finish: () => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const synced = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  let stops = 0;
  return {
    wallet: {
      sync: () => synced,
      status: () => Promise.resolve({ synced: true, dust }),
      transport: () => transport,
      stop: () => {
        stops += 1;
        // A wallet stopped mid-sync never finishes it.
        fail(new Error("stopped"));
        return Promise.resolve();
      },
    },
    finishSync: finish,
    failSync: fail,
    stopped: () => stops,
  };
}

type Setup = {
  registry: SimulatedRegistry;
  address: string;
  fake: Fake;
  service: MidnightService;
  opened: { seed: string; stateDir: string }[];
  logged: { level: string; fields: Record<string, unknown>; message: string }[];
  sleeps: number[];
};

async function start(
  options: {
    member?: boolean;
    address?: string;
    dust?: bigint;
    open?: (setup: { fake: Fake; attempt: number }) => Promise<OpenedWallet>;
    overrides?: Partial<StartMidnightOptions>;
  } = {},
): Promise<Setup> {
  const registry = simulatedRegistry();
  const { client: admin } = await deployRegistry(registry.deps, {
    maxClaimLife: 31_536_000n,
    adminSecret: ADMIN_SECRET,
  });
  if (options.member ?? true) await admin.addMember(memberLeafOf(MEMBER_SECRET));

  const fake = fakeWallet(registry.transport, options.dust);
  const opened: Setup["opened"] = [];
  const logged: Setup["logged"] = [];
  const sleeps: number[] = [];
  let attempt = 0;
  const service = startMidnight({
    config: CONFIG,
    contractAddress: options.address ?? admin.address,
    keys: {
      openMidnightWallet: (open) => open(SEED),
      memberSecret: () => Uint8Array.from(MEMBER_SECRET),
    },
    open: (walletOptions) => {
      opened.push({ seed: walletOptions.seed, stateDir: walletOptions.stateDir });
      walletOptions.log("syncing, 60 s: shielded done");
      attempt += 1;
      return options.open ? options.open({ fake, attempt }) : Promise.resolve(fake.wallet);
    },
    source: registry.source,
    stateDir: "/tmp/test-wallet-state",
    minimumDust: 60n * DUST,
    log: {
      info: (fields, message) => logged.push({ level: "info", fields, message }),
      warn: (fields, message) => logged.push({ level: "warn", fields, message }),
    },
    sleep: (ms) => {
      sleeps.push(ms);
      return new Promise((resolve) => setTimeout(resolve, 1));
    },
    ...options.overrides,
  });
  return { registry, address: admin.address, fake, service, opened, logged, sleeps };
}

/** Lets the start-up loop run until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  for (let turn = 0; turn < 2000 && !check(); turn += 1)
    await new Promise((resolve) => setTimeout(resolve, 1));
  if (!check()) throw new Error("the condition never held");
}

describe("the Midnight start-up", () => {
  it("returns at once, and is not ready until the wallet has synced", async () => {
    const { service, fake } = await start();
    await until(() => true);

    const before = await service.status();
    expect(before).toMatchObject({ phase: "syncing", synced: false, dust: null, lowDust: false });
    expect(() => service.registry()).toThrow(MidnightNotReady);
    expect(() => service.registry()).toThrow("not ready yet (syncing)");

    fake.finishSync();
    await service.settled();

    expect(await service.status()).toEqual({
      phase: "ready",
      synced: true,
      dust: 500n * DUST,
      lowDust: false,
      member: true,
    });
    expect(service.registry().address).toBe(service.address);
    await service.stop();
  });

  it("reads claims before the wallet is synced: reading needs no wallet", async () => {
    const { service } = await start();
    const key = Uint8Array.from(Buffer.alloc(32, 9));
    await expect(service.reader.checkShipment(key)).resolves.toMatchObject({ financed: false, claim: null });
    await expect(service.reader.readRegistry()).resolves.toMatchObject({ memberCount: 1n });
    await service.stop();
  });

  it("joins the registry as this bank: a claim it registers goes through with its member secret", async () => {
    const { service, fake, registry } = await start();
    fake.finishSync();
    await service.settled();

    const key = Uint8Array.from(Buffer.alloc(32, 9));
    const claimSecret = Uint8Array.from(Buffer.alloc(32, 0x5c)); // TEST VALUE
    const now = await service.reader.latestBlockTime();
    await service.registry().registerClaim({ key, registeredAt: now, expiresAt: now + 86_400n, claimSecret });

    await expect(service.reader.checkShipment(key)).resolves.toMatchObject({ financed: true });
    const call = registry.calls.at(-1);
    expect(call?.call.circuit).toBe("registerClaim");
    await service.stop();
  });

  it("gives the seed to the wallet opener and to nothing else", async () => {
    const { service, fake, opened, logged } = await start();
    fake.finishSync();
    await service.settled();

    expect(opened).toEqual([{ seed: SEED, stateDir: "/tmp/test-wallet-state" }]);
    const everything = JSON.stringify(
      { logged, status: await service.status(), keys: Object.keys(service) },
      (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value),
    );
    for (const form of secretForms()) expect(everything).not.toContain(form);
    // The wallet's progress lines are logged under a field of their own.
    expect(logged).toContainEqual({
      level: "info",
      fields: { wallet: "syncing, 60 s: shielded done" },
      message: "midnight wallet",
    });
    await service.stop();
  });

  it("warns when the wallet's DUST is below the minimum", async () => {
    const { service, fake } = await start({ dust: 59n * DUST });
    fake.finishSync();
    await service.settled();
    expect(await service.status()).toMatchObject({ synced: true, dust: 59n * DUST, lowDust: true });
    await service.stop();

    const enough = await start({ dust: 60n * DUST });
    enough.fake.finishSync();
    await enough.service.settled();
    expect(await enough.service.status()).toMatchObject({ dust: 60n * DUST, lowDust: false });
    await enough.service.stop();
  });

  it("says when this bank's leaf is not in the member tree", async () => {
    const { service, fake } = await start({ member: false });
    fake.finishSync();
    await service.settled();
    expect(await service.status()).toMatchObject({ synced: true, member: false });
    await service.stop();
  });

  it("is never ready at an address that holds no registry, and keeps trying", async () => {
    const { service, fake, logged, sleeps } = await start({ address: "sim-contract-404" });
    fake.finishSync();
    await until(() => sleeps.length >= 3);

    expect((await service.status()).synced).toBe(false);
    expect(() => service.registry()).toThrow(MidnightNotReady);
    // 5 s, 10 s, 20 s, ... between tries.
    expect(sleeps.slice(0, 3)).toEqual([5_000, 10_000, 20_000]);
    const warning = logged.find((line) => line.level === "warn");
    expect(warning?.message).toBe("midnight start-up failed; trying again");
    expect(Object.keys(warning?.fields ?? {}).sort()).toEqual(["failures", "reason"]);
    await service.stop();
    expect((await service.status()).phase).toBe("stopped");
  });

  it("opens the wallet again after a failure, and caps the wait at a minute", async () => {
    const { service, fake, opened, sleeps, logged } = await start({
      open: ({ fake: wallet, attempt }) =>
        attempt <= 6
          ? Promise.reject(new Error(`cannot reach the node with seed ${SEED}`))
          : Promise.resolve(wallet.wallet),
    });
    fake.finishSync();
    await service.settled();

    expect(opened).toHaveLength(7);
    expect(sleeps).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
    expect((await service.status()).synced).toBe(true);
    // The failure is logged by its class, never by its message.
    expect(logged.filter((line) => line.level === "warn").map((line) => line.fields.reason)).toEqual(
      Array(6).fill("Error"),
    );
    expect(JSON.stringify(logged)).not.toContain(SEED);
    await service.stop();
  });

  it("stops the wallet when the node stops, also in the middle of a sync", async () => {
    const { service, fake } = await start();
    await until(() => true);
    expect(fake.stopped()).toBe(0);

    await service.stop();

    expect(fake.stopped()).toBe(1);
    expect((await service.status()).phase).toBe("stopped");
    expect(() => service.registry()).toThrow(MidnightNotReady);
  });

  it("stops a wallet that was ready", async () => {
    const { service, fake } = await start();
    fake.finishSync();
    await service.settled();
    await service.stop();
    expect(fake.stopped()).toBe(1);
    expect(() => service.registry()).toThrow("not ready yet (stopped)");
  });
});

describe("the deployment records", () => {
  const dir = mkdtempSync(join(tmpdir(), "bank-node-deployments-"));
  const file = (name: string, content: string) => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const record = {
    network: "preview",
    contractAddress: "0200abcdef",
    deployTx: "tx",
    deployBlock: 1,
    memberCount: 3,
  };

  it("gives the registry's address", () => {
    expect(readMidnightDeployment(file("ok.json", JSON.stringify(record)), "preview")).toBe("0200abcdef");
  });

  it("refuses a record of another network: a local address must never be used on Preview", () => {
    const path = file("local.json", JSON.stringify({ ...record, network: "undeployed" }));
    expect(() => readMidnightDeployment(path, "preview")).toThrow(
      "MIDNIGHT_DEPLOYMENT records a deployment on undeployed, but MIDNIGHT_NETWORK_ID is preview.",
    );
    expect(readMidnightDeployment(path, "undeployed")).toBe("0200abcdef");
  });

  it.each([
    ["a missing file", join(dir, "absent.json"), "cannot be read"],
    ["a file that is not JSON", file("bad.json", "{"), "is not JSON"],
    [
      "a record with no address",
      file("empty.json", JSON.stringify({ network: "preview" })),
      "not a registry deployment record",
    ],
    [
      "a record with an empty address",
      file("blank.json", JSON.stringify({ ...record, contractAddress: "" })),
      "not a registry deployment record",
    ],
  ])("refuses %s", (_what, path, message) => {
    expect(() => readMidnightDeployment(path, "preview")).toThrow(DeploymentError);
    expect(() => readMidnightDeployment(path, "preview")).toThrow(message);
  });

  it("checks that the Cardano record is there and is an object", () => {
    expect(() =>
      checkCardanoDeployment(file("cardano.json", JSON.stringify({ network: "preprod" }))),
    ).not.toThrow();
    expect(() => checkCardanoDeployment(join(dir, "absent.json"))).toThrow(
      "CARDANO_DEPLOYMENT names a file that cannot be read",
    );
    expect(() => checkCardanoDeployment(file("list.json", "[]"))).toThrow("not a deployment record");
    expect(() => checkCardanoDeployment(file("null.json", "null"))).toThrow("not a deployment record");
  });
});
