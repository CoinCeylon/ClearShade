import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { beforeAll, describe, expect, it } from "vitest";

import {
  buildBuy,
  buildCancelListing,
  buildConfirmRelease,
  buildDepositBurn,
  buildDepositMint,
  buildEnforce,
  buildIssue,
  buildList,
  buildPledge,
  buildReleasePledge,
  buildSurrender,
  buildTransfer,
  ChainStateError,
  enterpriseKeyAddress,
  findTitleUtxo,
  readTransaction,
  type BuiltDepositTx,
  type BuiltTx,
  type Payer,
  type TitleDatum,
} from "../src/index.js";
import {
  adaUtxo,
  contracts,
  LIFE_CYCLE_LIMIT_MS,
  reserved,
  scene,
  SET_UP_LIMIT_MS,
  settle,
  TUSD,
  warmUpBuilders,
  type Scene,
} from "./chain-fixture.js";
import {
  atomicSwapTerms,
  bankC,
  bankConfirmedTerms,
  blCommitment,
  carrier,
  docCommitment,
  exporter,
  importer,
  lender,
  lenderAmount,
  paymentRef,
  pledge,
  price,
} from "./fixtures.js";

/*
 * Whole life cycles of a title, offline: the flows the demo walks. Every transaction is built by
 * its builder and evaluated by the real validators (Mesh runs them on this machine); it is then
 * applied to the chain in memory, and the next step is built from the outputs it left. Nothing
 * here is prepared by hand between two steps but the chain tip, where a step has to wait.
 *
 * The execution units of each purpose, as measured here, are the table in the package README; the
 * last test holds the two equal.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

/** Thu 17 Dec 2026 00:00:00 UTC, the fixtures' `enforceable_after`, begins this Preprod slot. */
const DUE_SLOT = 86_400 + (1_797_465_600 - 1_655_769_600);

/** What each purpose cost where a life cycle ran it, by the README's row name. */
const measured = new Map<string, { mem: number; steps: number }>();

/** A chain with the registry and the scripts, a fee sponsor, and the importer's wallet. */
function start(): Scene & { importerWallet: () => Payer } {
  const importerAddress = enterpriseKeyAddress(importer);
  const collateral = adaUtxo(importerAddress, 5_000_000n, `${"e0".repeat(31)}09`);
  const made = scene({
    demoMode: true,
    extra: [adaUtxo(importerAddress, 40_000_000n, `${"e0".repeat(31)}01`), collateral],
  });
  return {
    ...made,
    importerWallet: () => ({
      address: importerAddress,
      utxos: reserved(made.chain, importerAddress, collateral),
      collateral,
    }),
  };
}

/**
 * Takes a built transaction as landed: checks that the validators really ran, applies it to the
 * chain, gives the fee sponsor what is now its own to reserve, and notes what it cost.
 */
function land(made: Scene, built: BuiltTx | BuiltDepositTx, row?: string): void {
  expect(built.exUnits.mem).toBeGreaterThan(10_000);
  expect(readTransaction(built.unsignedTx).witnessCount).toBe(0);
  settle(made.chain, built.unsignedTx);
  made.ctx.sponsor.utxos = reserved(made.chain, made.ctx.sponsor.address, made.ctx.sponsor.collateral);
  if (row) measured.set(row, built.exUnits);
}

/** The title as the chain has it now. */
const onChain = async (made: Scene, titleId: string): Promise<TitleDatum> =>
  (await findTitleUtxo({ provider: made.chain, deployment: contracts }, titleId)).datum;

/** Issues a title to the exporter and lands it. */
async function issue(made: Scene, row?: string): Promise<string> {
  const built = await buildIssue(made.ctx, { carrier, holder: exporter, blCommitment, docCommitment });
  land(made, built, row);
  expect(await onChain(made, built.titleId)).toEqual(built.expectedTitleDatum);
  return built.titleId;
}

