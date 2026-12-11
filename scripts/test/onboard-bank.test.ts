import { createHash } from "node:crypto";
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
import { dirname, join, relative } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BANKS,
  formatSteps,
  onboardBank,
  OnboardConflict,
  pairFile,
  parseBank,
  peerUrl,
  type Bank,
  type OnboardPorts,
} from "../src/lib/onboard-bank.js";

/*
 * Onboarding runs against a temporary folder only: these tests never read or write the
 * repository's own .keys/ folder, and reach no network. TEST VALUES ONLY: every "random" byte
 * here comes from a counter, and the tag and leaf come from a stand-in for the contract's hash.
 */

/** TEST VALUE: Bank C's Cardano member key hash. */
const BANK_C_KEY_HASH = "c3".repeat(28);
/** TEST VALUE: stands for a platform API key. Not in a real key's form, so the secret scan stays quiet. */
const API_KEY = "stand-in-for-a-platform-key";

const sha = (label: string, bytes: Uint8Array) =>
  Uint8Array.from(createHash("sha256").update(label).update(bytes).digest());

describe("onboarding a bank", () => {
  let root: string;
  let counter: number;
  const logs: string[] = [];

  /** Every file under the root: its path, mode, content and time of change. */
  const tree = (dir = root): Record<string, { mode: number; content: string; changed: number }> => {
    const found: Record<string, { mode: number; content: string; changed: number }> = {};
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) Object.assign(found, tree(path));
      else {
        const stat = statSync(path);
        found[relative(root, path)] = {
          mode: stat.mode & 0o777,
          content: readFileSync(path, "utf8"),
          changed: stat.mtimeMs,
        };
      }
    }
    return found;
  };

  const ports = (overrides: Partial<OnboardPorts> = {}): OnboardPorts => ({
    root,
    isIgnored: (path) => path.startsWith(".keys/"),
    // 32 bytes of one value, the next value each time: 0x01…, 0x02…
    randomBytes: (length) => {
      counter += 1;
      return new Uint8Array(length).fill(counter);
    },
    derive: (memberSecret) => {
      const auditTag = sha("tag", memberSecret);
      return { auditTag, leaf: sha("leaf", auditTag) };
    },
    peers: "local",
    bankCKeyHash: BANK_C_KEY_HASH,
    ...overrides,
  });
  const put = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content, { mode: 0o600 });
  };
  const outcomes = (steps: { step: string; outcome: string }[]) =>
    Object.fromEntries(steps.map(({ step, outcome }) => [step, outcome]));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "onboard-bank-"));
    counter = 0;
    logs.length = 0;
    for (const method of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(" "));
      });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  it("takes a bank by its ID or its letter, and nothing else", () => {
    expect(parseBank("bank-b")).toBe("bank-b");
    expect(parseBank("c")).toBe("bank-c");
    expect(() => parseBank(undefined)).toThrow("--bank is required");
    expect(() => parseBank("consortium")).toThrow("--bank must be one of");
    expect(() => parseBank("bank-d")).toThrow("--bank must be one of");
    expect(pairFile("bank-c", "bank-a")).toBe(pairFile("bank-a", "bank-c"));
    expect(peerUrl("bank-b", "local")).toBe("http://127.0.0.1:4102");
    expect(peerUrl("bank-b", "compose")).toBe("http://bank-b:4102");
  });

  it("prepares every file a bank's node needs, each readable by its owner only", async () => {
    const steps = await onboardBank("bank-a", ports());
    expect(outcomes(steps)).toEqual({
      "member secret": "done",
      "audit tag": "done",
      "member of the registry": "todo",
      "consortium pepper": "done",
      pepper: "done",
      "peer secret with bank-b": "done",
      "peer secret with bank-c": "done",
      "peer secrets": "done",
      "platform API key": "todo",
    });
    const files = tree();
    expect(Object.keys(files).sort()).toEqual([
      ".keys/bank-a/member-secret.hex",
      ".keys/bank-a/peer-secrets.json",
      ".keys/bank-a/pepper.hex",
      ".keys/consortium/audit-tags.json",
      ".keys/consortium/peers/bank-a--bank-b.hex",
      ".keys/consortium/peers/bank-a--bank-c.hex",
      ".keys/consortium/pepper.hex",
    ]);
    for (const [path, file] of Object.entries(files)) expect(file.mode, path).toBe(0o600);
    expect(statSync(join(root, ".keys/bank-a")).mode & 0o777).toBe(0o700);

    // The bank's pepper is the consortium's, and its peer file is one its node can read.
    expect(files[".keys/bank-a/pepper.hex"]?.content).toBe(files[".keys/consortium/pepper.hex"]?.content);
    const peers = JSON.parse(files[".keys/bank-a/peer-secrets.json"]?.content ?? "") as {
      peers: { id: string; name: string; keyHash?: string; url: string; secret: string }[];
    };
    expect(peers.peers).toEqual([
      {
        id: "bank-b",
        name: "Bank B",
        url: "http://127.0.0.1:4102",
        secret: files[".keys/consortium/peers/bank-a--bank-b.hex"]?.content.trim(),
      },
      {
        id: "bank-c",
        name: "Bank C",
        keyHash: BANK_C_KEY_HASH,
        url: "http://127.0.0.1:4103",
        secret: files[".keys/consortium/peers/bank-a--bank-c.hex"]?.content.trim(),
      },
    ]);
    // The consortium has the tag, never the secret.
    const secret = files[".keys/bank-a/member-secret.hex"]?.content.trim() ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    const tags = files[".keys/consortium/audit-tags.json"]?.content ?? "";
    expect(JSON.parse(tags)).toEqual({
      "bank-a": Buffer.from(sha("tag", Uint8Array.from(Buffer.from(secret, "hex")))).toString("hex"),
    });
    expect(tags).not.toContain(secret);
  });

  it("onboard_twice_changes_nothing: a second run for each bank leaves every file as it was", async () => {
    const platform = { issueApiKey: () => Promise.resolve(API_KEY) };
    const added: string[] = [];
    const registry = {
      memberIndex: () => Promise.resolve(null),
      addMember: (leaf: Uint8Array) => {
        added.push(Buffer.from(leaf).toString("hex"));
        return Promise.resolve(added.length - 1);
      },
    };
    const cardano = { isMemberBank: () => Promise.resolve(true) };
    const all = ports({ platform, registry, cardano });
    for (const bank of BANKS) await onboardBank(bank, all);
    const first = tree();
    expect(added).toHaveLength(3);
    // The two banks of a pair hold the same secret, and no two pairs share one.
    const secretsOf = (bank: Bank) =>
      (
        JSON.parse(first[`.keys/${bank}/peer-secrets.json`]?.content ?? "") as {
          peers: { id: string; secret: string }[];
        }
      ).peers;
    expect(secretsOf("bank-a").find((peer) => peer.id === "bank-c")?.secret).toBe(
      secretsOf("bank-c").find((peer) => peer.id === "bank-a")?.secret,
    );
    expect(new Set(BANKS.flatMap((bank) => secretsOf(bank).map((peer) => peer.secret))).size).toBe(3);

    const used = counter;
    for (const bank of BANKS) {
      const steps = await onboardBank(bank, all);
      expect(
        steps.map((step) => step.outcome),
        bank,
      ).toEqual(steps.map(() => "already"));
      expect(formatSteps(bank, steps).at(-1)).toBe("Nothing is left to do.");
    }
    expect(tree()).toEqual(first);
    // No new secret was made, nothing was added to the tree again, and no key was asked for.
    expect(counter).toBe(used);
    expect(added).toHaveLength(3);
    expect(JSON.parse(first[".keys/consortium/members.json"]?.content ?? "")).toMatchObject({
      "bank-a": { index: 0 },
      "bank-b": { index: 1 },
      "bank-c": { index: 2 },
    });
  });

  it("uses a secret that is already there and never writes over one", async () => {
    // TEST VALUES: a member secret and a pepper that were there before.
    const member = `${"a1".repeat(32)}\n`;
    const pepper = `${"e7".repeat(32)}\n`;
    put(".keys/bank-b/member-secret.hex", member);
    put(".keys/consortium/pepper.hex", pepper);
    put(".keys/bank-b/platform-api-key", `${API_KEY}\n`);
    const steps = await onboardBank("bank-b", ports());
    expect(outcomes(steps)).toMatchObject({
      "member secret": "already",
      pepper: "done",
      "platform API key": "already",
    });
    const files = tree();
    expect(files[".keys/bank-b/member-secret.hex"]?.content).toBe(member);
    expect(files[".keys/consortium/pepper.hex"]?.content).toBe(pepper);
    expect(files[".keys/bank-b/pepper.hex"]?.content).toBe(pepper);
    expect(files[".keys/bank-b/platform-api-key"]?.content).toBe(`${API_KEY}\n`);
  });

  it("stops at a file that holds something else, and leaves it as it is", async () => {
    await onboardBank("bank-a", ports());
    const other = `${"0d".repeat(32)}\n`;

    // The bank's pepper is not the consortium's.
    chmodSync(join(root, ".keys/bank-a/pepper.hex"), 0o600);
    writeFileSync(join(root, ".keys/bank-a/pepper.hex"), other);
    await expect(onboardBank("bank-a", ports())).rejects.toThrow(OnboardConflict);
    expect(readFileSync(join(root, ".keys/bank-a/pepper.hex"), "utf8")).toBe(other);
    writeFileSync(
      join(root, ".keys/bank-a/pepper.hex"),
      readFileSync(join(root, ".keys/consortium/pepper.hex")),
    );

    // The member secret changed: the tag the consortium holds is no longer the bank's.
    writeFileSync(join(root, ".keys/bank-a/member-secret.hex"), other);
    const before = readFileSync(join(root, ".keys/consortium/audit-tags.json"), "utf8");
    const refused = await onboardBank("bank-a", ports()).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(OnboardConflict);
    expect(readFileSync(join(root, ".keys/consortium/audit-tags.json"), "utf8")).toBe(before);
    // The message names the file and holds nothing of any file's content.
    const message = (refused as Error).message;
    expect(message).toContain(".keys/consortium/audit-tags.json");
    expect(message).not.toContain("0d0d");
    expect(message).not.toMatch(/[0-9a-f]{32}/);

    // A secret file that is not a secret is refused by name.
    writeFileSync(join(root, ".keys/bank-a/member-secret.hex"), "not hex\n");
    await expect(onboardBank("bank-a", ports())).rejects.toThrow(".keys/bank-a/member-secret.hex");
  });

  it("writes nothing where git would not ignore it", async () => {
    await expect(onboardBank("bank-a", ports({ isIgnored: () => false }))).rejects.toThrow(
      "is not git-ignored",
    );
    expect(tree()).toEqual({});
  });

  it("never prints a secret: the lines for a person hold paths and instructions", async () => {
    const steps = await onboardBank(
      "bank-c",
      ports({ platform: { issueApiKey: () => Promise.resolve(API_KEY) } }),
    );
    const lines = formatSteps("bank-c", steps).join("\n");
    const files = tree();
    for (const [path, file] of Object.entries(files)) {
      if (path.endsWith(".hex")) expect(lines, path).not.toContain(file.content.trim());
    }
    expect(lines).not.toContain(API_KEY);
    expect(lines).toContain("todo    member bank on Cardano");
    expect(lines).toContain("pnpm registry:update");
    expect(lines.split("\n").at(-1)).toBe(
      "Steps marked todo need a person or a network; run this again afterwards.",
    );
    expect(logs).toEqual([]);
  });

  it("names the other banks' nodes by service name for Compose", async () => {
    await onboardBank("bank-b", ports({ peers: "compose", bankCKeyHash: undefined }));
    const peers = JSON.parse(readFileSync(join(root, ".keys/bank-b/peer-secrets.json"), "utf8")) as {
      peers: { id: string; url: string; keyHash?: string }[];
    };
    expect(peers.peers.map(({ id, url }) => ({ id, url }))).toEqual([
      { id: "bank-a", url: "http://bank-a:4101" },
      { id: "bank-c", url: "http://bank-c:4103" },
    ]);
    expect(peers.peers.every((peer) => peer.keyHash === undefined)).toBe(true);
  });
});
