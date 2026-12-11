import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { MAX_CLAIM_LIFE, pureCircuits, toHex } from "@clearshade/financing-registry";
import { deployRegistry, joinRegistry, memberLeafOf } from "@clearshade/midnight/registry";
import { simulatedRegistry, type SimulatedRegistry } from "@clearshade/midnight/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { auditClaim, parseKey, runAudit, type AuditRun } from "../src/lib/audit-claim.js";
import {
  AUDIT_LOG_FILE,
  AUDIT_TAGS_FILE,
  membersFile,
  readAuditTags,
  readMembers,
  recordMembers,
  writeAuditTags,
  writeMembers,
  type RecordsPlace,
} from "../src/lib/consortium-records.js";
import { onboardBank } from "../src/lib/onboard-bank.js";

/*
 * The auditor's script (#27, item 5) against the simulated registry of @clearshade/midnight:
 * the real circuits build each claim's audit commitment, and the script must find the bank.
 * The records live in a temporary folder; the repository's own .keys/ is never read or written,
 * and no network is reached. TEST VALUES ONLY: every secret is 32 copies of one byte, and the
 * "fixture tags" are the audit tags those bytes give.
 */

const filled = (byte: number) => new Uint8Array(32).fill(byte);

const ADMIN_SECRET = filled(0xad);
const SECRETS = { "bank-a": filled(0xa1), "bank-b": filled(0xb2), "bank-c": filled(0xc3) } as const;
type Bank = keyof typeof SECRETS;
const BANKS = Object.keys(SECRETS) as Bank[];
const KEY = filled(0x77);
const OTHER_KEY = filled(0x78);
const WEEK = 7n * 24n * 3_600n;
const NOW = new Date("2027-01-15T10:00:00.000Z");

const tagOf = (bank: Bank) => pureCircuits.auditTag(SECRETS[bank]);
/** A record without one party. */
const without = <T>(record: Record<string, T>, party: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== party));
/** Everything that must never be printed or logged: the tags, and the secrets behind them. */
const UNPRINTABLE = [ADMIN_SECRET, ...BANKS.flatMap((bank) => [SECRETS[bank], tagOf(bank)])].map(toHex);