describe("whole life cycles, each transaction evaluated and built on the one before", () => {
  // Each test here builds and evaluates four to seven transactions, so each has a limit of its own.
  it("Issue, Pledge, ReleasePledge, Transfer", { timeout: LIFE_CYCLE_LIMIT_MS }, async () => {
    const made = start();
    const titleId = await issue(made, "Issue");

    const pledged = await buildPledge(made.ctx, { titleId, pledge });
    land(made, pledged, "Pledge");
    expect((await onChain(made, titleId)).status).toEqual({ kind: "Pledged", pledge });

    // While pledged, the holder cannot move it.
    await expect(buildTransfer(made.ctx, { titleId, newHolder: importer })).rejects.toThrow(
      /the title is Pledged/,
    );

    const released = await buildReleasePledge(made.ctx, { titleId });
    land(made, released, "ReleasePledge");
    expect(await onChain(made, titleId)).toMatchObject({ holder: exporter, status: { kind: "Active" } });

    const transferred = await buildTransfer(made.ctx, { titleId, newHolder: importer });
    land(made, transferred, "Transfer");
    expect(await onChain(made, titleId)).toMatchObject({ holder: importer, status: { kind: "Active" } });
    // Each step spent the title output the step before had made.
    expect(transferred.titleInput).toEqual({ txHash: released.txHash, outputIndex: 0 });
    expect(released.titleInput).toEqual({ txHash: pledged.txHash, outputIndex: 0 });
  });

  it(
    "Issue, Pledge, List, Buy, with the tUSD-D minted before and burned after",
    { timeout: LIFE_CYCLE_LIMIT_MS },
    async () => {
      const made = start();
      const titleId = await issue(made);
      land(made, await buildPledge(made.ctx, { titleId, pledge }));

      const listed = await buildList(made.ctx, { titleId, terms: atomicSwapTerms });
      land(made, listed, "List (pledged, atomic swap)");
      expect((await onChain(made, titleId)).status).toEqual({
        kind: "Listed",
        pledge,
        terms: atomicSwapTerms,
      });

      const minted = await buildDepositMint(made.ctx, {
        bank: bankC,
        recipient: enterpriseKeyAddress(importer),
        amount: price,
      });
      land(made, minted, "tUSD-D mint");

      const bought = await buildBuy(made.ctx, { titleId, payer: made.importerWallet() });
      land(made, bought, "Buy (pledged)");
      expect(await onChain(made, titleId)).toMatchObject({ holder: importer, status: { kind: "Active" } });
      expect(bought.requiredSigners).toEqual([{ keyHash: importer, role: "buyer" }]);

      // The lender's share lies at its one-time address, tagged, and is burned where it lies.
      const lenderShare = { txHash: bought.txHash, outputIndex: 1 };
      const share = made.chain.utxos.find(
        (utxo) =>
          utxo.input.txHash === lenderShare.txHash && utxo.input.outputIndex === lenderShare.outputIndex,
      );
      expect(share?.output.address).toBe(enterpriseKeyAddress(lender));
      expect(share?.output.amount).toContainEqual({ unit: TUSD, quantity: lenderAmount.toString() });
      const burned = await buildDepositBurn(made.ctx, { utxo: lenderShare });
      land(made, burned, "tUSD-D burn in place");
      expect(burned.amount).toBe(lenderAmount);
      // The seller still holds its share; the lender's address holds nothing any more.
      expect(made.chain.utxos.some((utxo) => utxo.output.address === enterpriseKeyAddress(lender))).toBe(
        false,
      );
      expect(
        made.chain.utxos.some(
          (utxo) =>
            utxo.output.address === enterpriseKeyAddress(exporter) &&
            utxo.output.amount.some(
              (asset) => asset.unit === TUSD && asset.quantity === (price - lenderAmount).toString(),
            ),
        ),
      ).toBe(true);
    },
  );

  it("Issue, List, CancelListing, List, ConfirmRelease", { timeout: LIFE_CYCLE_LIMIT_MS }, async () => {
    const made = start();
    const titleId = await issue(made);

    const listed = await buildList(made.ctx, { titleId, terms: bankConfirmedTerms });
    land(made, listed, "List (bank-confirmed)");
    expect((await onChain(made, titleId)).status).toEqual({
      kind: "Listed",
      pledge: null,
      terms: bankConfirmedTerms,
    });

    const cancelled = await buildCancelListing(made.ctx, { titleId, by: "holder" });
    land(made, cancelled, "CancelListing");
    expect(await onChain(made, titleId)).toMatchObject({ holder: exporter, status: { kind: "Active" } });

    land(made, await buildList(made.ctx, { titleId, terms: bankConfirmedTerms }));

    const released = await buildConfirmRelease(made.ctx, { titleId, paymentRef });
    land(made, released, "ConfirmRelease");
    expect(await onChain(made, titleId)).toMatchObject({ holder: importer, status: { kind: "Active" } });
    expect(released.requiredSigners.map((signer) => signer.role)).toEqual(["bank", "holder", "feeSponsor"]);
  });

  it("Issue, Pledge, Enforce", { timeout: LIFE_CYCLE_LIMIT_MS }, async () => {
    const made = start();
    const titleId = await issue(made);
    land(made, await buildPledge(made.ctx, { titleId, pledge }));

    // Not before the pledge's enforceable_after, on the chain's own clock.
    made.chain.tip = DUE_SLOT - 1;
    await expect(buildEnforce(made.ctx, { titleId, newHolder: lender })).rejects.toThrow(
      /the pledge can be enforced from 2026-12-17T00:00:00.000Z/,
    );
    made.chain.tip = DUE_SLOT;
    const enforced = await buildEnforce(made.ctx, { titleId, newHolder: lender });
    land(made, enforced, "Enforce");
    expect(await onChain(made, titleId)).toMatchObject({ holder: lender, status: { kind: "Active" } });
    expect(enforced.requiredSigners.map((signer) => signer.role)).toEqual(["lender", "feeSponsor"]);
  });

  it("Issue, Transfer, Surrender", { timeout: LIFE_CYCLE_LIMIT_MS }, async () => {
    const made = start();
    const titleId = await issue(made);
    land(made, await buildTransfer(made.ctx, { titleId, newHolder: importer }));

    const surrendered = await buildSurrender(made.ctx, { titleId });
    land(made, surrendered, "Surrender");
    expect(surrendered.requiredSigners.map((signer) => signer.role)).toEqual([
      "holder",
      "carrier",
      "feeSponsor",
    ]);
    // The title is gone: no output anywhere holds its token.
    await expect(onChain(made, titleId)).rejects.toThrow(ChainStateError);
    expect(
      made.chain.utxos.some((utxo) =>
        utxo.output.amount.some((asset) => asset.unit === surrendered.titleUnit),
      ),
    ).toBe(false);
  });
});

