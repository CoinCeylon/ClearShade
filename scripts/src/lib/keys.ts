import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { deserializeAddress, MeshWallet } from "@meshsdk/core";
import { z } from "zod";

import type { Chain } from "./chain.js";
import { ROOT, type Network } from "./env.js";

/*
 * Test-only Cardano wallets, one per role (DESIGN §12.2), in .keys/<network>/<role>.json.
 * .keys/ is git-ignored; nothing here ever prints a mnemonic. The importer is never generated
 * here: they use Lace or Eternl with their own wallet.
 */

export const ROLES = [
  "deployer",
  "fee-sponsor",
  "admin-1",
  "admin-2",
  "admin-3",
  // Temporary until custody (#16) generates the carrier key; replace it with registry-update.
  "carrier",
  "bank-c-member",
] as const;
export type Role = (typeof ROLES)[number];

export const ADMINS: readonly Role[] = ["admin-1", "admin-2", "admin-3"];

export const KeyFileSchema = z.strictObject({
  role: z.enum(ROLES),
  network: z.enum(["preprod", "devnet"]),
  mnemonic: z.string().regex(/^[a-z]+(?: [a-z]+){11,23}$/),
  address: z.string().regex(/^addr_test1[02-9ac-hj-np-z]+$/),
  keyHash: z.string().regex(/^[0-9a-f]{56}$/),
});
export type KeyFile = z.infer<typeof KeyFileSchema>;

export const keyDir = (network: Network) => resolve(ROOT, ".keys", network);
export const keyPath = (network: Network, role: Role) => resolve(keyDir(network), `${role}.json`);

/** True when git ignores the path (relative to the repository root). */
export function gitIgnores(path: string): boolean {
  const result = spawnSync("git", ["check-ignore", "-q", path], { cwd: ROOT });
  if (result.error)
    throw new Error(`could not run git to check that ${path} is ignored: ${result.error.message}`);
  // 0: ignored. 1: not ignored. Anything else is an error, and counts as not ignored.
  return result.status === 0;
}

/** Stops unless git ignores .keys/<network>/: a key file must never be committable. */
export function assertKeysIgnored(network: Network): void {
  if (!gitIgnores(`.keys/${network}/probe`))
    throw new Error(
      `.keys/${network}/ is not git-ignored, so no key is written. Add ".keys/" to .gitignore first.`,
    );
}

/** The key file of one role. Throws if it is missing or malformed. */
export function readKey(network: Network, role: Role): KeyFile {
  const path = keyPath(network, role);
  if (!existsSync(path))
    throw new Error(
      `no key for ${role} on ${network}: run \`pnpm keys:generate --network ${network}\` first`,
    );
  const parsed = KeyFileSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
  // The error names the file only: its content holds a mnemonic.
  if (!parsed.success) throw new Error(`${path} is not a valid key file`);
  if (parsed.data.role !== role || parsed.data.network !== network)
    throw new Error(
      `${path} is for ${parsed.data.role} on ${parsed.data.network}, not ${role} on ${network}`,
    );
  return parsed.data;
}

export const hasKey = (network: Network, role: Role) => existsSync(keyPath(network, role));

/** A wallet for a mnemonic, with its first address and payment key hash. */
export async function walletFromMnemonic(words: string[], chain?: Chain) {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: chain,
    submitter: chain,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const { pubKeyHash } = deserializeAddress(address);
  return { wallet, address, keyHash: pubKeyHash };
}

/** The wallet of one role, checked against the address and key hash its file records. */
export async function openWallet(network: Network, role: Role, chain: Chain) {
  const key = readKey(network, role);
  const opened = await walletFromMnemonic(key.mnemonic.split(" "), chain);
  if (opened.address !== key.address || opened.keyHash !== key.keyHash)
    throw new Error(`${keyPath(network, role)} does not match the wallet its mnemonic opens`);
  return opened;
}
