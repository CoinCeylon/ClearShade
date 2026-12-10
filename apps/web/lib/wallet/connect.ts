import { ChainError, txInfo } from "../chain/koios";

import {
  WalletError,
  type Connection,
  type WalletConnector,
  type WalletHandle,
  type WalletIdentity,
} from "./types";

/*
 * Connecting the importer's wallet, and the checks it must pass before anything else is done
 * with it (issue #47):
 *   1. it is on a test network: a mainnet wallet is refused;
 *   2. its address is a test-network address that one payment key controls;
 *   3. it is on Preprod, and not on Preview.
 */

/** Runs a wallet call; whatever the extension threw becomes a WalletError. */
async function ask<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw error instanceof WalletError ? error : new WalletError("failed");
  }
}

/**
 * How many transactions Preprod is asked about: the relay's limit for one `tx_info` call. Kept here
 * and not imported, so the relay's server code stays out of the browser (a test holds them equal).
 */
export const PREPROD_CHECK_HASHES = 10;

/** A test-network payment address. A mainnet address starts with `addr1`. */
const TEST_ADDRESS = /^addr_test1[02-9ac-hj-np-z]{50,110}$/;

/** The wallet's network, change address and key, read afresh. Fails unless it is a test-network wallet. */
export async function readIdentity(handle: WalletHandle): Promise<WalletIdentity> {
  if ((await ask(() => handle.networkId())) !== 0) throw new WalletError("mainnet-refused");
  const changeAddress = await ask(() => handle.changeAddress());
  // The network number is the wallet's word. The address must say the same.
  if (changeAddress.startsWith("addr1")) throw new WalletError("mainnet-refused");
  if (!TEST_ADDRESS.test(changeAddress)) throw new WalletError("unsupported-address");
  const keyHash = handle.paymentKeyHash(changeAddress);
  if (keyHash === undefined) throw new WalletError("unsupported-address");
  const usedAddresses = await ask(() => handle.usedAddresses());
  return { changeAddress, usedAddresses, keyHash };
}

/**
 * Confirms the wallet is on Preprod.
 *
 * Network number 0 means "a test network", and a Preview address looks the same as a Preprod one, so
 * neither tells the two apart. What does: the wallet names the transactions whose outputs it holds,
 * and Preprod is asked whether it knows any of them. A wallet on Preview holds outputs of
 * transactions Preprod has never seen. An empty wallet cannot be told apart either, and it cannot
 * pay a fee, so it gets the same answer: switch to Preprod and fund it.
 *
 * The question goes through this site's read-only chain relay (`tx_info`), as the verify page's
 * reads do. If the relay or Koios does not answer, the network stays unconfirmed and the wallet is
 * not connected.
 */
export async function assertOnPreprod(handle: WalletHandle, signal?: AbortSignal): Promise<void> {
  const held = (await ask(() => handle.utxoTxHashes()))
    .map((hash) => hash.toLowerCase())
    .filter((hash) => /^[0-9a-f]{64}$/.test(hash));
  const asked = [...new Set(held)].slice(0, PREPROD_CHECK_HASHES);
  if (asked.length === 0) throw new WalletError("not-on-preprod");

  let known: string[];
  try {
    known = (await txInfo(asked, signal)).data.map((tx) => tx.txHash);
  } catch (error) {
    if (error instanceof ChainError) throw new WalletError("network-unconfirmed");
    throw error;
  }
  if (!known.some((hash) => asked.includes(hash))) throw new WalletError("not-on-preprod");
}

export async function connectWallet(
  connector: WalletConnector,
  walletId: string,
  signal?: AbortSignal,
): Promise<Connection> {
  const handle = await ask(() => connector.enable(walletId));
  const identity = await readIdentity(handle);
  await assertOnPreprod(handle, signal);
  return { walletId, handle, ...identity };
}

/**
 * Reads the wallet again and fails with `address-changed` if it no longer answers with the address
 * this page was working with. CIP-30 has no event for "the user switched account", so this runs
 * when the window gets focus and just before every signature.
 */
/**
 * Every output the wallet says it holds now, its collateral included. Asked just before a
 * transaction the wallet only co-signs is checked: it must spend none of them.
 */
export function readHoldings(connection: Connection): Promise<{ txHash: string; index: number }[]> {
  return ask(() => connection.handle.utxoRefs());
}

export async function assertSameAddress(connection: Connection): Promise<void> {
  const now = await readIdentity(connection.handle);
  if (now.changeAddress !== connection.changeAddress) throw new WalletError("address-changed");
}
