// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  findLeaks,
  findTestWallet,
  parseEnvFile,
  secretsIn,
  TEST_WALLET_MARKERS,
} from "@/scripts/check-bundle.mjs";

/*
 * scripts/check-bundle.mjs runs after every `next build` and refuses a client bundle that holds a
 * Blockfrost project ID or the value of a secret. These tests run its rules on a small stand-in bundle.
 */

// Made up in the shape of a Blockfrost project ID. Built in pieces so this file does not hold one.
const PROJECT_ID = ["pre", "prod", "AbCdEfGhIjKlMnOpQrStUvWxYz012345"].join("");
// Plain words, so no secret scanner takes these for real ones.
const SESSION_SECRET = "not a real secret: a test value only";

let bundle: string;
beforeEach(() => {
  bundle = mkdtempSync(join(tmpdir(), "clearshade-bundle-"));
  mkdirSync(join(bundle, "chunks"));
  writeFileSync(join(bundle, "chunks", "app.js"), 'const api="/mock-api";const net="preprod";');
});
afterEach(() => rmSync(bundle, { recursive: true, force: true }));

describe("findLeaks", () => {
  it("passes a bundle with only public values", () => {
    expect(findLeaks(bundle, [{ name: "SESSION_SECRET", value: SESSION_SECRET }])).toEqual([]);
  });

  it("finds a Blockfrost project ID, and names the file but not the ID", () => {
    writeFileSync(join(bundle, "chunks", "verify.js"), `fetch(url,{headers:{project_id:"${PROJECT_ID}"}})`);
    const leaks = findLeaks(bundle, []);
    expect(leaks).toEqual([{ file: join("chunks", "verify.js"), what: "a Blockfrost project ID" }]);
    expect(JSON.stringify(leaks)).not.toContain(PROJECT_ID);
  });

  it("finds the value of a secret variable, and names the variable but not the value", () => {
    writeFileSync(join(bundle, "chunks", "page.js"), `const k="${SESSION_SECRET}";`);
    const leaks = findLeaks(bundle, [{ name: "SESSION_SECRET", value: SESSION_SECRET }]);
    expect(leaks).toEqual([{ file: join("chunks", "page.js"), what: "the value of SESSION_SECRET" }]);
    expect(JSON.stringify(leaks)).not.toContain(SESSION_SECRET);
  });
});

describe("findTestWallet", () => {
  it("passes a build that does not know the test wallet", () => {
    writeFileSync(join(bundle, "chunks", "wallet.js"), "Object.keys(window.cardano).map(enable)");
    expect(findTestWallet(bundle)).toEqual([]);
  });

  it.each(TEST_WALLET_MARKERS)("finds %s, in any file of the build, and names the file", (marker) => {
    mkdirSync(join(bundle, "app", "importer"), { recursive: true });
    writeFileSync(join(bundle, "app", "importer", "page.js"), `const w=window.cardano["${marker}"];`);
    expect(findTestWallet(bundle)).toEqual([
      { file: join("app", "importer", "page.js"), what: "the end-to-end test wallet" },
    ]);
  });

  it("looks for the wallet's name and for the function its page side calls", () => {
    expect(TEST_WALLET_MARKERS).toEqual(["e2etest", "__e2eCip30"]);
  });

  it.each(["importer.html", "importer.rsc", "manifest.json", "no-extension"])(
    "reads every kind of file: %s",
    (name) => {
      writeFileSync(join(bundle, name), "e2etest");
      expect(findTestWallet(bundle)).toEqual([{ file: name, what: "the end-to-end test wallet" }]);
    },
  );

  it("names a file once when it holds both", () => {
    writeFileSync(join(bundle, "chunks", "both.js"), "cardano.e2etest;window.__e2eCip30");
    expect(findTestWallet(bundle)).toEqual([
      { file: join("chunks", "both.js"), what: "the end-to-end test wallet" },
    ]);
  });
});

describe("secretsIn", () => {
  it("keeps secret-looking variables and leaves out public and short ones", () => {
    const secrets = secretsIn({
      SESSION_SECRET,
      ANTHROPIC_API_KEY: "not a real key: a test value only",
      POSTGRES_PASSWORD: "not a real password at all",
      NEXT_PUBLIC_CHECKER_PUBLIC_KEY: "ab".repeat(32),
      CHECKER_PUBLIC_KEY: "ab".repeat(32),
      BANK_A_REGISTRY_KEY_HASH: "cd".repeat(28),
      NEXT_PUBLIC_APP_URL: "http://localhost:3000",
      KOIOS_URL: "https://preprod.koios.rest/api/v1",
      CUSTODY_MASTER_KEY_VERSION: "1",
      EMPTY_TOKEN: undefined,
    });
    expect(secrets.map((secret) => secret.name).sort()).toEqual([
      "ANTHROPIC_API_KEY",
      "POSTGRES_PASSWORD",
      "SESSION_SECRET",
    ]);
  });
});

describe("parseEnvFile", () => {
  it("reads NAME=value lines, with or without quotes, and skips comments", () => {
    expect(
      parseEnvFile(
        [
          "# a comment",
          "A=1",
          'B="two words"',
          "C='three'",
          "export D=4",
          "",
          "not a line",
          "E = spaced ",
        ].join("\n"),
      ),
    ).toEqual({ A: "1", B: "two words", C: "three", D: "4", E: "spaced" });
  });
});
