import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_CLAIM_LIFE, pureCircuits, toHex } from "@clearshade/financing-registry";
import { createClaimsReader, MidnightNetworkError, type LedgerSource } from "@clearshade/midnight";
import {
  joinRegistry,
  memberLeafOf,
  type RegistryDeps,
  type RegistryTransport,
} from "@clearshade/midnight/registry";
import { SIMULATED_START, simulatedRegistry, type SimulatedRegistry } from "@clearshade/midnight/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runAudit } from "../src/lib/audit-claim.js";
import {
  AUDIT_TAGS_FILE,
  membersFile,
  readAuditTags,
  readMembers,
  type RecordsPlace,
} from "../src/lib/consortium-records.js";
import {
  deployAndRecord,
  deployRegistry,
  membersOf,
  parseRegistryNetwork,
  smokeRegistry,
  warmRegistry,
  type DeployResult,
  type SmokeInput,
} from "../src/lib/registry-flows.js";

/*
 * The deploy, smoke and warm-up steps (#12, #29), run against the simulated registry of
 * @clearshade/midnight instead of a network: the real circuits and the real registry client.
 * Every secret is a fixed, obviously fake vector.
 */

const filled = (byte: number) => new Uint8Array(32).fill(byte);

const ADMIN_SECRET = filled(0xad);
const BANK_A = filled(0xa1);
const BANK_B = filled(0xb2);
const BANK_C = filled(0xc3);
const KEY = filled(0x77);
const CLAIM_SECRET_A = filled(0xc1);
const CLAIM_SECRET_B = filled(0xc2);
const NO_WAIT = { attempts: 3, delayMs: 0, sleep: () => Promise.resolve() };

const MEMBERS = [
  { party: "bank-a", memberSecret: BANK_A },
  { party: "bank-b", memberSecret: BANK_B },
];
const SMOKE: SmokeInput = {
  bankA: BANK_A,
  bankB: BANK_B,
  key: KEY,
  claimSecretA: CLAIM_SECRET_A,
  claimSecretB: CLAIM_SECRET_B,
  waiting: NO_WAIT,
};

/** Everything the flows must never print: secrets, the key, and what is derived from them. */
const UNPRINTABLE = [
  ADMIN_SECRET,
  BANK_A,
  BANK_B,
  KEY,
  CLAIM_SECRET_A,
  CLAIM_SECRET_B,
  pureCircuits.auditTag(BANK_A),
  pureCircuits.auditTag(BANK_B),
  memberLeafOf(BANK_A),
  memberLeafOf(BANK_B),
].map(toHex);

function expectNothingSecretIn(lines: string[]) {
  const text = lines.join("\n");
  for (const hex of UNPRINTABLE) expect(text).not.toContain(hex);
}

