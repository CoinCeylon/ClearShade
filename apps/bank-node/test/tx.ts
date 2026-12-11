/*
 * An unsigned Cardano transaction for signing tests, built offline with Mesh: one input, one
 * output, and the given key hash as a required signer. It is never submitted anywhere.
 */
import { MeshTxBuilder, MeshWallet, core } from "@meshsdk/core";

import { TEST_SECRETS } from "./helpers.js";

type Bip32Root = { bytes(): Uint8Array };
const mesh = core as unknown as { buildBip32PrivateKey(entropyHex: string): Bip32Root };

/** A Preprod address of the test root, to pay to and from. */
async function testAddress(): Promise<string> {
  const wallet = new MeshWallet({
    networkId: 0,
    key: { type: "bip32Bytes", bip32Bytes: mesh.buildBip32PrivateKey(TEST_SECRETS.oneTimeRoot).bytes() },
  });
  await wallet.init();
  return wallet.getChangeAddress();
}

/** `tag` changes the input, and so the transaction's ID. */
export async function buildTestTx(requiredSigner: string, tag = 1): Promise<string> {
  const address = await testAddress();
  return new MeshTxBuilder({})
    .txOut(address, [{ unit: "lovelace", quantity: "2000000" }])
    .changeAddress(address)
    .selectUtxosFrom([
      {
        input: { txHash: tag.toString(16).padStart(2, "0").repeat(32), outputIndex: 0 },
        output: { address, amount: [{ unit: "lovelace", quantity: "10000000" }] },
      },
    ])
    .requiredSignerHash(requiredSigner)
    .complete();
}

/** The vkey witnesses of a witness set as Mesh's `signTx(tx, true, false)` returns it. */
export function witnessesOf(witnessSetCbor: string): { publicKey: string; signature: string }[] {
  // a1 00 [d9 0102] 8n ( 82 5820 <32-byte key> 5840 <64-byte signature> ){n}
  const match = /^a100(?:d90102)?8([1-9a-f])((?:825820[0-9a-f]{64}5840[0-9a-f]{128})+)$/.exec(witnessSetCbor);
  if (!match) throw new Error("not a witness set holding vkey witnesses only");
  const found: { publicKey: string; signature: string }[] = [];
  const body = match[2] ?? "";
  for (let at = 0; at < body.length; at += 6 + 64 + 4 + 128)
    found.push({ publicKey: body.slice(at + 6, at + 70), signature: body.slice(at + 74, at + 202) });
  if (found.length !== Number.parseInt(match[1] ?? "0", 16)) throw new Error("witness count mismatch");
  return found;
}
