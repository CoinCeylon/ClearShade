import { vi } from "vitest";

import {
  WalletError,
  type InstalledWallet,
  type WalletAsset,
  type WalletConnector,
  type WalletHandle,
} from "@/lib/wallet/types";

import {
  ENTERPRISE_ADDRESS,
  ICON,
  MAINNET_ADDRESS,
  OTHER_ADDRESS,
  OTHER_PAYMENT_KEY,
  PAYMENT_KEY,
  TEST_ADDRESS,
  TX_A,
} from "./fake-cip30";

/*
 * A wallet connector for tests of everything above lib/wallet/mesh.ts: the connection rules, the
 * provider and the screens. It answers as the Mesh adapter answers (addresses in Bech32), so those
 * tests need neither Mesh nor a browser extension. The adapter itself is tested against a fake
 * CIP-30 wallet in wallet-mesh.test.ts.
 *
 * Under test/ only: no part of it is in the app. The addresses and hashes are made up.
 */

/** The payment key hash of each made-up address. An address not listed has none (a script's). */
const KEY_HASHES: Record<string, string> = {
  [TEST_ADDRESS]: PAYMENT_KEY,
  [ENTERPRISE_ADDRESS]: PAYMENT_KEY,
  [OTHER_ADDRESS]: OTHER_PAYMENT_KEY,
  [MAINNET_ADDRESS]: PAYMENT_KEY,
};

export type FakeHandleOptions = {
  name?: string;
  icon?: string | undefined;
  networkId?: number;
  address?: string;
  assets?: WalletAsset[];
  txHashes?: string[];
  utxos?: { txHash: string; index: number }[];
  /** What `enable` fails with, if anything. */
  enableError?: WalletError;
};

export function fakeHandle(options: FakeHandleOptions = {}) {
  const state = {
    networkId: options.networkId ?? 0,
    address: options.address ?? TEST_ADDRESS,
    assets: options.assets ?? [{ unit: "lovelace", quantity: "200000000" }],
    txHashes: options.txHashes ?? [TX_A],
    /** The outputs the wallet holds. Left out: output 0 of each transaction above. */
    utxos: options.utxos,
    enableError: options.enableError,
    /** A locked wallet: every read fails. */
    locked: false,
  };
  const read = <T>(answer: () => T) =>
    vi.fn((): Promise<T> =>
      state.locked ? Promise.reject(new WalletError("failed")) : Promise.resolve(answer()),
    );

  const handle = {
    networkId: read(() => state.networkId),
    changeAddress: read(() => state.address),
    usedAddresses: read(() => [state.address]),
    balance: read(() => state.assets),
    utxoTxHashes: read(() => state.txHashes),
    utxoRefs: read(() => state.utxos ?? state.txHashes.map((txHash) => ({ txHash, index: 0 }))),
    paymentKeyHash: vi.fn((address: string) => KEY_HASHES[address]),
    signTx: vi.fn<WalletHandle["signTx"]>(() => Promise.resolve("a0")),
    signData: vi.fn<WalletHandle["signData"]>(() =>
      Promise.resolve({ signature: "5a".repeat(70), key: "6b".repeat(42) }),
    ),
  } satisfies WalletHandle;

  return { state, handle, name: options.name ?? "Lace", icon: "icon" in options ? options.icon : ICON };
}

export type FakeHandle = ReturnType<typeof fakeHandle>;

export function fakeConnector(wallets: Record<string, FakeHandle> = {}) {
  const installed = vi.fn((): Promise<InstalledWallet[]> =>
    Promise.resolve(
      Object.entries(wallets).map(([id, wallet]) => ({ id, name: wallet.name, icon: wallet.icon })),
    ),
  );
  const enable = vi.fn((id: string): Promise<WalletHandle> => {
    const wallet = wallets[id];
    if (!wallet) return Promise.reject(new WalletError("failed"));
    if (wallet.state.enableError) return Promise.reject(wallet.state.enableError);
    return Promise.resolve(wallet.handle);
  });
  const connector: WalletConnector = { installed, enable };
  return { connector, installed, enable, wallets };
}

/** Koios's answer for a transaction it knows: the least the relay's reader accepts. */
export const knownTx = (txHash: string) => ({
  tx_hash: txHash,
  block_height: 2_987_392,
  tx_timestamp: 1_734_213_168,
  tx_block_index: 7,
  inputs: [],
  outputs: [],
  assets_minted: [],
});