async function deployed(lines: string[] = []) {
  const registry = simulatedRegistry();
  const result = await deployRegistry(
    registry.deps,
    { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
    (line) => lines.push(line),
  );
  return { registry, deps: registry.deps, result, lines };
}

const registrations = (registry: SimulatedRegistry) =>
  registry.calls.flatMap(({ call }) => (call.circuit === "registerClaim" ? [call] : []));

/** `deps` with another transport or another ledger source. */
const withTransport = (registry: SimulatedRegistry, transport: Partial<RegistryTransport>): RegistryDeps => ({
  ...registry.deps,
  transport: { ...registry.transport, ...transport },
});
const withSource = (registry: SimulatedRegistry, source: Partial<LedgerSource>): RegistryDeps => ({
  ...registry.deps,
  source: { ...registry.source, ...source },
});

const messageOf = async (attempt: Promise<unknown>): Promise<string> => {
  try {
    await attempt;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the flow to fail, and it did not");
};

describe("parseRegistryNetwork", () => {
  it("takes the local network, which is also the default", () => {
    expect(parseRegistryNetwork(undefined)).toBe("undeployed");
    expect(parseRegistryNetwork("undeployed")).toBe("undeployed");
  });

  it("takes Preview, and refuses everything else", () => {
    expect(parseRegistryNetwork("preview")).toBe("preview");
    for (const network of ["mainnet", "preprod", "local", "Preview", ""])
      expect(() => parseRegistryNetwork(network)).toThrow(/test networks only/);
  });

  it("onboards the two banks of the local smoke run locally, and the three of the demo on Preview", () => {
    expect(membersOf("undeployed")).toEqual(["bank-a", "bank-b"]);
    expect(membersOf("preview")).toEqual(["bank-a", "bank-b", "bank-c"]);
  });
});

describe("deployRegistry", () => {
  it("deploys with the lifetime cap and adds each member's leaf", async () => {
    const { registry, result, lines } = await deployed();

    expect(result).toMatchObject({
      contractAddress: "sim-contract-1",
      deployTx: "sim-tx-0001",
      deployBlock: 101,
      deployed: true,
      maxClaimLife: MAX_CLAIM_LIFE,
      memberCount: 2,
    });
    expect(result.added).toEqual([
      { party: "bank-a", txId: "sim-tx-0002", index: 0n },
      { party: "bank-b", txId: "sim-tx-0003", index: 1n },
    ]);
    expect(result.members).toEqual([
      { party: "bank-a", index: 0 },
      { party: "bank-b", index: 1 },
    ]);
    expect(registry.transactions).toBe(3);

    const snapshot = await registry.source.snapshot(result.contractAddress);
    expect(toHex(snapshot?.adminCommitment ?? filled(0))).toBe(toHex(pureCircuits.adminKey(ADMIN_SECRET)));
    expect(snapshot?.maxClaimLife).toBe(31_536_000n);
    for (const { memberSecret } of MEMBERS)
      expect(snapshot?.memberIndex(memberLeafOf(memberSecret))).not.toBeNull();

    expect(lines.join("\n")).toMatch(/deployed {3}sim-contract-1 {2}tx sim-tx-0001 {2}block 101/);
    expect(lines.join("\n")).toMatch(/member {5}bank-b: added {2}tx sim-tx-0003/);
    expectNothingSecretIn(lines);
  });

  it("prints an explorer link for each transaction where the network has an explorer", async () => {
    const registry = simulatedRegistry();
    const lines: string[] = [];
    await deployRegistry(
      { ...registry.deps, config: { explorerTxUrl: "https://explorer.example.org/tx/{hash}" } },
      { adminSecret: ADMIN_SECRET, members: MEMBERS.slice(0, 1), life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
      (line) => lines.push(line),
    );
    expect(lines[0]).toMatch(/block 101 {2}https:\/\/explorer\.example\.org\/tx\/sim-hash-0001$/);
    expect(lines[1]).toMatch(/https:\/\/explorer\.example\.org\/tx\/sim-hash-0002$/);
  });

  it("run again, keeps the contract and adds nothing", async () => {
    const { registry, result } = await deployed();
    const lines: string[] = [];
    const again = await deployRegistry(
      registry.deps,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: result,
        waiting: NO_WAIT,
      },
      (line) => lines.push(line),
    );

    expect(again).toMatchObject({
      contractAddress: result.contractAddress,
      deployTx: result.deployTx,
      deployBlock: result.deployBlock,
      deployed: false,
      memberCount: 2,
      added: [],
      // Where the members sit is read from the ledger, whoever added them.
      members: [
        { party: "bank-a", index: 0 },
        { party: "bank-b", index: 1 },
      ],
    });
    expect(registry.transactions).toBe(3);
    expect(lines.filter((line) => line.includes("already in the tree"))).toHaveLength(2);
  });

  it("adds only the member that is missing", async () => {
    const registry = simulatedRegistry();
    const first = await deployRegistry(
      registry.deps,
      { adminSecret: ADMIN_SECRET, members: MEMBERS.slice(0, 1), life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
      () => undefined,
    );
    const second = await deployRegistry(
      registry.deps,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: first,
        waiting: NO_WAIT,
      },
      () => undefined,
    );
    expect(second.added.map(({ party, index }) => [party, index])).toEqual([["bank-b", 1n]]);
    expect(second.memberCount).toBe(2);
    expect(registry.calls.filter(({ call }) => call.circuit === "addMember")).toHaveLength(2);
  });

  it("deploys anew when the recorded contract is gone (the local chain was reset)", async () => {
    const registry = simulatedRegistry();
    const result = await deployRegistry(
      registry.deps,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: { contractAddress: "contract-of-an-old-chain", deployTx: "old-tx", deployBlock: 7 },
        waiting: NO_WAIT,
      },
      () => undefined,
    );
    expect(result).toMatchObject({
      contractAddress: "sim-contract-1",
      deployTx: "sim-tx-0001",
      deployed: true,
    });
  });

  it("with ifGone stop, sends nothing when the indexer does not show the recorded contract", async () => {
    const registry = simulatedRegistry();
    const message = await messageOf(
      deployRegistry(
        registry.deps,
        {
          adminSecret: ADMIN_SECRET,
          members: MEMBERS,
          life: MAX_CLAIM_LIFE,
          existing: { contractAddress: "contract-the-indexer-lost", deployTx: "tx", deployBlock: 7 },
          ifGone: "stop",
          waiting: NO_WAIT,
        },
        () => undefined,
      ),
    );
    expect(message).toContain(
      "the indexer has no contract at the recorded address contract-the-indexer-lost",
    );
    expect(message).toContain("nothing was sent");
    expect(registry.transactions).toBe(0);
    expect(registry.calls).toEqual([]);
  });

  it("with ifGone stop and no record at all, deploys: there is nothing to keep", async () => {
    const registry = simulatedRegistry();
    const result = await deployRegistry(
      registry.deps,
      { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, ifGone: "stop", waiting: NO_WAIT },
      () => undefined,
    );
    expect(result).toMatchObject({ deployed: true, memberCount: 2 });
  });

  it("says where a new contract is before it adds a member, and says nothing for a kept one", async () => {
    const registry = simulatedRegistry();
    const told: { contractAddress: string; members: bigint | undefined }[] = [];
    const onDeployed = (at: { contractAddress: string }) => {
      // Synchronous: no member can have been added between the deployment and this call.
      told.push({ contractAddress: at.contractAddress, members: undefined });
    };
    const first = await deployRegistry(
      registry.deps,
      { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, onDeployed, waiting: NO_WAIT },
      () => undefined,
    );
    expect(told).toEqual([{ contractAddress: first.contractAddress, members: undefined }]);
    // The call came after the deploy and before the first addMember.
    expect(registry.calls.map(({ call }) => call.circuit)).toEqual(["addMember", "addMember"]);

    await deployRegistry(
      registry.deps,
      {
        adminSecret: ADMIN_SECRET,
        members: MEMBERS,
        life: MAX_CLAIM_LIFE,
        existing: first,
        onDeployed,
        waiting: NO_WAIT,
      },
      () => undefined,
    );
    expect(told).toHaveLength(1);
  });

  it("stops before adding members when the kept contract has another admin", async () => {
    const { registry, result } = await deployed();
    const before = registry.transactions;
    const message = await messageOf(
      deployRegistry(
        registry.deps,
        {
          adminSecret: filled(0xee),
          members: MEMBERS,
          life: MAX_CLAIM_LIFE,
          existing: result,
          waiting: NO_WAIT,
        },
        () => undefined,
      ),
    );
    expect(message).toMatch(/admin_commitment .* is not the commitment of this admin secret/);
    expect(registry.transactions).toBe(before);
    expect(registry.calls).toHaveLength(2);
  });

  it("stops when the kept contract has another lifetime cap", async () => {
    const { registry, result } = await deployed();
    const message = await messageOf(
      deployRegistry(
        registry.deps,
        { adminSecret: ADMIN_SECRET, members: MEMBERS, life: 100n, existing: result, waiting: NO_WAIT },
        () => undefined,
      ),
    );
    expect(message).toMatch(/max_claim_life .* is 31536000, not 100/);
  });

  it("refuses two parties with one member secret, before any transaction", async () => {
    const registry = simulatedRegistry();
    const message = await messageOf(
      deployRegistry(
        registry.deps,
        {
          adminSecret: ADMIN_SECRET,
          members: [...MEMBERS, { party: "bank-c", memberSecret: BANK_A }],
          life: MAX_CLAIM_LIFE,
          waiting: NO_WAIT,
        },
        () => undefined,
      ),
    );
    expect(message).toMatch(/same member secret/);
    expect(registry.transactions).toBe(0);
  });

  it("fails when the indexer never shows the contract", async () => {
    const registry = simulatedRegistry();
    const message = await messageOf(
      deployRegistry(
        withSource(registry, { snapshot: () => Promise.resolve(null) }),
        { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
        () => undefined,
      ),
    );
    expect(message).toBe("the indexer does not show a contract at sim-contract-1 after 3 reads");
  });
});

describe("deployAndRecord", () => {
  let root: string;
  let place: RecordsPlace;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "deploy-records-"));
    place = { root, isIgnored: (path) => path.startsWith(".keys/") };
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const THREE = [...MEMBERS, { party: "bank-c", memberSecret: BANK_C }];
  const input = (existing?: DeployResult) => ({
    adminSecret: ADMIN_SECRET,
    members: THREE,
    life: MAX_CLAIM_LIFE,
    waiting: NO_WAIT,
    place,
    network: "preview" as const,
    ...(existing ? { existing } : {}),
  });
  /** Every file under the temporary root, with its content and time of change. */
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

  it("records each member's audit tag, and its leaf and index as the ledger shows them", async () => {
    const registry = simulatedRegistry();
    const lines: string[] = [];
    const result = await deployAndRecord(registry.deps, input(), (line) => lines.push(line));

    expect(result.members).toEqual([
      { party: "bank-a", index: 0 },
      { party: "bank-b", index: 1 },
      { party: "bank-c", index: 2 },
    ]);
    expect(readAuditTags(root)).toEqual({
      "bank-a": toHex(pureCircuits.auditTag(BANK_A)),
      "bank-b": toHex(pureCircuits.auditTag(BANK_B)),
      "bank-c": toHex(pureCircuits.auditTag(BANK_C)),
    });
    expect(readMembers(root, "preview")).toEqual({
      "bank-a": { leaf: toHex(memberLeafOf(BANK_A)), index: 0 },
      "bank-b": { leaf: toHex(memberLeafOf(BANK_B)), index: 1 },
      "bank-c": { leaf: toHex(memberLeafOf(BANK_C)), index: 2 },
    });
    // The recorded index is the ledger's.
    const snapshot = await registry.source.snapshot(result.contractAddress);
    for (const [party, { leaf, index }] of Object.entries(readMembers(root, "preview")))
      expect(snapshot?.memberIndex(Uint8Array.from(Buffer.from(leaf, "hex"))), party).toBe(BigInt(index));
    expect(Object.keys(files()).sort()).toEqual([AUDIT_TAGS_FILE, membersFile("preview")]);

    expect(lines.at(-1)).toBe(
      `records    3 audit tag(s) in ${AUDIT_TAGS_FILE}, 3 member index(es) in ${membersFile("preview")}`,
    );
    // No secret, tag or leaf in a line, bank C's included.
    expectNothingSecretIn(lines);
    for (const hex of [BANK_C, pureCircuits.auditTag(BANK_C), memberLeafOf(BANK_C)].map(toHex))
      expect(lines.join("\n")).not.toContain(hex);
  });

  it("run again, sends nothing and changes no file", async () => {
    const registry = simulatedRegistry();
    const first = await deployAndRecord(registry.deps, input(), () => undefined);
    const transactions = registry.transactions;
    const calls = registry.calls.length;
    const before = files();

    for (let again = 0; again < 2; again += 1) {
      const lines: string[] = [];
      const result = await deployAndRecord(registry.deps, input(first), (line) => lines.push(line));
      expect(result).toMatchObject({ contractAddress: first.contractAddress, deployed: false, added: [] });
      expect(lines.at(-1)).toBe(`records    unchanged  ${AUDIT_TAGS_FILE}, ${membersFile("preview")}`);
    }
    expect(registry.transactions).toBe(transactions);
    expect(registry.calls).toHaveLength(calls);
    expect(files()).toEqual(before);
  });

  it("records a member that another run added, without adding it again", async () => {
    const registry = simulatedRegistry();
    const first = await deployRegistry(
      registry.deps,
      { adminSecret: ADMIN_SECRET, members: MEMBERS, life: MAX_CLAIM_LIFE, waiting: NO_WAIT },
      () => undefined,
    );
    // The records are empty: the two members were added by a run that kept none.
    const result = await deployAndRecord(registry.deps, input(first), () => undefined);
    expect(result.added.map(({ party }) => party)).toEqual(["bank-c"]);
    expect(Object.keys(readMembers(root, "preview")).sort()).toEqual(["bank-a", "bank-b", "bank-c"]);
    expect(registry.calls.filter(({ call }) => call.circuit === "addMember")).toHaveLength(3);
  });

  it("the auditor identifies a claim from these records", async () => {
    const registry = simulatedRegistry();
    const result = await deployAndRecord(registry.deps, input(), () => undefined);
    const bankB = await joinRegistry(registry.deps, result.contractAddress, { memberSecret: BANK_B });
    const now = registry.clock.seconds;
    await bankB.registerClaim({
      key: KEY,
      registeredAt: now,
      expiresAt: now + 604_800n,
      claimSecret: CLAIM_SECRET_B,
    });

    const audit = await runAudit({
      source: registry.source,
      place,
      network: "preview",
      contractAddress: result.contractAddress,
      key: KEY,
      now: () => new Date("2027-01-15T10:00:00.000Z"),
      log: () => undefined,
    });
    expect(audit.verdict).toEqual({ outcome: "identified", party: "bank-b" });
    expect(audit.flagged).toEqual([]);
  });

  it("stops before any transaction when a record is not what a member secret gives", async () => {
    const registry = simulatedRegistry();
    const first = await deployAndRecord(registry.deps, input(), () => undefined);
    const transactions = registry.transactions;
    const before = files();

    // Bank B comes back with another member secret: its recorded tag and leaf are the old ones.
    const replaced = {
      ...input(first),
      members: [
        { party: "bank-a", memberSecret: BANK_A },
        { party: "bank-b", memberSecret: filled(0xb9) },
      ],
    };
    const message = await messageOf(deployAndRecord(registry.deps, replaced, () => undefined));
    expect(message).toContain(
      "the consortium's records do not match the member secrets, so nothing was sent",
    );
    expect(message).toContain(`${AUDIT_TAGS_FILE} holds another audit tag for bank-b`);
    expect(message).toContain(`${membersFile("preview")} holds another leaf for bank-b`);
    expect(message).not.toContain(toHex(filled(0xb9)));
    expect(message).not.toContain(toHex(pureCircuits.auditTag(BANK_B)));
    expect(registry.transactions).toBe(transactions);
    expect(files()).toEqual(before);
  });

  it("writes no record where git would not ignore it, after the ledger is as asked", async () => {
    const registry = simulatedRegistry();
    const message = await messageOf(
      deployAndRecord(
        registry.deps,
        { ...input(), place: { root, isIgnored: () => false } },
        () => undefined,
      ),
    );
    expect(message).toContain("is not git-ignored");
    expect(files()).toEqual({});
  });
});

