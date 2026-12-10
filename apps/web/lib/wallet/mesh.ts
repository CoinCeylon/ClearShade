import {
  WalletError,
  type DataSignature,
  type InstalledWallet,
  type WalletConnector,
  type WalletHandle,
} from "./types";

/*
 * The one file that knows Mesh (pinned to 1.9.2 by DESIGN §15.1; `@meshsdk/react` and Mesh 2 are
 * not used).
 *
 * Mesh is loaded with a dynamic import, so it is fetched only on the importer's pages and nothing
 * of it runs while a page is rendered on the server. Each call below was checked against the
 * 1.9.2 package's own code:
 *   - `BrowserWallet.getInstalledWallets()` reads `window.cardano` and nothing else;
 *   - `BrowserWallet.enable(id)` wraps whatever the extension threw in an Error whose message
 *     holds the original as JSON, which is why a refusal is recognised from the message here;
 *   - `getChangeAddress()` and `getUsedAddresses()` answer in Bech32;
 *   - `getUtxos()` and `getCollateral()` answer with each output's transaction hash and index;
 *   - `signTx(tx, true, false)` returns what the extension returned: its witness set alone;
 *   - `signData(text, address)` takes the text first.
 */

const mesh = () => import("@meshsdk/core");

/** CIP-30's codes for "the user said no": APIError Refused, TxSignError and DataSignError declined. */
const API_REFUSED = -3;
const TX_SIGN_DECLINED = 2;
const DATA_SIGN_DECLINED = 3;

function codeOf(error: unknown): number | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    if (typeof code === "number") return code;
  }
  // Mesh's `enable` hides the extension's error inside a message.
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const match = /"code"\s*:\s*(-?\d+)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

/** Some wallets answer a declined signature with the general "refused" code instead of the signing one. */
function declined(error: unknown, signingCode: number): boolean {
  const code = codeOf(error);
  return code === signingCode || code === API_REFUSED;
}

/** A wallet's icon is drawn only if it is an image carried in the address itself. */
export function safeIcon(icon: unknown): string | undefined {
  return typeof icon === "string" && /^data:image\/(?:png|svg\+xml|jpeg|webp|gif)[;,]/.test(icon)
    ? icon
    : undefined;
}

const HEX = /^(?:[0-9a-f]{2})+$/;

export const meshConnector: WalletConnector = {
  async installed(): Promise<InstalledWallet[]> {
    const { BrowserWallet } = await mesh();
    return BrowserWallet.getInstalledWallets().map((wallet) => ({
      id: wallet.id,
      name: wallet.name,
      icon: safeIcon(wallet.icon),
    }));
  },

  async enable(id: string): Promise<WalletHandle> {
    const { BrowserWallet, deserializeAddress } = await mesh();
    let wallet: Awaited<ReturnType<typeof BrowserWallet.enable>>;
    try {
      wallet = await BrowserWallet.enable(id);
    } catch (error) {
      throw new WalletError(codeOf(error) === API_REFUSED ? "refused" : "failed");
    }

    return {
      networkId: () => wallet.getNetworkId(),
      changeAddress: () => wallet.getChangeAddress(),
      usedAddresses: () => wallet.getUsedAddresses(),
      balance: async () =>
        (await wallet.getBalance()).map(({ unit, quantity }) => ({ unit, quantity: String(quantity) })),
      utxoTxHashes: async () => [...new Set((await wallet.getUtxos()).map((utxo) => utxo.input.txHash))],
      async utxoRefs() {
        const held = await wallet.getUtxos();
        // Some wallets keep their collateral out of the list above. Mesh answers with none for a
        // wallet that has no call for it, or that will not say.
        const collateral = await wallet.getCollateral();
        return [...held, ...collateral].map(({ input }) => ({
          txHash: input.txHash.toLowerCase(),
          index: input.outputIndex,
        }));
      },
      paymentKeyHash(address) {
        try {
          const { pubKeyHash } = deserializeAddress(address);
          return /^[0-9a-f]{56}$/.test(pubKeyHash) ? pubKeyHash : undefined;
        } catch {
          return undefined;
        }
      },
      async signTx(unsignedTx) {
        let witnesses: string;
        try {
          witnesses = await wallet.signTx(unsignedTx, true, false);
        } catch (error) {
          throw new WalletError(declined(error, TX_SIGN_DECLINED) ? "sign-refused" : "failed");
        }
        // Mesh answers with the transaction itself when the extension returned nothing.
        if (!HEX.test(witnesses) || witnesses === unsignedTx) throw new WalletError("failed");
        return witnesses;
      },
      async signData(address, text): Promise<DataSignature> {
        try {
          const { signature, key } = await wallet.signData(text, address);
          if (!HEX.test(signature) || !HEX.test(key)) throw new WalletError("failed");
          return { signature, key };
        } catch (error) {
          if (error instanceof WalletError) throw error;
          throw new WalletError(declined(error, DATA_SIGN_DECLINED) ? "sign-refused" : "failed");
        }
      },
    };
  },
};
