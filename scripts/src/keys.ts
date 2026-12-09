/*
 * pnpm keys:generate --network preprod|devnet
 *
 * Creates one test wallet per role in .keys/<network>/<role>.json (file mode 600). A role that
 * already has a file is kept as it is: the deployer's key in particular must survive until
 * submission. Prints each role's address and key hash, never a mnemonic.
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";

import { MeshWallet } from "@meshsdk/core";

import { cliOptions, parseNetwork, run } from "./lib/env.js";
import {
  assertKeysIgnored,
  keyDir,
  keyPath,
  readKey,
  ROLES,
  walletFromMnemonic,
  type KeyFile,
} from "./lib/keys.js";

run(async () => {
  const network = parseNetwork(cliOptions({ network: { type: "string" } }).network);
  assertKeysIgnored(network);

  mkdirSync(keyDir(network), { recursive: true, mode: 0o700 });
  console.log(`Test wallets for Cardano ${network} (.keys/${network}/, git-ignored):\n`);

  for (const role of ROLES) {
    const path = keyPath(network, role);
    if (existsSync(path)) {
      const kept = readKey(network, role);
      console.log(`  ${role.padEnd(14)} kept       ${kept.address}  key hash ${kept.keyHash}`);
      continue;
    }
    const words = MeshWallet.brew() as string[];
    const { address, keyHash } = await walletFromMnemonic(words);
    const file: KeyFile = { role, network, mnemonic: words.join(" "), address, keyHash };
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    console.log(`  ${role.padEnd(14)} created    ${address}  key hash ${keyHash}`);
  }

  console.log(
    "\nThe mnemonics stay in the key files. Never paste them anywhere, and never use these keys off test networks.",
  );
  if (network === "preprod")
    console.log(
      "Fund the deployer and the fee sponsor from the Preprod faucet: https://docs.cardano.org/cardano-testnets/tools/faucet",
    );
});
