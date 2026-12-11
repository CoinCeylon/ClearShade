import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { pureCircuits, toHex } from "@clearshade/financing-registry";
import { joinRegistry, memberLeafOf, type RegistryDeps } from "@clearshade/midnight/registry";
import { simulatedRegistry, type SimulatedRegistry } from "@clearshade/midnight/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runAudit } from "../src/lib/audit-claim.js";
import { AUDIT_TAGS_FILE, membersFile, readMembers } from "../src/lib/consortium-records.js";
import {
  CONSORTIUM_PASSWORD_FILE,
  CONSORTIUM_STATE_DIR,
  consortiumStore,
  readStorePassword,
} from "../src/lib/consortium-store.js";
import { deployToNetwork, type DeployRun } from "../src/lib/registry-deploy.js";
import { deploymentRelativePath, MidnightDeploymentSchema } from "../src/lib/registry-files.js";

/*
 * `pnpm deploy:midnight --network preview` (#27, item 6) without a network: the same steps the
 * script runs once its wallet is open, against the simulated registry of @clearshade/midnight
 * (the real circuits and the real registry client) and a temporary folder for every file.
 * Nothing here reaches Preview, and the repository's own .keys/ and deployments/ are untouched.
 * TEST VALUES ONLY: every secret is 32 copies of one byte.
 */

const filled = (byte: number) => new Uint8Array(32).fill(byte);

const ADMIN_SECRET = filled(0xad);
const BANK_A = filled(0xa1);
const BANK_B = filled(0xb2);
const BANK_C = filled(0xc3);
const THREE = [
  { party: "bank-a", memberSecret: BANK_A },
  { party: "bank-b", memberSecret: BANK_B },
  { party: "bank-c", memberSecret: BANK_C },
];
const BUILT = { toolchain: "0.37.0", languageVersion: "0.29.0" };
const FIRST_RUN = new Date("2026-12-11T12:00:00.000Z");
const LATER = new Date("2026-12-12T09:30:00.000Z");
const NO_WAIT = { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() };
const EXPLORER = "https://explorer.example.org/tx/{hash}";

/** What no line and no committed file may hold: secrets, audit tags, and the banks' leaves. */
const UNPRINTABLE = [ADMIN_SECRET, BANK_A, BANK_B, BANK_C]
  .flatMap((secret) => [secret, pureCircuits.auditTag(secret), memberLeafOf(secret)])
  .map(toHex);

