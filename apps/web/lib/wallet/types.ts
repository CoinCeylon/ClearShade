/*
 * The importer's own wallet, as the rest of the app sees it (issue #47).
 *
 * The wallet is a browser extension (Lace or Eternl) that follows CIP-30. Its keys never leave it:
 * this app asks it for addresses and balances and asks it to sign, and that is all. Nothing here
 * asks for, holds or logs a seed phrase or a private key.
 *
 * Mesh 1.9.2's `BrowserWallet` does the talking (see `mesh.ts`). Everything else is written against
 * the two interfaces below, so only one small file knows Mesh.
 */

/** A wallet extension found in this browser. */
export type InstalledWallet = {
  /** The name the extension registers under (`window.cardano[id]`): what `enable` takes. */
  id: string;
  name: string;
  /** A `data:image/…` address from the extension, or undefined when it gave anything else. */
  icon: string | undefined;
};

/** One line of a wallet's balance. `unit` is `lovelace`, or a policy ID followed by the asset name. */
export type WalletAsset = { unit: string; quantity: string };

/** A CIP-30 data signature (CIP-8): a COSE_Sign1 and the COSE_Key that made it, both hexadecimal. */
export type DataSignature = { signature: string; key: string };

/** A wallet the user has given this site access to. Every call can fail: the user can lock it. */
export type WalletHandle = {
  /** 0 on every test network, 1 on mainnet. */
  networkId(): Promise<number>;
  /** Bech32. */
  changeAddress(): Promise<string>;
  /** Bech32. */
  usedAddresses(): Promise<string[]>;
  balance(): Promise<WalletAsset[]>;
  /** The transactions whose outputs the wallet says it holds: used to tell which network it is on. */
  utxoTxHashes(): Promise<string[]>;
  /**
   * Every output the wallet says it holds, its collateral included: used to see that a transaction
   * the wallet only co-signs spends none of them.
   */
  utxoRefs(): Promise<{ txHash: string; index: number }[]>;
  /** The payment key hash of a Bech32 address, or undefined when a script controls it. */
  paymentKeyHash(address: string): string | undefined;
  /**
   * Asks the user to sign a transaction that others sign too. Answers with the wallet's witness
   * set only (CBOR, hexadecimal): the transaction itself is never taken back from the wallet.
   */
  signTx(unsignedTx: string): Promise<string>;
  /** Asks the user to sign a line of text with the key of one address. */
  signData(address: string, text: string): Promise<DataSignature>;
};

export type WalletConnector = {
  installed(): Promise<InstalledWallet[]>;
  /** Asks the extension for access. The extension asks the user the first time. */
  enable(id: string): Promise<WalletHandle>;
};

export type WalletErrorCode =
  /** The user said no when the wallet asked whether this site may connect. */
  | "refused"
  /** The wallet is on mainnet. This project runs on test networks only. */
  | "mainnet-refused"
  /** A test network, but Preprod does not know this wallet: it is on Preview, or it is empty. */
  | "not-on-preprod"
  /** Preprod could not be asked just now, so the network is not confirmed. */
  | "network-unconfirmed"
  /** The wallet's address is not a test-network address that a single payment key controls. */
  | "unsupported-address"
  /** The wallet now answers with another address than the one this page was working with. */
  | "address-changed"
  /** The user said no when the wallet asked for a signature. */
  | "sign-refused"
  /** Anything else: locked, removed, or an error inside the extension. */
  | "failed";

export class WalletError extends Error {
  override name = "WalletError";
  constructor(
    readonly code: WalletErrorCode,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/** Who the connected wallet is on Cardano. All of it is public. */
export type WalletIdentity = {
  changeAddress: string;
  usedAddresses: string[];
  /** The payment key hash of the change address: what a seller addresses an offer to. */
  keyHash: string;
};

export type Connection = WalletIdentity & {
  walletId: string;
  handle: WalletHandle;
};
