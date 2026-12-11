import { deserializeAddress, MeshWallet, type IFetcher, type ISubmitter } from "@meshsdk/core";

import type { Network } from "./env.js";
import { keyPath, readKey } from "./keys.js";
import { PARTY_KEYS, type Parties, type PartyName, type SmokeParty } from "./smoke.js";

/*
 * The parties of a smoke run, opened from the key files that already exist. No key is generated
 * and none is written: a party without a role of its own (the exporter, the lender) is another
 * account of the deployer's mnemonic (`PARTY_KEYS`). Nothing here prints or returns a mnemonic.
 */

type Chain = IFetcher & ISubmitter;

/** What a Mesh wallet is opened from: a mnemonic here; the tests give key bytes made from a constant. */
export type WalletKey = ConstructorParameters<typeof MeshWallet>[0]["key"];

/** The wallet of one key at one account index, as a party that can sign. */
export async function partyFromKey(key: WalletKey, account: number, chain?: Chain): Promise<SmokeParty> {
  const wallet = new MeshWallet({
    networkId: 0,
    ...(chain ? { fetcher: chain, submitter: chain } : {}),
    key,
    accountIndex: account,
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return {
    address,
    keyHash: deserializeAddress(address).pubKeyHash,
    // A partial signature: the transaction may already carry another party's witness.
    signTx: (tx) => wallet.signTx(tx, true),
  };
}

/**
 * Opens every party of a smoke run. A party that is a role as it is must open to the address
 * and key hash its file records; a party at another account must come out as another key.
 */
export async function openParties(network: Network, chain: Chain): Promise<Parties> {
  const opened = new Map<PartyName, SmokeParty>();
  for (const [name, { role, account }] of Object.entries(PARTY_KEYS) as [
    PartyName,
    (typeof PARTY_KEYS)[PartyName],
  ][]) {
    const key = readKey(network, role);
    const party = await partyFromKey({ type: "mnemonic", words: key.mnemonic.split(" ") }, account, chain);
    if (account === 0 && (party.address !== key.address || party.keyHash !== key.keyHash))
      throw new Error(`${keyPath(network, role)} does not match the wallet its mnemonic opens`);
    if (account !== 0 && party.keyHash === key.keyHash)
      throw new Error(
        `account ${String(account)} of ${role} opened as the same key as account 0, so it cannot stand for the ${name}; nothing was built`,
      );
    opened.set(name, party);
  }
  const hashes = [...opened.values()].map((party) => party.keyHash);
  if (new Set(hashes).size !== hashes.length)
    throw new Error("two parties of the smoke run have the same key; each needs a key of its own");
  return Object.fromEntries(opened) as Parties;
}
