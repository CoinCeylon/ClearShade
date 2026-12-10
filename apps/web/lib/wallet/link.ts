import { linkMessage, linkWallet, requestWalletChallenge, type LinkedWallet } from "../api/wallet";

import { assertSameAddress } from "./connect";
import type { Connection } from "./types";

/**
 * Links the connected wallet to the caller's organisation: gets a nonce, has the wallet sign the
 * line of text that holds it, and sends the signature.
 *
 * The wallet is read again just before it signs. If the user switched account in the extension
 * since this page read the address, nothing is signed and the error is `address-changed`.
 */
export async function linkConnectedWallet(
  connection: Connection,
  organisationId: string,
): Promise<LinkedWallet> {
  const address = connection.changeAddress;
  const { nonce } = await requestWalletChallenge(address);
  await assertSameAddress(connection);
  const { signature, key } = await connection.handle.signData(
    address,
    linkMessage(organisationId, address, nonce),
  );
  return linkWallet({ address, nonce, signature, key });
}