describe("smokeRegistry", () => {
  const claimIsGone = async (registry: SimulatedRegistry) =>
    expect((await registry.source.snapshot("sim-contract-1"))?.claim(KEY)).toBeNull();

  it("registers, shows the claim, refuses the second bank, releases, and shows the key free", async () => {
    const { registry, deps, result } = await deployed();
    const lines: string[] = [];
    const steps = await smokeRegistry(deps, result.contractAddress, SMOKE, (line) => lines.push(line));

    expect(steps.map(({ step }) => step)).toEqual([
      "unit",
      "register",
      "indexer",
      "refusal",
      "release",
      "indexer",
    ]);
    expect(steps[0]?.detail).toMatch(/registered_at_in_future.*block time is in seconds/);
    expect(steps[3]?.detail).toBe("bank-b refused on the same key (already_financed)");
    expect(lines).toHaveLength(6);
    await claimIsGone(registry);

    // What reached the contract: the millisecond probe, the registration, bank B's attempt, the release.
    const [probe, real, second] = registrations(registry);
    expect(registrations(registry)).toHaveLength(3);
    // The same instant as a number of milliseconds: a thousand times the block time.
    expect(probe?.registeredAt).toBe((SIMULATED_START + 18n) * 1000n);
    expect(real?.registeredAt).toBe(SIMULATED_START + 18n);
    expect(real?.expiresAt).toBe(SIMULATED_START + 18n + 7n * 24n * 3_600n);
    expect(second?.registeredAt).toBe(SIMULATED_START + 24n);
    expect(registry.calls.at(-1)?.call.circuit).toBe("releaseClaim");
    expectNothingSecretIn(lines);
  });

  it("can be run twice on one contract", async () => {
    const { deps, result } = await deployed();
    await smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined);
    const steps = await smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined);
    expect(steps).toHaveLength(6);
  });

  it("fails if a registered_at in milliseconds is accepted, and releases what that registered", async () => {
    const { registry, result } = await deployed();
    // A chain whose block time is in milliseconds, the unit the contract does NOT use: its
    // clock, and the block time the reader reports, are a thousand times larger.
    const milliseconds = SIMULATED_START * 1_000n;
    const deps: RegistryDeps = {
      ...withTransport(registry, {
        call: (address, as, call) => {
          registry.clock.seconds = milliseconds;
          return registry.transport.call(address, as, call);
        },
      }),
      // The reader, as everywhere, hands the flow seconds.
      source: { ...registry.source, latestBlockTime: () => Promise.resolve(SIMULATED_START) },
    };
    const lines: string[] = [];
    const message = await messageOf(
      smokeRegistry(deps, result.contractAddress, SMOKE, (line) => lines.push(line)),
    );
    expect(message).toMatch(/block time is NOT in seconds/);
    expect(lines.join("\n")).toMatch(/cleanup {4}released the test claim/);
    await claimIsGone(registry);
  });

  it("fails if the second bank is NOT refused, and releases the claim", async () => {
    const { registry, result } = await deployed();
    let seen = 0;
    const deps = withTransport(registry, {
      call: (address, as, call) => {
        // The third registration is bank B's: pretend the chain let it through.
        if (call.circuit === "registerClaim" && (seen += 1) === 3)
          return Promise.resolve({ txId: "tx-double", txHash: "hash-double", blockHeight: 1 });
        return registry.transport.call(address, as, call);
      },
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toMatch(/bank-b's registration on the same key was NOT refused \(tx tx-double\)/);
    await claimIsGone(registry);
  });

  it("fails if the second bank is refused for another reason than the live claim", async () => {
    const { registry, result } = await deployed();
    let seen = 0;
    const deps = withTransport(registry, {
      call: (address, as, call) =>
        // The third registration is bank B's: push its registered_at ahead of the block time,
        // so the contract refuses it for the time and never reaches the uniqueness check.
        call.circuit === "registerClaim" && (seen += 1) === 3
          ? registry.transport.call(address, as, { ...call, registeredAt: call.registeredAt + 10_000n })
          : registry.transport.call(address, as, call),
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("bank-b was refused as registered_at_in_future, not as already_financed");
    await claimIsGone(registry);
  });

  it("fails if the millisecond probe is refused for another reason than the time", async () => {
    const { registry, result } = await deployed();
    let seen = 0;
    const deps = withTransport(registry, {
      call: (address, as, call) =>
        // The first registration is the probe: send it as a bank that is not a member, so it is
        // refused before the contract looks at registered_at.
        call.circuit === "registerClaim" && (seen += 1) === 1
          ? registry.transport.call(address, { ...as, memberSecret: filled(0x0e) }, call)
          : registry.transport.call(address, as, call),
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe(
      "a registered_at in milliseconds was refused as not_a_member, not as registered_at_in_future",
    );
    await claimIsGone(registry);
  });

  it("fails if the indexer shows another claim than the one registered, and releases it", async () => {
    const { registry, result } = await deployed();
    let seen = 0;
    const deps = withTransport(registry, {
      call: (address, as, call) =>
        // The second registration is the real one: let it land with another expiry.
        call.circuit === "registerClaim" && (seen += 1) === 2
          ? registry.transport.call(address, as, { ...call, expiresAt: call.expiresAt + 1n })
          : registry.transport.call(address, as, call),
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("the claim the indexer shows is not the claim bank-a registered");
    await claimIsGone(registry);
  });

  it("fails if the indexer never shows the claim, and releases it", async () => {
    const { registry, result } = await deployed();
    const before = await registry.source.snapshot(result.contractAddress);
    const message = await messageOf(
      smokeRegistry(
        withSource(registry, { snapshot: () => Promise.resolve(before) }),
        result.contractAddress,
        SMOKE,
        () => undefined,
      ),
    );
    expect(message).toBe("the indexer does not show the claim after 3 reads");
    await claimIsGone(registry);
  });

  it("fails if the release does not free the key", async () => {
    const { registry, result } = await deployed();
    const deps = withTransport(registry, {
      call: (address, as, call) =>
        call.circuit === "releaseClaim"
          ? Promise.resolve({ txId: "tx-lost", txHash: "hash-lost", blockHeight: 1 })
          : registry.transport.call(address, as, call),
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("the indexer does not show the key as free after 3 reads");
  });

  it("passes on an error that is not a refusal by the contract", async () => {
    const { registry, result } = await deployed();
    const deps = withTransport(registry, {
      call: () => Promise.reject(new MidnightNetworkError("lost the connection", true)),
    });
    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toBe("lost the connection");
  });

  it("refuses to start on a key that already has a claim, and leaves that claim alone", async () => {
    const { registry, deps, result } = await deployed();
    const bankB = await joinRegistry(deps, result.contractAddress, { memberSecret: BANK_B });
    await bankB.registerClaim({
      key: KEY,
      registeredAt: registry.clock.seconds,
      expiresAt: registry.clock.seconds + 3_600n,
      claimSecret: CLAIM_SECRET_B,
    });
    const calls = registry.calls.length;

    const message = await messageOf(smokeRegistry(deps, result.contractAddress, SMOKE, () => undefined));
    expect(message).toMatch(/the test key already has a claim/);
    expect(registry.calls).toHaveLength(calls);
    expect((await registry.source.snapshot(result.contractAddress))?.claim(KEY)).not.toBeNull();
  });

  it("refuses to start when a bank is not a member, or there is no contract", async () => {
    const { registry, deps, result } = await deployed();
    expect(
      await messageOf(
        smokeRegistry(deps, result.contractAddress, { ...SMOKE, bankB: filled(0x0e) }, () => undefined),
      ),
    ).toBe("bank-b is not a member of sim-contract-1: run the deploy first");
    expect(await messageOf(smokeRegistry(deps, "no-such-contract", SMOKE, () => undefined))).toBe(
      "there is no financing registry at no-such-contract",
    );
    expect(registry.calls.filter(({ call }) => call.circuit !== "addMember")).toHaveLength(0);
  });
});

describe("warmRegistry", () => {
  const warm = async (deps: RegistryDeps, address: string, lines: string[] = []) => {
    const bank = await joinRegistry(deps, address, { memberSecret: BANK_A });
    const reader = createClaimsReader(deps.source, address);
    let now = 0;
    // A clock that moves 250 ms each time it is read.
    const clock = () => (now += 250);
    return warmRegistry(bank, reader, { key: KEY, claimSecret: CLAIM_SECRET_A, clock }, (line) =>
      lines.push(line),
    );
  };

  it("registers a claim, releases it at once, and reports how long each took", async () => {
    const { registry, deps, result } = await deployed();
    const lines: string[] = [];
    expect(await warm(deps, result.contractAddress, lines)).toEqual({ registerMs: 250, releaseMs: 250 });

    const calls = registry.calls.slice(-2).map(({ call }) => call);
    expect(calls.map((call) => call.circuit)).toEqual(["registerClaim", "releaseClaim"]);
    // registered_at is the block time, and the claim would end within the hour if left.
    expect(calls[0]).toMatchObject({
      registeredAt: SIMULATED_START + 18n,
      expiresAt: SIMULATED_START + 18n + 3_600n,
    });
    expect((await registry.source.snapshot(result.contractAddress))?.claim(KEY)).toBeNull();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^register {3}250 ms {2}tx sim-tx-0004/);
    expectNothingSecretIn(lines);
  });

  it("does not touch a key that already has a claim", async () => {
    const { registry, deps, result } = await deployed();
    const bankB = await joinRegistry(deps, result.contractAddress, { memberSecret: BANK_B });
    await bankB.registerClaim({
      key: KEY,
      registeredAt: registry.clock.seconds,
      expiresAt: registry.clock.seconds + 3_600n,
      claimSecret: CLAIM_SECRET_B,
    });
    const calls = registry.calls.length;
    expect(await messageOf(warm(deps, result.contractAddress))).toMatch(/already has a claim/);
    expect(registry.calls).toHaveLength(calls);
  });

  it("says so when the claim was registered and could not be released", async () => {
    const { registry, result } = await deployed();
    const deps = withTransport(registry, {
      call: (address, as, call) =>
        call.circuit === "releaseClaim"
          ? Promise.reject(new MidnightNetworkError("lost the connection", true))
          : registry.transport.call(address, as, call),
    });
    expect(await messageOf(warm(deps, result.contractAddress))).toBe(
      "the warm-up claim was registered but not released (outcome_unknown); it expires within the hour",
    );
  });

  it("passes on a failure to register", async () => {
    const { registry, deps, result } = await deployed();
    registry.clock.seconds += 10n;
    const outsider = await joinRegistry(deps, result.contractAddress, { memberSecret: filled(0x0e) });
    const reader = createClaimsReader(deps.source, result.contractAddress);
    await expect(
      warmRegistry(outsider, reader, { key: KEY, claimSecret: CLAIM_SECRET_A }, () => undefined),
    ).rejects.toMatchObject({ code: "not_a_member" });
  });
});
