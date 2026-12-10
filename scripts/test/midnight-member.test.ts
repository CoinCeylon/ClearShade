import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { gitIgnores } from "../src/lib/keys.js";
import {
  hasSecret,
  memberCommand,
  readSecret,
  secretKind,
  secretPath,
  secretRelativePath,
  writeNewSecret,
} from "../src/lib/midnight-member.js";

/*
 * The generator runs against a temporary directory only: these tests never read or write the
 * repository's own .keys/ folder.
 */

const ignored = () => true;
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

describe("Midnight member and admin secrets", () => {
  let root: string;
  const logs: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "midnight-member-"));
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

  it("gives a bank a member secret and the consortium the admin secret", () => {
    expect(secretKind("bank-a")).toBe("member");
    expect(secretKind("bank-c")).toBe("member");
    expect(secretKind("consortium")).toBe("admin");
    expect(secretRelativePath("bank-a")).toBe(".keys/bank-a/member-secret.hex");
    expect(secretRelativePath("consortium")).toBe(".keys/consortium/admin-secret.hex");
    expect(writeNewSecret("bank-a", root, ignored)).toBe(join(root, ".keys/bank-a/member-secret.hex"));
    expect(writeNewSecret("consortium", root, ignored)).toBe(join(root, ".keys/consortium/admin-secret.hex"));
  });

  it("writes 32 random bytes as hex, different every time", () => {
    const path = writeNewSecret("bank-a", root, ignored);
    expect(readFileSync(path, "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    const first = readSecret("bank-a", root);
    expect(first).toHaveLength(32);
    writeNewSecret("bank-b", root, ignored);
    writeNewSecret("consortium", root, ignored);
    const all = [first, readSecret("bank-b", root), readSecret("consortium", root)].map(hex);
    expect(new Set(all).size).toBe(3);
    expect(hasSecret("bank-a", root)).toBe(true);
    expect(hasSecret("bank-c", root)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("gives the file mode 0600 and its folder 0700", () => {
    const path = writeNewSecret("bank-a", root, ignored);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
  });

  it("never overwrites an existing secret", () => {
    for (const party of ["bank-a", "consortium"] as const) {
      const path = writeNewSecret(party, root, ignored);
      const before = readFileSync(path, "utf8");
      expect(() => writeNewSecret(party, root, ignored)).toThrow(/never overwritten/);
      expect(readFileSync(path, "utf8")).toBe(before);
    }
  });

  it("does not overwrite a file it cannot read as a secret either", () => {
    const path = secretPath("bank-b", root);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "something else\n");
    expect(() => writeNewSecret("bank-b", root, ignored)).toThrow(/never overwritten/);
    expect(readFileSync(path, "utf8")).toBe("something else\n");
  });

  it("writes nothing when git would not ignore the file", () => {
    const asked: string[] = [];
    expect(() =>
      writeNewSecret("bank-c", root, (path) => {
        asked.push(path);
        return false;
      }),
    ).toThrow(/not git-ignored/);
    expect(asked).toEqual([".keys/bank-c/member-secret.hex"]);
    expect(hasSecret("bank-c", root)).toBe(false);
    expect(() => readSecret("bank-c", root)).toThrow(/no member secret for bank-c.*midnight:member gen/);
    expect(() => readSecret("consortium", root)).toThrow(/no admin secret for consortium/);
  });

  it("never puts secret bytes in log output or errors", () => {
    writeNewSecret("bank-a", root, ignored);
    const secret = hex(readSecret("bank-a", root));
    expect(() => writeNewSecret("bank-a", root, ignored)).toThrow();
    // A malformed file: the error names the file, not its content.
    mkdirSync(dirname(secretPath("bank-b", root)), { recursive: true });
    writeFileSync(secretPath("bank-b", root), "not-a-secret-0123456789abcdef");
    let message = "";
    try {
      readSecret("bank-b", root);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/not a 32-byte hex secret/);
    expect(message).not.toContain("0123456789abcdef");
    expect(logs.join("\n")).not.toContain(secret);
  });

  it("refuses a file that is not exactly 64 lower-case hex characters", () => {
    const path = secretPath("bank-a", root);
    mkdirSync(dirname(path), { recursive: true });
    for (const content of ["ab".repeat(31), "ab".repeat(33), "AB".repeat(32), `${"ab".repeat(32)} cd`, ""]) {
      writeFileSync(path, content);
      expect(() => readSecret("bank-a", root)).toThrow(/not a 32-byte hex secret/);
    }
    writeFileSync(path, `${"ab".repeat(32)}\n`);
    expect(hex(readSecret("bank-a", root))).toBe("ab".repeat(32));
  });

  describe("the gen command", () => {
    const command = (...args: string[]) => {
      const lines: string[] = [];
      const path = memberCommand(args, { root, isIgnored: ignored, log: (line) => lines.push(line) });
      return { path, lines };
    };

    it("writes the secret of the party named, and says where without showing it", () => {
      const { path, lines } = command("gen", "--party", "bank-a");
      expect(path).toBe(secretPath("bank-a", root));
      expect(lines[0]).toBe(
        "Wrote a member secret for bank-a to .keys/bank-a/member-secret.hex (mode 0600, git-ignored).",
      );
      expect(lines.join("\n")).not.toContain(hex(readSecret("bank-a", root)));

      // pnpm passes a bare "--" through.
      const admin = command("--", "gen", "--party", "consortium");
      expect(admin.lines[0]).toMatch(
        /^Wrote the registry admin secret to \.keys\/consortium\/admin-secret\.hex/,
      );
      expect(admin.lines.join("\n")).not.toContain(hex(readSecret("consortium", root)));
    });

    it("refuses a second run for the same party and keeps the first secret", () => {
      const first = command("gen", "--party", "bank-b");
      const before = readFileSync(first.path, "utf8");
      expect(() => command("gen", "--party", "bank-b")).toThrow(/never overwritten/);
      expect(readFileSync(first.path, "utf8")).toBe(before);
    });

    it("refuses anything but gen with one known party, and writes nothing", () => {
      expect(() => command()).toThrow(/usage: pnpm midnight:member gen/);
      expect(() => command("new", "--party", "bank-a")).toThrow(/usage/);
      expect(() => command("gen", "extra", "--party", "bank-a")).toThrow(/usage/);
      expect(() => command("gen")).toThrow(/--party is required/);
      expect(() => command("gen", "--party", "bank-z")).toThrow(/must be one of/);
      expect(() => command("gen", "--party", "bank-a", "--force")).toThrow();
      for (const party of ["bank-a", "bank-b", "bank-c", "consortium"] as const)
        expect(hasSecret(party, root)).toBe(false);
    });
  });

  it("is git-ignored in this repository", () => {
    expect(gitIgnores(".keys/bank-a/member-secret.hex")).toBe(true);
    expect(gitIgnores(".keys/consortium/admin-secret.hex")).toBe(true);
  });
});
