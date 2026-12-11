import type { AppliedScript, OutRef } from "@clearshade/cardano";
import { MeshTxBuilder, type IFetcher, type IListener, type ISubmitter, type UTxO } from "@meshsdk/core";

import { ada, sameRef, txLink, waitForTx } from "./chain.js";
import type { Network } from "./env.js";

/*
 * Publishing a validator as a reference script (DESIGN §5.1): one output at the always_fail
 * address that carries the script, so every later transaction refers to it and none has to
 * carry it. Nothing can spend that output.
 *
 * The chain and the wallet are passed in as the small interfaces below. The deploy script gives
 * Mesh's Koios or Yaci provider and the deployer's wallet; the tests give a provider and a
 * wallet that hold what the test puts in them and send nothing anywhere.
 */

/** What publishing needs from a chain provider: Mesh's fetcher, submitter and listener. */
export type DeployChain = IFetcher & ISubmitter & Pick<IListener, "onTxConfirmed">;

/** What publishing needs from the deployer's wallet. */
export type DeployWallet = {
  address: string;
  wallet: {
    getUtxos(): Promise<UTxO[]>;
    signTx(unsignedTx: string, partialSign?: boolean): Promise<string>;
  };
};

export type Publishing = {
  network: Network;
  chain: DeployChain;
  deployer: DeployWallet;
  /** Where reference scripts are locked: the always_fail script's address. */
  alwaysFailAddress: string;
  log: (line: string) => void;
  /** How long to wait for a block. The default is `waitForTx`'s: ten minutes. */
  confirmTimeoutMs?: number;
};

/** The lovelace an output carrying this reference script needs, with room to spare. */
export async function referenceScriptLovelace(
  chain: Pick<IFetcher, "fetchProtocolParameters">,
  script: AppliedScript,
): Promise<bigint> {
  // Koios and Yaci answer for the current epoch whatever number is given.
  const { coinsPerUtxoSize } = await chain.fetchProtocolParameters(Number.NaN);
  // An output is about 160 bytes of overhead plus its script; 200 bytes more covers the rest.
  const size = 160 + script.code.length / 2 + 200;
  return BigInt(Math.ceil(size * Number(coinsPerUtxoSize)));
}

/**
 * Publishes a script as a reference script at the always_fail address, waits until the
 * transaction is in a block, and gives the output that holds the script. A UTxO named in `keep`
 * is not spent.
 */
export async function publishReferenceScript(
  publishing: Publishing,
  script: AppliedScript,
  keep?: OutRef,
): Promise<OutRef> {
  const { chain, deployer, network, log } = publishing;
  const lovelace = await referenceScriptLovelace(chain, script);
  const utxos = (await deployer.wallet.getUtxos()).filter(
    (utxo) => !keep || !sameRef(utxo, keep.txHash, keep.outputIndex),
  );
  const unsigned = await new MeshTxBuilder({ fetcher: chain, submitter: chain })
    .txOut(publishing.alwaysFailAddress, [{ unit: "lovelace", quantity: lovelace.toString() }])
    .txOutReferenceScript(script.code, "V3")
    .changeAddress(deployer.address)
    .selectUtxosFrom(utxos)
    .complete();
  const signed = await deployer.wallet.signTx(unsigned, false);
  const txHash = await chain.submitTx(signed);
  log(`  reference script submitted (${ada(lovelace)} locked): ${txLink(network, txHash)}`);
  await waitForTx(chain, txHash, publishing.confirmTimeoutMs);
  // The script output is the first output of the transaction: the builder puts the change after it.
  return { txHash, outputIndex: 0 };
}

/** True when the reference-script output is still there (nothing can spend it, so it is there once confirmed). */
export async function referenceScriptLive(
  chain: Pick<IFetcher, "fetchAddressUTxOs">,
  alwaysFailAddress: string,
  ref: OutRef,
): Promise<boolean> {
  const utxos = await chain.fetchAddressUTxOs(alwaysFailAddress);
  return utxos.some((utxo) => sameRef(utxo, ref.txHash, ref.outputIndex));
}