describe("the execution units in the package README", () => {
  /** Mesh's built-in limits for one transaction, which the measurements are shares of. */
  const LIMIT = { mem: 16_500_000, steps: 10_000_000_000 };

  it("are the ones measured in the life cycles above", () => {
    const readme = readFileSync(fileURLToPath(new URL("../README.md", import.meta.url)), "utf8");
    const rows = [
      ...readme.matchAll(/^\| ([^|]+?) \| ([\d,]+) \| ([\d,]+) \| ([\d.]+) % \| ([\d.]+) % \|$/gm),
    ].map((match) => ({
      purpose: match[1] ?? "",
      mem: Number((match[2] ?? "").replaceAll(",", "")),
      steps: Number((match[3] ?? "").replaceAll(",", "")),
      memShare: match[4] ?? "",
      stepsShare: match[5] ?? "",
    }));
    const expected = [...measured].map(([purpose, units]) => ({
      purpose,
      mem: units.mem,
      steps: units.steps,
      memShare: ((units.mem / LIMIT.mem) * 100).toFixed(2),
      stepsShare: ((units.steps / LIMIT.steps) * 100).toFixed(2),
    }));
    expect(expected).toHaveLength(13);
    expect(rows).toEqual(expected);
  });

  it("stay far below what one transaction may use", () => {
    for (const [purpose, units] of measured) {
      expect(units.mem, purpose).toBeLessThan(LIMIT.mem / 10);
      expect(units.steps, purpose).toBeLessThan(LIMIT.steps / 10);
    }
  });
});
