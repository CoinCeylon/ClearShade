import {
  ChainStateError,
  enterpriseKeyAddress,
  findTitleUtxo,
  readKeyWitnesses,
  readTransaction,
} from "@clearshade/cardano";
import { describe, expect, it } from "vitest";

import { partyFromKey, type WalletKey } from "../src/lib/smoke-parties.js";
import { ENFORCE_AFTER_MS, keyHashOf, parseFlows, runSmoke, stepNames } from "../src/lib/smoke.js";
import { contracts, TIP, TUSD, world } from "./smoke-chain.js";

/*
 * All five life cycles of the smoke run against the chain in memory (smoke-chain.ts), and the
 * parties that have no role of their own. Nothing is sent to a network and no key file is read.
 */

describe("--flow all", () => {
  // Twenty-one transactions built and evaluated, a second or two here: a limit of its own.
  it("walks the five life cycles, each on a title of its own", { timeout: 120_000 }, async () => {
    const made = world();
    const { parties, chain } = made;
    const { runs, table } = await runSmoke(made.env, { flows: parseFlows("all"), resume: false });
    const reader = { provider: chain, deployment: contracts };

    const flows = ["pledge", "sale", "bank-sale", "enforce", "surrender"] as const;
    expect(runs.map((run) => run.flow)).toEqual(flows);
    expect(runs.map((run) => run.steps.map((step) => step.step))).toEqual(flows.map(stepNames));
    expect(runs.every((run) => run.finishedAt !== null && run.steps.every((step) => step.confirmedAt))).toBe(
      true,
    );
    // Every step is one transaction, sent once, in the order of the table.
    const sent = chain.submitted.map((tx) => readTransaction(tx).txHash);
    expect(sent).toHaveLength(21);
    expect(sent).toEqual(runs.flatMap((run) => run.steps.map((step) => step.txHash)));
    expect(new Set(sent).size).toBe(21);
    expect(new Set(runs.map((run) => run.titleId)).size).toBe(5);
    expect(table.split("\n")).toHaveLength(2 + 21);

    const [pledge, sale, bankSale, enforce, surrender] = runs.map((run) => run.titleId ?? "");
    const datumOf = async (titleId: string | undefined) => (await findTitleUtxo(reader, titleId ?? "")).datum;

    // pledge: released, then transferred to the importer.
    expect(await datumOf(pledge)).toMatchObject({
      holder: parties.importer.keyHash,
      status: { kind: "Active" },
    });

    // sale: the importer paid in tUSD-D and holds the title; the Buy carries the importer's witness alone.
    expect(await datumOf(sale)).toMatchObject({
      holder: parties.importer.keyHash,
      status: { kind: "Active" },
    });
    const buyTx = chain.submitted[4 + 4];
    expect(readKeyWitnesses(buyTx ?? "").map((witness) => keyHashOf(witness.publicKey))).toEqual([
      parties.importer.keyHash,
    ]);
    // The lender's share was burned where it lay; the seller's share is at the exporter's key.
    const tusdAt = async (keyHash: string) =>
      (await chain.fetchAddressUTxOs(enterpriseKeyAddress(keyHash), TUSD)).flatMap((utxo) =>
        utxo.output.amount.filter((asset) => asset.unit === TUSD).map((asset) => asset.quantity),
      );
    expect(await tusdAt(parties.lender.keyHash)).toEqual([]);
    expect(await tusdAt(parties.exporter.keyHash)).toEqual(["200"]);
    expect(await tusdAt(parties.importer.keyHash)).toEqual([]);

    // bank-sale: listed, cancelled, listed again, released to the buyer by the bank and the holder.
    expect(await datumOf(bankSale)).toMatchObject({
      holder: parties.importer.keyHash,
      status: { kind: "Active" },
    });
    expect(parties.bank.signed).toHaveLength(2);

    // enforce: the lender alone moved the title to its own key, after the wait.
    expect(await datumOf(enforce)).toMatchObject({
      holder: parties.lender.keyHash,
      status: { kind: "Active" },
    });
    const log = made.lines.join("\n");
    expect(log).toContain(
      "this flow waits between Pledge and Enforce until the pledge can be enforced: 4 minutes",
    );
    expect(log).toMatch(
      /Enforce: the pledge can be enforced from 2026-12-10T12:04:00\.000Z; waiting about 4 minute\(s\)/,
    );
    expect(chain.tip - TIP).toBeGreaterThanOrEqual(Number(ENFORCE_AFTER_MS / 1000n));

    // surrender: the token is burned and no output holds the title.
    await expect(findTitleUtxo(reader, surrender ?? "")).rejects.toThrow(ChainStateError);
    expect(parties.carrier.signed).toHaveLength(5 + 1);

    // The fee sponsor signed every step but the Buy, and paid for them.
    expect(parties.feeSponsor.signed).toHaveLength(20);
  });
});

describe("the parties without a role of their own", () => {
  /*
   * TEST VALUE ONLY: a BIP32-Ed25519 root key made here from a constant (96 bytes of 0x07, with
   * the bits a root key must have set and cleared). It is nobody's wallet and holds nothing.
   */
  const bip32Bytes = new Uint8Array(96).fill(0x07);
  bip32Bytes[0] = 0x00;
  bip32Bytes[31] = 0x47;
  const key: WalletKey = { type: "bip32Bytes", bip32Bytes };

  // The first transaction built in a process also sets Mesh up: a limit of its own.
  it(
    "are other accounts of one wallet key: another key each, the same every time",
    { timeout: 60_000 },
    async () => {
      const [importer, exporter, lender] = await Promise.all(
        [0, 1, 2].map((account) => partyFromKey(key, account)),
      );
      const hashes = [importer, exporter, lender].map((party) => party?.keyHash);
      expect(new Set(hashes).size).toBe(3);
      for (const hash of hashes) expect(hash).toMatch(/^[0-9a-f]{56}$/);
      expect((await partyFromKey(key, 1)).keyHash).toBe(exporter?.keyHash);
      expect((await partyFromKey(key, 2)).address).toBe(lender?.address);
      for (const party of [importer, exporter, lender]) expect(party?.address).toMatch(/^addr_test1/);

      // Each signs as itself: its own witness, added beside the ones a transaction already carries.
      const made = world();
      await runSmoke(made.env, { flows: ["issue"], resume: false });
      const issued = made.chain.submitted[0] ?? "";
      let signed = issued;
      for (const party of [exporter, lender]) signed = (await party?.signTx(signed)) ?? "";
      expect(readTransaction(signed).txHash).toBe(readTransaction(issued).txHash);
      const witnessed = readKeyWitnesses(signed).map((witness) => keyHashOf(witness.publicKey));
      expect(witnessed).toHaveLength(4);
      expect(witnessed).toEqual(expect.arrayContaining([exporter?.keyHash, lender?.keyHash]));
      expect(witnessed).not.toContain(importer?.keyHash);
    },
  );
});
