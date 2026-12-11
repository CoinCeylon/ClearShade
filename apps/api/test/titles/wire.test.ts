import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import type { Db } from "../../src/db/client.js";
import { feeSponsorFromMnemonic } from "../../src/sponsor/sponsor.js";
import { keyFilePath, wireTitleActions } from "../../src/titles/wire.js";

/*
 * TEST VALUE: a recovery phrase published as a test vector (twenty-three times "abandon", then
 * "art"), and a custody master key of 32 bytes of 0x4d. Neither protects anything.
 */
const TEST_MNEMONIC = [...Array<string>(23).fill("abandon"), "art"];
const TEST_MASTER_KEY = Buffer.alloc(32, 0x4d);

const folder = mkdtempSync(join(tmpdir(), "cs-wire-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** A database that is never asked anything: wiring opens no connection and runs no query. */
const untouched = new Proxy(
  {},
  { get: () => () => Promise.reject(new Error("the database was used")) },
) as Db;

// Opening the wallet and reading the deployment load Mesh, which takes a few seconds the first time.
describe("wiring the on-chain actions for the server", { timeout: 60_000 }, () => {
  it("is nothing at all without the fee sponsor's key file or the custody master key", async () => {
    const base = {
      CUSTODY_MASTER_KEY_VERSION: 1,
      KOIOS_API_TOKEN: undefined,
      DEMO_MODE: false,
      RELEASE_WINDOW_MINUTES: 120,
    };
    expect(
      await wireTitleActions(
        { ...base, FEE_SPONSOR_SKEY_FILE: undefined, CUSTODY_MASTER_KEY: TEST_MASTER_KEY },
        untouched,
      ),
    ).toBeUndefined();
    expect(
      await wireTitleActions(
        { ...base, FEE_SPONSOR_SKEY_FILE: "nowhere.json", CUSTODY_MASTER_KEY: undefined },
        untouched,
      ),
    ).toBeUndefined();
  });

  it("builds them from the real deployment file and a key file, without a network or a query", async () => {
    const opened = await feeSponsorFromMnemonic(TEST_MNEMONIC);
    const path = join(folder, "fee-sponsor.json");
    writeFileSync(
      path,
      JSON.stringify({
        role: "fee-sponsor",
        network: "preprod",
        mnemonic: TEST_MNEMONIC.join(" "),
        address: opened.address,
        keyHash: opened.keyHash,
      }),
    );
    const actions = await wireTitleActions(
      {
        FEE_SPONSOR_SKEY_FILE: path,
        CUSTODY_MASTER_KEY: TEST_MASTER_KEY,
        CUSTODY_MASTER_KEY_VERSION: 1,
        KOIOS_API_TOKEN: undefined,
        DEMO_MODE: false,
        RELEASE_WINDOW_MINUTES: 120,
      },
      untouched,
    );
    expect(actions).toBeDefined();
    // The fee sponsor is the wallet of the key file, and the title address is the deployed validator's.
    expect(actions?.transactions.sponsor).toMatchObject({ address: opened.address, keyHash: opened.keyHash });
    expect(actions?.transactions.titleAddress).toMatch(/^addr_test1w/);
    // A slot of Preprod is a moment in time: slot 86,400 began on 21 June 2022 at midnight UTC.
    expect(actions?.slotToDate(86_400n)?.toISOString()).toBe("2022-06-21T00:00:00.000Z");
  });

  it("stops with the problem's name, never the file's content, when the key file cannot be opened", async () => {
    const path = join(folder, "broken.json");
    writeFileSync(path, "a phrase that must not be repeated");
    const error = await wireTitleActions(
      {
        FEE_SPONSOR_SKEY_FILE: path,
        CUSTODY_MASTER_KEY: TEST_MASTER_KEY,
        CUSTODY_MASTER_KEY_VERSION: 1,
        KOIOS_API_TOKEN: undefined,
        DEMO_MODE: false,
        RELEASE_WINDOW_MINUTES: 120,
      },
      untouched,
    ).catch((thrown: unknown) => thrown as Error);
    expect(error).toMatchObject({ name: "SponsorError", code: "key-file-invalid" });
    expect((error as Error).message).not.toContain("must not be repeated");
  });

  it("takes a relative key file path from the repository root, and an absolute one as it is", () => {
    expect(keyFilePath(".keys/preprod/fee-sponsor.json", "/repo")).toBe(
      "/repo/.keys/preprod/fee-sponsor.json",
    );
    expect(keyFilePath("/elsewhere/key.json", "/repo")).toBe("/elsewhere/key.json");
  });
});