describe("the auditor's check of a claim", () => {
  let root: string;
  let place: RecordsPlace;
  let registry: SimulatedRegistry;
  let address: string;
  let lines: string[];
  const consoleLines: string[] = [];

  /** A registry with the three banks as members, and the consortium's records of them. */
  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "audit-claim-"));
    place = { root, isIgnored: (path) => path.startsWith(".keys/") };
    lines = [];
    consoleLines.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        consoleLines.push(args.map(String).join(" "));
      });

    registry = simulatedRegistry();
    const { client: admin } = await deployRegistry(registry.deps, {
      maxClaimLife: MAX_CLAIM_LIFE,
      adminSecret: ADMIN_SECRET,
    });
    address = admin.address;
    const members = [];
    for (const bank of BANKS) {
      const leaf = memberLeafOf(SECRETS[bank]);
      const { index } = await admin.addMember(leaf);
      members.push({ party: bank, auditTag: tagOf(bank), leaf, index: Number(index) });
    }
    recordMembers(place, "preview", members);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const register = async (bank: Bank, key = KEY) => {
    const client = await joinRegistry(registry.deps, address, { memberSecret: SECRETS[bank] });
    const now = registry.clock.seconds;
    // TEST VALUE: a claim secret that is one byte repeated.
    await client.registerClaim({ key, registeredAt: now, expiresAt: now + WEEK, claimSecret: filled(0xc1) });
  };
  const audit = (overrides: Partial<AuditRun> = {}) =>
    runAudit({
      source: registry.source,
      place,
      network: "preview",
      contractAddress: address,
      key: KEY,
      now: () => NOW,
      log: (line) => lines.push(line),
      ...overrides,
    });
  const logged = (): Record<string, unknown>[] =>
    readFileSync(join(root, AUDIT_LOG_FILE), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  const expectNoTagAnywhere = () => {
    const text = [...lines, ...consoleLines, readFileSync(join(root, AUDIT_LOG_FILE), "utf8")].join("\n");
    for (const hex of UNPRINTABLE) expect(text).not.toContain(hex);
  };

  describe("audit_script_identifies_claimant", () => {
    it("names the bank that registered the claim, and sends no transaction", async () => {
      await register("bank-a");
      const before = registry.transactions;

      const result = await audit();
      expect(result.verdict).toEqual({ outcome: "identified", party: "bank-a" });
      expect(result.flagged).toEqual([]);
      expect(result.tested).toBe(3);
      expect(lines).toEqual([
        expect.stringMatching(/^claim {6}registered 2027-01-\d\dT.*Z, expires 2027-01-\d\dT.*Z \(live\)$/),
        "registered by bank-a",
        `recorded   ${AUDIT_LOG_FILE}`,
      ]);
      // Reading only: nothing was sent, and nothing was printed outside the lines it was asked for.
      expect(registry.transactions).toBe(before);
      expect(consoleLines).toEqual([]);

      // The result is in the audit log, with the time; the tags are nowhere.
      expect(logged()).toEqual([
        {
          at: NOW.toISOString(),
          network: "preview",
          contractAddress: address,
          key: toHex(KEY),
          outcome: "identified",
          party: "bank-a",
          registeredAt: expect.any(String) as string,
          expiresAt: expect.any(String) as string,
          live: true,
          tested: 3,
          flagged: [],
        },
      ]);
      expect(statSync(join(root, AUDIT_LOG_FILE)).mode & 0o777).toBe(0o600);
      expectNoTagAnywhere();
    });

    it("tells each bank's claim from the others', and appends one line for each audit", async () => {
      await register("bank-b");
      await register("bank-c", OTHER_KEY);
      expect((await audit()).verdict).toEqual({ outcome: "identified", party: "bank-b" });
      expect((await audit({ key: OTHER_KEY })).verdict).toEqual({ outcome: "identified", party: "bank-c" });
      expect(logged().map((entry) => [entry.key, entry.party])).toEqual([
        [toHex(KEY), "bank-b"],
        [toHex(OTHER_KEY), "bank-c"],
      ]);
    });

    it("still names a bank that has been removed, and an expired claim's bank", async () => {
      await register("bank-a");
      const admin = await joinRegistry(registry.deps, address, { adminSecret: ADMIN_SECRET });
      await admin.removeMember({ index: 0n, leaf: memberLeafOf(SECRETS["bank-a"]) });
      // The tag and the leaf of a removed member are kept: its old claims stay attributable.
      registry.clock.seconds += 2n * WEEK;

      const result = await audit();
      expect(result.verdict).toEqual({ outcome: "identified", party: "bank-a" });
      expect(lines[0]).toMatch(/\(expired\)$/);
      expect(logged()[0]).toMatchObject({ live: false, party: "bank-a" });
    });

    it("reads the records `pnpm onboard:bank` writes: the two share one file format", async () => {
      // Another consortium folder, filled by onboarding alone.
      const other = mkdtempSync(join(tmpdir(), "audit-onboard-"));
      const otherPlace: RecordsPlace = { root: other, isIgnored: place.isIgnored };
      try {
        const admin = await joinRegistry(registry.deps, address, { adminSecret: ADMIN_SECRET });
        let other32 = 0x40;
        for (const bank of BANKS) {
          let asked = 0;
          await onboardBank(bank, {
            ...otherPlace,
            // The first secret onboarding makes is the bank's member secret: the test's fixed one.
            // The pepper and the peer secrets after it are one byte repeated, another each time.
            randomBytes: () => (asked++ === 0 ? Uint8Array.from(SECRETS[bank]) : filled(other32++)),
            derive: (memberSecret) => {
              const auditTag = pureCircuits.auditTag(memberSecret);
              return { auditTag, leaf: pureCircuits.memberLeaf(auditTag) };
            },
            peers: "local",
            registry: {
              memberIndex: async (leaf) => {
                const index = (await registry.source.snapshot(address))?.memberIndex(leaf) ?? null;
                return index === null ? null : Number(index);
              },
              addMember: async (leaf) => Number((await admin.addMember(leaf)).index),
            },
          });
        }
        expect(readAuditTags(other)).toEqual(readAuditTags(root));
        expect(readMembers(other, "preview")).toEqual(readMembers(root, "preview"));

        await register("bank-c");
        expect((await audit({ place: otherPlace })).verdict).toEqual({
          outcome: "identified",
          party: "bank-c",
        });
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });
  });

  describe("audit_script_reports_no_match", () => {
    it("says that no member matches a claim from a bank whose tag the auditor does not hold", async () => {
      await register("bank-c");
      // The auditor's records without bank C.
      writeAuditTags(place, without(readAuditTags(root), "bank-c"));
      writeMembers(place, "preview", without(readMembers(root, "preview"), "bank-c"));

      const result = await audit();
      expect(result.verdict).toEqual({ outcome: "no_match" });
      expect(lines).toContain("no member matches (2 audit tags tested)");
      expect(lines.join("\n")).not.toMatch(/registered by/);
      expect(logged()[0]).toMatchObject({ outcome: "no_match", tested: 2 });
      expect(logged()[0]).not.toHaveProperty("party");
      expectNoTagAnywhere();
    });

    it("does not match a bank's tag against another key's claim", async () => {
      await register("bank-a", OTHER_KEY);
      // The commitment is bound to the key: bank A's claim on another key says nothing about this one.
      const claim = await registry.source.snapshot(address).then((snapshot) => snapshot?.claim(OTHER_KEY));
      expect(
        auditClaim({
          key: KEY,
          claim: claim ?? null,
          tags: readAuditTags(root),
          members: readMembers(root, "preview"),
        }).verdict,
      ).toEqual({ outcome: "no_match" });
    });

    it("says so when no claim is stored under the key, and records that too", async () => {
      const result = await audit();
      expect(result.verdict).toEqual({ outcome: "no_claim" });
      expect(lines).toEqual(["claim      none is stored under this key", `recorded   ${AUDIT_LOG_FILE}`]);
      expect(logged()).toEqual([
        {
          at: NOW.toISOString(),
          network: "preview",
          contractAddress: address,
          key: toHex(KEY),
          outcome: "no_claim",
          tested: 3,
          flagged: [],
        },
      ]);
    });

    it("never takes 'no contract at this address' for 'no claim'", async () => {
      await expect(audit({ contractAddress: "sim-contract-9" })).rejects.toThrow(
        "there is no financing registry at sim-contract-9",
      );
    });
  });

  describe("audit_script_flags_tag_without_leaf", () => {
    it("flags a tag whose bank has no recorded leaf, and does not use it", async () => {
      await register("bank-a");
      // TEST VALUE: a tag filed for a bank the consortium never added to the tree.
      writeAuditTags(place, { ...readAuditTags(root), "bank-x": toHex(filled(0x5e)) });

      const result = await audit();
      expect(result.flagged).toEqual([{ party: "bank-x", reason: "no_leaf" }]);
      expect(result.tested).toBe(3);
      expect(result.verdict).toEqual({ outcome: "identified", party: "bank-a" });
      expect(lines[0]).toBe(
        `FLAGGED    bank-x: no leaf is recorded for it in ${membersFile("preview")}; its tag was not used`,
      );
      expect(logged()[0]).toMatchObject({ flagged: [{ party: "bank-x", reason: "no_leaf" }] });
      expectNoTagAnywhere();
    });

    it("flags a tag that does not hash to its bank's leaf: a wrong tag cannot name the wrong bank", async () => {
      await register("bank-a");
      // Bank A's tag, filed under bank B's name; bank A itself is not in the records.
      const tags = readAuditTags(root);
      writeAuditTags(place, { "bank-b": tags["bank-a"] ?? "", "bank-c": tags["bank-c"] ?? "" });
      writeMembers(place, "preview", without(readMembers(root, "preview"), "bank-a"));

      const result = await audit();
      // The tag would match the claim, and it is not trusted: bank B is not named.
      expect(result.flagged).toEqual([{ party: "bank-b", reason: "leaf_mismatch" }]);
      expect(result.verdict).toEqual({ outcome: "no_match" });
      expect(lines).toContain(
        "FLAGGED    bank-b: its audit tag does not hash to the leaf recorded for it; the tag was not used",
      );
      expect(lines).toContain("no member matches (1 audit tag tested)");
      expectNoTagAnywhere();
    });

    it("flags it for a key that has no claim as well", async () => {
      writeAuditTags(place, { ...readAuditTags(root), "bank-x": toHex(filled(0x5e)) });
      const result = await audit();
      expect(result.verdict).toEqual({ outcome: "no_claim" });
      expect(result.flagged).toEqual([{ party: "bank-x", reason: "no_leaf" }]);
    });
  });

  it("reports one tag filed under two names instead of picking one", async () => {
    await register("bank-a");
    const tags = readAuditTags(root);
    const members = readMembers(root, "preview");
    const copy = members["bank-a"];
    if (copy === undefined) throw new Error("bank A is not in the test records");
    writeAuditTags(place, { ...tags, "bank-a-again": tags["bank-a"] ?? "" });
    writeMembers(place, "preview", { ...members, "bank-a-again": copy });

    const result = await audit();
    expect(result.verdict).toEqual({ outcome: "ambiguous", parties: ["bank-a", "bank-a-again"] });
    expect(lines).toContain(`AMBIGUOUS  bank-a, bank-a-again hold the same audit tag in ${AUDIT_TAGS_FILE}`);
    expect(logged()[0]).toMatchObject({ outcome: "ambiguous", parties: ["bank-a", "bank-a-again"] });
  });

  it("uses the member indexes of the network it is asked about", async () => {
    await register("bank-a");
    // No records for the local network: every tag is without a leaf there.
    const result = await audit({ network: "undeployed" });
    expect(result.tested).toBe(0);
    expect(result.flagged.map((flag) => flag.reason)).toEqual(["no_leaf", "no_leaf", "no_leaf"]);
    expect(result.verdict).toEqual({ outcome: "no_match" });
  });

  it("stops when there is no audit tag at all, or the records are not in the format", async () => {
    const empty = mkdtempSync(join(tmpdir(), "audit-empty-"));
    try {
      await expect(audit({ place: { root: empty, isIgnored: place.isIgnored } })).rejects.toThrow(
        `${AUDIT_TAGS_FILE} holds no audit tag`,
      );
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }

    // A tag that is not 32 bytes: the error names the file and quotes nothing from it.
    const bad = `{"bank-a":"${"zz".repeat(32)}"}`;
    writeFileSync(join(root, AUDIT_TAGS_FILE), bad);
    const error = await audit().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(
      `${AUDIT_TAGS_FILE} is not in the format of the consortium's records`,
    );
    expect((error as Error).message).not.toContain("zz");
  });

  it("writes no audit log where git would not ignore it", async () => {
    await register("bank-a");
    await expect(audit({ place: { root, isIgnored: () => false } })).rejects.toThrow("is not git-ignored");
  });

  it("takes a key of 64 hexadecimal characters, in either case, and nothing else", () => {
    expect(toHex(parseKey("77".repeat(32)))).toBe("77".repeat(32));
    expect(toHex(parseKey(` ${"AB".repeat(32)} `))).toBe("ab".repeat(32));
    expect(() => parseKey(undefined)).toThrow("--key is required");
    expect(() => parseKey("77".repeat(31))).toThrow("--key must be 64 hexadecimal characters");
    expect(() => parseKey("DEMO-2026-000123")).toThrow("--key must be 64 hexadecimal characters");
  });
});