describe("the Midnight deployment, as the script runs it", () => {
  let root: string;
  let registry: SimulatedRegistry;
  let deps: RegistryDeps;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "registry-deploy-"));
    registry = simulatedRegistry();
    deps = { ...registry.deps, config: { explorerTxUrl: EXPLORER } };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const run = (overrides: Partial<DeployRun> = {}): DeployRun => ({
    network: "preview",
    adminSecret: ADMIN_SECRET,
    members: THREE,
    place: { root, isIgnored: (path) => path.startsWith(".keys/") },
    built: BUILT,
    now: () => FIRST_RUN,
    waiting: NO_WAIT,
    ...overrides,
  });
  const deploy = async (overrides: Partial<DeployRun> = {}, through = deps) => {
    const lines: string[] = [];
    const outcome = await deployToNetwork(through, run(overrides), (line) => lines.push(line));
    return { ...outcome, lines };
  };
  /** Every file under the temporary root: its content and its time of change. */
  const files = (dir = root): Record<string, { content: string; changed: number }> =>
    Object.fromEntries(
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        return entry.isDirectory()
          ? Object.entries(files(path))
          : [
              [
                path.slice(root.length + 1),
                { content: readFileSync(path, "utf8"), changed: statSync(path).mtimeMs },
              ],
            ];
      }),
    );
  const recordFile = (network: "preview" | "undeployed" = "preview") =>
    JSON.parse(readFileSync(join(root, deploymentRelativePath(network)), "utf8")) as Record<string, unknown>;
  const messageOf = async (attempt: Promise<unknown>): Promise<string> => {
    try {
      await attempt;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
    throw new Error("expected the deployment to fail, and it did not");
  };

  it("deploys on Preview, onboards the three banks and writes deployments/midnight-preview.json", async () => {
    const { result, record, path, lines } = await deploy();

    expect(result).toMatchObject({ deployed: true, memberCount: 3, maxClaimLife: 31_536_000n });
    expect(result.added.map(({ party, index }) => [party, index])).toEqual([
      ["bank-a", 0n],
      ["bank-b", 1n],
      ["bank-c", 2n],
    ]);
    // One deployment and three addMember transactions, and nothing else.
    expect(registry.transactions).toBe(4);
    const snapshot = await registry.source.snapshot(result.contractAddress);
    expect(toHex(snapshot?.adminCommitment ?? filled(0))).toBe(toHex(pureCircuits.adminKey(ADMIN_SECRET)));
    for (const secret of [BANK_A, BANK_B, BANK_C])
      expect(snapshot?.memberIndex(memberLeafOf(secret))).not.toBeNull();

    // The committed record: exactly the fields of the issue, and the block of the deployment.
    expect(path).toBe(join(root, "deployments/midnight-preview.json"));
    expect(record).toEqual({
      network: "preview",
      contractAddress: "sim-contract-1",
      deployTx: "sim-tx-0001",
      deployBlock: 101,
      deployedAt: FIRST_RUN.toISOString(),
      toolchain: "0.37.0",
      languageVersion: "0.29.0",
      blockTimeUnit: "seconds",
      maxClaimLife: 31_536_000,
      memberCount: 3,
    });
    expect(recordFile()).toEqual(record);
    expect(MidnightDeploymentSchema.safeParse(recordFile()).success).toBe(true);

    // An explorer link for each of the four transactions.
    const links = lines.filter((line) => line.includes("https://explorer.example.org/tx/sim-hash-"));
    expect(links).toHaveLength(4);
    expect(lines[0]).toMatch(/^deployed {3}sim-contract-1 {2}tx sim-tx-0001 {2}block 101 {2}https:/);
    expect(lines.at(-1)).toBe("\n3 member(s) in the tree. Recorded in deployments/midnight-preview.json");
  });

  it("keeps the party-to-index map, the tags and every secret out of the committed record and the output", async () => {
    const { lines } = await deploy();
    const committed = readFileSync(join(root, "deployments/midnight-preview.json"), "utf8");
    for (const hex of UNPRINTABLE) {
      expect(committed).not.toContain(hex);
      expect(lines.join("\n")).not.toContain(hex);
    }
    expect(committed).not.toMatch(/bank-[abc]/);
    // What is written, and where: one committed file, two that git ignores.
    expect(Object.keys(files()).sort()).toEqual([
      AUDIT_TAGS_FILE,
      membersFile("preview"),
      "deployments/midnight-preview.json",
    ]);
    expect(Object.keys(readMembers(root, "preview"))).toEqual(["bank-a", "bank-b", "bank-c"]);
    for (const ignored of [AUDIT_TAGS_FILE, membersFile("preview")])
      expect(statSync(join(root, ignored)).mode & 0o777, ignored).toBe(0o600);
  });

  it("run again, changes nothing: no transaction, and not a byte or a time of any file", async () => {
    const first = await deploy();
    const transactions = registry.transactions;
    const calls = registry.calls.length;
    const before = files();

    // A day later, with a working tree whose compiler is another one.
    for (let again = 0; again < 2; again += 1) {
      const second = await deploy({
        now: () => LATER,
        built: { toolchain: "9.9.9", languageVersion: "9.9.9" },
      });
      expect(second.result).toMatchObject({
        contractAddress: first.result.contractAddress,
        deployed: false,
        added: [],
        memberCount: 3,
      });
      expect(second.record).toEqual(first.record);
      expect(second.lines.filter((line) => line.includes("already in the tree"))).toHaveLength(3);
      expect(second.lines.join("\n")).not.toContain("explorer.example.org");
    }
    expect(registry.transactions).toBe(transactions);
    expect(registry.calls).toHaveLength(calls);
    expect(files()).toEqual(before);
  });

  it("adds only the bank that is missing, and the record then counts three", async () => {
    await deploy({ members: THREE.slice(0, 2) });
    expect(recordFile()).toMatchObject({ memberCount: 2 });
    const transactions = registry.transactions;

    const second = await deploy({ now: () => LATER });
    expect(second.result.added.map(({ party, index }) => [party, index])).toEqual([["bank-c", 2n]]);
    expect(registry.transactions).toBe(transactions + 1);
    // The member count follows the ledger; when and with what it was deployed does not move.
    expect(recordFile()).toMatchObject({
      memberCount: 3,
      deployedAt: FIRST_RUN.toISOString(),
      contractAddress: "sim-contract-1",
    });
  });

  it("records the contract as soon as it is deployed: a run that fails later never deploys a second one", async () => {
    // The first addMember fails for a reason that is not retried.
    let failed = false;
    const flaky: RegistryDeps = {
      ...deps,
      transport: {
        ...registry.transport,
        call: (address, as, call) => {
          if (!failed) {
            failed = true;
            return Promise.reject(new Error("the node went away"));
          }
          return registry.transport.call(address, as, call);
        },
      },
    };
    await expect(deployToNetwork(flaky, run(), () => undefined)).rejects.toThrow();
    // The contract exists, and the record already names it, with no member yet.
    expect(recordFile()).toMatchObject({
      contractAddress: "sim-contract-1",
      deployTx: "sim-tx-0001",
      memberCount: 0,
      deployedAt: FIRST_RUN.toISOString(),
    });
    expect(registry.transactions).toBe(1);

    const second = await deploy({ now: () => LATER }, flaky);
    expect(second.result).toMatchObject({ contractAddress: "sim-contract-1", deployed: false });
    expect(second.result.added).toHaveLength(3);
    // Still one contract: one deployment and three members.
    expect(registry.transactions).toBe(4);
    expect(await registry.source.snapshot("sim-contract-2")).toBeNull();
    expect(recordFile()).toMatchObject({ memberCount: 3, deployedAt: FIRST_RUN.toISOString() });
  });

  it("on Preview, stops when the indexer does not show the recorded contract, and touches nothing", async () => {
    await deploy();
    const transactions = registry.transactions;
    const before = files();
    // The indexer answers, and knows no such contract.
    const blind: RegistryDeps = {
      ...deps,
      source: { ...registry.source, snapshot: () => Promise.resolve(null) },
    };

    const message = await messageOf(deployToNetwork(blind, run({ now: () => LATER }), () => undefined));
    expect(message).toContain("the indexer has no contract at the recorded address sim-contract-1");
    expect(message).toContain("nothing was sent");
    expect(registry.transactions).toBe(transactions);
    expect(files()).toEqual(before);
  });

  it("on the local network, deploys anew when the chain was reset, and the records follow", async () => {
    const local = { network: "undeployed" as const, members: THREE.slice(0, 2) };
    await deploy(local);
    expect(recordFile("undeployed")).toMatchObject({
      network: "undeployed",
      contractAddress: "sim-contract-1",
    });
    expect(Object.keys(files()).sort()).toEqual([
      AUDIT_TAGS_FILE,
      membersFile("undeployed"),
      "deployments/midnight-undeployed.json",
    ]);

    // A new chain: another simulated registry, which has never seen the recorded address.
    const fresh = simulatedRegistry();
    // The banks were added in another order this time.
    const reordered = [THREE[1], THREE[0]].flatMap((member) => (member ? [member] : []));
    const second = await deployToNetwork(
      { ...fresh.deps, config: { explorerTxUrl: "" } },
      run({ ...local, members: reordered, now: () => LATER }),
      () => undefined,
    );
    expect(second.result.deployed).toBe(true);
    expect(recordFile("undeployed")).toMatchObject({ deployedAt: LATER.toISOString(), memberCount: 2 });
    // Each bank's index is the new tree's.
    expect(readMembers(root, "undeployed")).toMatchObject({ "bank-a": { index: 1 }, "bank-b": { index: 0 } });
    // The Preview records were never touched.
    expect(readMembers(root, "preview")).toEqual({});
  });

  it("stops before any transaction when a bank's member secret is not the one recorded", async () => {
    await deploy();
    const transactions = registry.transactions;
    const before = files();
    const message = await messageOf(
      deployToNetwork(
        deps,
        run({
          members: [
            THREE[0] ?? { party: "bank-a", memberSecret: BANK_A },
            { party: "bank-b", memberSecret: filled(0xb9) },
          ],
        }),
        () => undefined,
      ),
    );
    expect(message).toContain("so nothing was sent");
    expect(registry.transactions).toBe(transactions);
    expect(files()).toEqual(before);
  });

  it("stops when the recorded contract was deployed with another admin secret", async () => {
    await deploy();
    const transactions = registry.transactions;
    const message = await messageOf(
      deployToNetwork(deps, run({ adminSecret: filled(0xee) }), () => undefined),
    );
    expect(message).toMatch(/admin_commitment .* is not the commitment of this admin secret/);
    expect(registry.transactions).toBe(transactions);
  });

  it("after the deployment, a bank registers, another is refused, and the auditor finds the first", async () => {
    const { result } = await deploy();
    const now = registry.clock.seconds;
    const key = filled(0x77);
    const claim = { key, registeredAt: now, expiresAt: now + 604_800n };
    const bankA = await joinRegistry(registry.deps, result.contractAddress, { memberSecret: BANK_A });
    const bankC = await joinRegistry(registry.deps, result.contractAddress, { memberSecret: BANK_C });
    // TEST VALUES: two claim secrets, each one byte repeated.
    await bankA.registerClaim({ ...claim, claimSecret: filled(0xc1) });
    await expect(bankC.registerClaim({ ...claim, claimSecret: filled(0xc2) })).rejects.toMatchObject({
      code: "already_financed",
    });

    const audit = await runAudit({
      source: registry.source,
      place: run().place,
      network: "preview",
      contractAddress: result.contractAddress,
      key,
      now: () => LATER,
      log: () => undefined,
    });
    expect(audit.verdict).toEqual({ outcome: "identified", party: "bank-a" });
  });
});

