import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inspect } from "node:util";

import { describe, expect, it } from "vitest";

import { createScrubber } from "../src/scrubber.js";
import { loadSecrets, SECRET_FILES, Secrets, SecretsError } from "../src/secrets.js";
import {
  loadConfigFor,
  secretForms,
  TEST_MNEMONIC,
  TEST_SECRETS,
  writeSecretFiles,
  type SecretFiles,
} from "./helpers.js";

/** The SecretsError a set of files is refused with. */
function refusal(
  files: SecretFiles,
  bank: "bank-a" | "bank-b" | "bank-c" = "bank-a",
  checkModes = true,
): SecretsError {
  try {
    loadSecrets(loadConfigFor(files, bank), createScrubber(), { checkModes });
  } catch (error) {
    if (error instanceof SecretsError) return error;
    throw error;
  }
  throw new Error("the secret files were accepted");
}

const BANK_FILES = Object.values(SECRET_FILES);

describe("secret_files_must_exist", () => {
  it("loads a complete, owner-only set", () => {
    const files = writeSecretFiles();
    const secrets = loadSecrets(loadConfigFor(files), createScrubber());
    const values = secrets.reveal();
    expect(values.walletSeed).toBe(TEST_SECRETS.walletSeed);
    expect(Buffer.from(values.memberSecret).toString("hex")).toBe(TEST_SECRETS.memberSecret);
    expect(Buffer.from(values.pepper).toString("hex")).toBe(TEST_SECRETS.pepper);
    expect(Buffer.from(values.oneTimeRoot).toString("hex")).toBe(TEST_SECRETS.oneTimeRoot);
    expect(values.platformApiKey).toBe(TEST_SECRETS.platformApiKey);
    expect(values.privateStatePassword).toBe(TEST_SECRETS.privateStatePassword);
    expect(values.cardanoMember).toBeUndefined();
  });

  it("uses the file names the generators write", () => {
    expect(SECRET_FILES).toEqual({
      walletSeed: "midnight-wallet.seed",
      memberSecret: "member-secret.hex",
      pepper: "pepper.hex",
      oneTimeRoot: "one-time-root.seed",
    });
  });

  it.each(BANK_FILES)("refuses to start without %s, and names the file", (name) => {
    const files = writeSecretFiles();
    rmSync(join(files.dir, name));
    const error = refusal(files);
    expect(error.problems).toHaveLength(1);
    expect(error.problems[0]).toContain(`${join(files.dir, name)}: missing`);
    expect(error.message).toContain("It did not start.");
  });

  it("refuses to start without the API key file or the private-state password file", () => {
    const files = writeSecretFiles();
    rmSync(files.apiKeyFile);
    rmSync(files.passwordFile);
    const error = refusal(files);
    expect(error.problems).toEqual([
      expect.stringContaining(`${files.apiKeyFile}: missing`),
      expect.stringContaining(`${files.passwordFile}: missing`),
    ]);
  });

  it("names every file at fault in one error", () => {
    const files = writeSecretFiles();
    for (const name of BANK_FILES) rmSync(join(files.dir, name));
    expect(refusal(files).problems).toHaveLength(4);
  });

  it("refuses a folder where a file should be", () => {
    const files = writeSecretFiles();
    rmSync(join(files.dir, SECRET_FILES.pepper));
    mkdirSync(join(files.dir, SECRET_FILES.pepper));
    expect(refusal(files).problems[0]).toContain("not a file");
  });

  it.runIf(process.platform !== "win32").each([0o644, 0o640, 0o604, 0o660, 0o777])(
    "refuses a file with mode %o: others could read it",
    (mode) => {
      const files = writeSecretFiles();
      chmodSync(join(files.dir, SECRET_FILES.memberSecret), mode);
      const error = refusal(files);
      expect(error.problems).toHaveLength(1);
      expect(error.problems[0]).toContain("readable by others");
      expect(error.problems[0]).toContain(`mode 0${mode.toString(8)}`);
    },
  );

  it.runIf(process.platform !== "win32").each([0o600, 0o400])("accepts a file with mode %o", (mode) => {
    const files = writeSecretFiles();
    for (const name of BANK_FILES) chmodSync(join(files.dir, name), mode);
    expect(() => loadSecrets(loadConfigFor(files), createScrubber())).not.toThrow();
  });

  it("checks the mode of the API key, the password and Bank C's key file too", () => {
    const files = writeSecretFiles({ bankC: true });
    chmodSync(files.apiKeyFile, 0o644);
    chmodSync(files.passwordFile, 0o644);
    chmodSync(files.cardanoKeyFile, 0o644);
    expect(refusal(files, "bank-c").problems).toHaveLength(3);
  });

  it("skips the mode check only where the system has no file modes", () => {
    const files = writeSecretFiles();
    chmodSync(join(files.dir, SECRET_FILES.pepper), 0o644);
    expect(() => loadSecrets(loadConfigFor(files), createScrubber(), { checkModes: false })).not.toThrow();
  });

  it.each([
    ["too short", "ab".repeat(31)],
    ["too long", "ab".repeat(33)],
    ["upper case", "AB".repeat(32)],
    ["not hexadecimal", "zz".repeat(32)],
    ["empty", ""],
  ])("refuses a %s secret, without repeating it", (_what, content) => {
    const files = writeSecretFiles();
    writeFileSync(join(files.dir, SECRET_FILES.oneTimeRoot), content, { mode: 0o600 });
    const error = refusal(files);
    expect(error.problems).toHaveLength(1);
    expect(error.problems[0]).toContain("not 32 bytes as 64 lower-case hexadecimal characters");
    if (content !== "") expect(error.message).not.toContain(content);
  });

  it("refuses an API key that is not a test-network key, and a short password", () => {
    const files = writeSecretFiles();
    writeFileSync(files.apiKeyFile, "cs_prod_abcdefghijklmnopqrstuvwx", { mode: 0o600 });
    writeFileSync(files.passwordFile, "short-password", { mode: 0o600 });
    const error = refusal(files);
    expect(error.problems).toEqual([
      expect.stringContaining("not a platform API key for a test network"),
      expect.stringContaining("shorter than 16 characters"),
    ]);
    expect(error.message).not.toContain("cs_prod_abcdefghijklmnopqrstuvwx");
    expect(error.message).not.toContain("short-password");
  });

  it("never puts a file's content in the error", () => {
    const files = writeSecretFiles({ bankC: true });
    chmodSync(join(files.dir, SECRET_FILES.walletSeed), 0o644);
    writeFileSync(join(files.dir, SECRET_FILES.memberSecret), `${TEST_SECRETS.memberSecret}00`, {
      mode: 0o600,
    });
    writeFileSync(
      files.cardanoKeyFile,
      JSON.stringify({ role: "fee-sponsor", mnemonic: TEST_MNEMONIC.join(" ") }),
      {
        mode: 0o600,
      },
    );
    const error = refusal(files, "bank-c");
    expect(error.problems).toHaveLength(3);
    for (const form of secretForms()) expect(error.message).not.toContain(form);
    expect(error.message).not.toContain("abandon");
  });
});

