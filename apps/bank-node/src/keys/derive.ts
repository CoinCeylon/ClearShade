/*
 * One-time key derivation and signing with Mesh 1.9.2 (#30, step 4).
 *
 * The root is 32 bytes of entropy (the file one-time-root.seed). Mesh turns it into a BIP32
 * root key (`core.buildBip32PrivateKey`), and a key for account i is the payment key at
 *
 *   m / 1852' / 1815' / i' / 0 / 0
 *
 * The account level is hardened: nothing derived for one account, and no extended public key,
 * says anything about another account, so two loans cannot be linked through their keys. A
 * private key exists only inside one call here and is never returned.
 */
import { core, EmbeddedWallet, MeshWallet } from "@meshsdk/core";

/*
 * The Mesh calls used here, with the types this file relies on. Mesh's own declarations
 * for them pass through @cardano-sdk types that the linter's type service cannot resolve from
 * this package, so they are named once here; derive.test.ts pins what each returns.
 */
type Bip32Root = { hex(): string; bytes(): Uint8Array };
type AccountKeys = { paymentKey: { toPublic(): { hash(): { hex(): string } } } };
const mesh = core as unknown as {
  buildBip32PrivateKey(entropyHex: string): Bip32Root;
  buildKeys(rootHex: string, accountIndex: number, keyIndex: number): AccountKeys;
  resolveTxHash(txCbor: string): string;
  Crypto: { ready(): Promise<void> };
};

/**
 * Cardano's key derivation runs on libsodium, which loads after the module does. Every function
 * here that derives a key waits for it first: called too early, the library fails with
 * "crypto_auth_hmacsha512 is not a function", and nothing in a caller would say why.
 */
const cryptoReady = () => mesh.Crypto.ready();

export const ONE_TIME_PATH = (accountIndex: number) => `m/1852'/1815'/${accountIndex}'/0/0`;

/** The largest account index BIP32 allows below the hardened range. */
const MAX_ACCOUNT = 2 ** 31 - 1;

function assertAccount(accountIndex: number): void {
  if (!Number.isInteger(accountIndex) || accountIndex < 0 || accountIndex > MAX_ACCOUNT)
    throw new Error("a one-time key's account index is an integer from 0 to 2^31 - 1");
}

function assertRoot(root: Uint8Array): void {
  // The length is named, the value is not.
  if (root.length !== 32) throw new Error("the one-time root must be exactly 32 bytes");
}

/** The payment key hash (28 bytes, hex) of the one-time key at `accountIndex`. */
export async function oneTimeKeyHash(root: Uint8Array, accountIndex: number): Promise<string> {
  assertRoot(root);
  assertAccount(accountIndex);
  await cryptoReady();
  const rootKey = mesh.buildBip32PrivateKey(Buffer.from(root).toString("hex"));
  return mesh.buildKeys(rootKey.hex(), accountIndex, 0).paymentKey.toPublic().hash().hex();
}

/**
 * Signs `txCbor` with the one-time key at `accountIndex` and returns the witness set alone
 * (CBOR, hex), as a CIP-30 wallet does for a partial signature. The transaction is not changed.
 */
export async function signWithOneTimeRoot(
  root: Uint8Array,
  accountIndex: number,
  txCbor: string,
): Promise<string> {
  assertRoot(root);
  assertAccount(accountIndex);
  await cryptoReady();
  const rootKey = mesh.buildBip32PrivateKey(Buffer.from(root).toString("hex"));
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "bip32Bytes", bip32Bytes: rootKey.bytes() },
    accountIndex,
  });
  await wallet.init();
  return wallet.signTx(txCbor, true, false);
}

/** The payment key hash of the first address of a recovery phrase (account 0, key 0). */
export async function mnemonicKeyHash(words: string[]): Promise<string> {
  await cryptoReady();
  const rootHex = EmbeddedWallet.mnemonicToPrivateKeyHex(words);
  return mesh.buildKeys(rootHex, 0, 0).paymentKey.toPublic().hash().hex();
}

/** Signs with a wallet given by its recovery phrase (Bank C's Cardano member key). */
export async function signWithMnemonic(words: string[], txCbor: string): Promise<string> {
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  return wallet.signTx(txCbor, true, false);
}

/** The ID (hash) of a transaction, from its CBOR. */
export const txHashOf = (txCbor: string): string => mesh.resolveTxHash(txCbor);
