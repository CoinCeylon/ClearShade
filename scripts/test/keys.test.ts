import { MeshWallet } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { KeyFileSchema, walletFromMnemonic } from "../src/lib/keys.js";

describe("test wallets", () => {
  it("opens a new mnemonic offline as a Preprod address and payment key hash", async () => {
    const words = MeshWallet.brew() as string[];
    const { address, keyHash } = await walletFromMnemonic(words);
    expect(address).toMatch(/^addr_test1q/);
    expect(keyHash).toMatch(/^[0-9a-f]{56}$/);
    expect(() =>
      KeyFileSchema.parse({
        role: "deployer",
        network: "preprod",
        mnemonic: words.join(" "),
        address,
        keyHash,
      }),
    ).not.toThrow();
    // The same words always open the same wallet.
    expect((await walletFromMnemonic(words)).address).toBe(address);
  });

  it("refuses a key file for a role that does not exist", () => {
    expect(() =>
      KeyFileSchema.parse({
        role: "importer",
        network: "preprod",
        mnemonic: "a b c d e f g h i j k l",
        address: "addr_test1q",
        keyHash: "0".repeat(56),
      }),
    ).toThrow();
  });
});
