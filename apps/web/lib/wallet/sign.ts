import { buildBuyTransaction, sendWitness } from "../api/offers";
import { buildSurrenderTransaction } from "../api/surrender";

import { readChainTitle, type ChainTitle, type ChainTitleRead } from "./chain-title";
import { checkBuyTx, type BuySummary, type CheckedTx } from "./check-buy-tx";
import { checkSurrenderTx, type SurrenderSummary } from "./check-surrender-tx";
import { assertSameAddress, readHoldings } from "./connect";
import type { Connection } from "./types";

/*
 * Signing with the importer's wallet (issue #47). The order is the point:
 *
 *   1. the wallet is read again, so the transaction is built for the address it has now;
 *   2. the platform builds the transaction;
 *   3. the title is read from Cardano, and the transaction is checked against it;
 *   4. the wallet is read once more, and only then asked to sign;
 *   5. the wallet's witness set goes back to the platform. The transaction itself is never taken
 *      back from the wallet, and nothing about it is changed here: not its validity, not a byte.
 *
 * A transaction that fails its check never reaches the wallet.
 */

/** The title could not be read from Cardano in a way a check can rest on. */
export class ChainTitleError extends Error {
  override name = "ChainTitleError";
  constructor(readonly state: Exclude<ChainTitleRead["state"], "ok">) {
    super(state);
  }
}

/** A transaction that passed its check, with what is needed to sign and send it. */
export type Prepared<Summary> = {
  transactionId: string;
  checked: CheckedTx<Summary>;
  /** Where the title was read from for the check. */
  source: ChainTitle["source"];
};

export type BuyStage = "building" | "checking";

/** Steps 1 to 3 for a Buy. Throws rather than return a transaction that did not pass. */
export async function prepareBuy(
  connection: Connection,
  offer: { id: string; titleId: string },
  idempotencyKey: string,
  onStage: (stage: BuyStage) => void = () => undefined,
): Promise<Prepared<BuySummary>> {
  await assertSameAddress(connection);
  onStage("building");
  const { changeAddress, usedAddresses } = connection;
  const built = await buildBuyTransaction(offer.id, { changeAddress, usedAddresses }, idempotencyKey);

  onStage("checking");
  // Read now, not from a cache: the check is only as fresh as the listing it is made against.
  const chain = await readChainTitle(offer.titleId);
  if (chain.state !== "ok") throw new ChainTitleError(chain.state);
  const checked = checkBuyTx(built.unsignedTx, {
    title: chain.title,
    deposit: chain.deposit,
    titleId: offer.titleId,
    utxo: chain.utxo,
    datum: chain.datum,
    buyerKeyHash: connection.keyHash,
    ownAddresses: [changeAddress, ...usedAddresses],
    now: Date.now(),
  });
  return { transactionId: built.transactionId, checked, source: chain.source };
}

/**
 * Steps 1 to 3 for a Surrender. The wallet pays nothing for one, so it is asked what it holds, and
 * the check refuses a transaction that spends any of it.
 */
export async function prepareSurrender(
  connection: Connection,
  titleId: string,
  idempotencyKey: string,
  onStage: (stage: BuyStage) => void = () => undefined,
): Promise<Prepared<SurrenderSummary>> {
  await assertSameAddress(connection);
  onStage("building");
  const built = await buildSurrenderTransaction(titleId, idempotencyKey);

  onStage("checking");
  const chain = await readChainTitle(titleId);
  if (chain.state !== "ok") throw new ChainTitleError(chain.state);
  const checked = checkSurrenderTx(built.unsignedTx, {
    title: chain.title,
    titleId,
    utxo: chain.utxo,
    datum: chain.datum,
    holderKeyHash: connection.keyHash,
    walletUtxos: await readHoldings(connection),
    now: Date.now(),
  });
  return { transactionId: built.transactionId, checked, source: chain.source };
}

/** What the wallet answered, kept so that sending it again does not need a second signature. */
export type Signed = { transactionId: string; witnessSet: string };

/**
 * Step 4: asks the wallet to sign a transaction that passed its check. Fails with
 * `address-changed` if the wallet has switched since, and with `sign-refused` if the user says no.
 */
export async function signChecked(connection: Connection, prepared: Prepared<unknown>): Promise<Signed> {
  await assertSameAddress(connection);
  const witnessSet = await connection.handle.signTx(prepared.checked.unsignedTx);
  return { transactionId: prepared.transactionId, witnessSet };
}

/** Steps 4 and 5 together. */
export async function signAndSendWitness(
  connection: Connection,
  prepared: Prepared<unknown>,
  idempotencyKey: string,
): Promise<Signed> {
  const signed = await signChecked(connection, prepared);
  await sendWitness(signed.transactionId, signed.witnessSet, idempotencyKey);
  return signed;
}