describe("Bank C's Cardano member key", () => {
  it("is loaded for Bank C", () => {
    const files = writeSecretFiles({ bankC: true });
    const member = loadSecrets(loadConfigFor(files, "bank-c"), createScrubber()).reveal().cardanoMember;
    expect(member?.words).toEqual(TEST_MNEMONIC);
    expect(member?.keyHash).toMatch(/^[0-9a-f]{56}$/);
  });

  it("must be the bank-c-member file", () => {
    const files = writeSecretFiles({ bankC: true });
    writeFileSync(files.cardanoKeyFile, "not json", { mode: 0o600 });
    expect(refusal(files, "bank-c").problems[0]).toContain("not the bank-c-member key file");
    rmSync(files.cardanoKeyFile);
    expect(refusal(files, "bank-c").problems[0]).toContain("missing");
  });
});

describe("the loaded secrets", () => {
  const load = () => {
    const scrubber = createScrubber();
    const secrets = loadSecrets(loadConfigFor(writeSecretFiles({ bankC: true }), "bank-c"), scrubber);
    return { secrets, scrubber };
  };

  it("do not print, whatever is done with the object", () => {
    const { secrets } = load();
    const printed = [
      JSON.stringify(secrets),
      JSON.stringify({ secrets }),
      String(secrets),
      secrets.toString(),
      inspect(secrets),
      inspect({ nested: { secrets } }, { depth: 10, showHidden: true }),
      JSON.stringify(Object.entries(secrets)),
      JSON.stringify(Object.getOwnPropertyNames(secrets)),
    ].join("\n");
    for (const form of secretForms().filter((form) => !form.includes("BwcH")))
      expect(printed).not.toContain(form);
    expect(printed).toContain("[secrets]");
    expect(secrets).toBeInstanceOf(Secrets);
  });

  it("are all registered with the scrubber, in every form", () => {
    const { scrubber } = load();
    // The session secret is registered by the server, not by the secret files.
    const fileSecrets = secretForms().filter((form) => !form.startsWith("0707") && !form.startsWith("BwcH"));
    expect(fileSecrets.length).toBeGreaterThan(15);
    for (const form of fileSecrets) {
      expect(scrubber.holds(`before ${form} after`), form).toBe(true);
      expect(scrubber.scrub(`before ${form} after`)).toBe("before [secret] after");
    }
  });
});