describe("the consortium's private-state store", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "consortium-store-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  // TEST VALUE: a password that is not one, of 16 characters and four kinds.
  const PASSWORD = "Test-only-pass-1";
  const put = (content: string, mode = 0o600) => {
    const path = join(root, CONSORTIUM_PASSWORD_FILE);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    chmodSync(path, mode);
  };

  it("is a folder git ignores, under a password read from a file of the owner's alone", () => {
    put(`${PASSWORD}\n`);
    const store = consortiumStore(root);
    expect(store.directory).toBe(join(root, CONSORTIUM_STATE_DIR));
    expect(store.password()).toBe(PASSWORD);
    expect(CONSORTIUM_STATE_DIR.startsWith(".data/")).toBe(true);
    expect(CONSORTIUM_PASSWORD_FILE.startsWith(".keys/")).toBe(true);
  });

  it("stops, naming the file and never the password, when it is missing, open to others or weak", () => {
    expect(() => readStorePassword(root)).toThrow(`no ${CONSORTIUM_PASSWORD_FILE}`);
    put(`${PASSWORD}\n`, 0o644);
    expect(() => readStorePassword(root)).toThrow("can be read by others");
    for (const weak of ["Short-1", "alllowercaseletters", "1234567890123456", "lower-and-symbols-only"]) {
      put(`${weak}\n`);
      let message = "";
      try {
        readStorePassword(root);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message, weak).toContain("must hold at least 16 characters of at least 3 kinds");
      expect(message).not.toContain(weak);
    }
  });
});
