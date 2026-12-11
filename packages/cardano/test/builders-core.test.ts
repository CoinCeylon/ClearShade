import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { resolveTxHash, type IEvaluator, type UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  buildIssue,
  buildPledge,
  buildTransfer,
  BuiltTxCheckError,
  ChainStateError,
  encodeTitleAction,
  encodeTitleDatum,
  encodeTitleMint,
  enterpriseKeyAddress,
  InvalidStateError,
  readTransaction,
  ScriptEvaluationError,
  TITLE_LOVELACE,
  titleAssetName,
  toCbor,
  type BuiltTx,
  type InvalidStateCode,
  type OutputReference,
  type TitleDatum,
} from "../src/index.js";
import {
  adaUtxo,
  contracts,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  strangerKey,
  TIP,
  TITLE_ID,
  TITLE_REF,
  titleReferenceUtxo,
  titleUtxo,
  warmUpBuilders,
} from "./chain-fixture.js";
import {
  blCommitment,
  carrier,
  docCommitment,
  exporter,
  importer,
  lender,
  pledge,
  seed as goldenSeed,
  titleActive,
  titleListedSwapUnpledged,
  titlePledged,
} from "./fixtures.js";

/*
 * Issue, Transfer and Pledge, built against a chain in memory and evaluated by the real title
 * validator (Mesh runs the compiled script on this machine). A test that expects a transaction
 * therefore also shows that the validator accepts it; a test that expects a
 * `ScriptEvaluationError` shows the validator refusing.
 */

const refOf = (utxo: UTxO): OutputReference => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

async function refusal(run: () => Promise<unknown>): Promise<InvalidStateError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidStateError);
    return error as InvalidStateError;
  }
  throw new Error("the builder built a transaction");
}

/** What every built transaction has, whatever it is for. */
function expectUnsigned(built: BuiltTx) {
  const view = readTransaction(built.unsignedTx);
  expect(view.witnessCount).toBe(0);
  expect(built.txHash).toBe(resolveTxHash(built.unsignedTx));
  expect(built.txHash).toBe(view.txHash);
  expect(built.fee).toBe(view.fee);
  expect(view.fee).toBeGreaterThan(150_000n);
  expect(view.fee).toBeLessThan(1_000_000n);
  expect(view.hasOtherParts).toBe(false);
  expect(view.validFromSlot).toBe(built.validity.fromSlot);
  expect(view.validToSlot).toBe(built.validity.toSlot);
  // No output anywhere carries a reference script, and the collateral that may be taken is stated.
  expect(view.outputs.some((output) => output.hasReferenceScript)).toBe(false);
  expect(view.totalCollateral).not.toBeNull();
  return view;
}

describe("Issue", () => {
  const request = { carrier, holder: exporter, blCommitment, docCommitment };

  it("mints one title into the title script's enterprise address", async () => {
    const { ctx, chain, sponsorUtxos, sponsorCollateral } = scene();
    const built = await buildIssue(ctx, request);
    const view = expectUnsigned(built);
    const [seedUtxo] = sponsorUtxos;
    if (!seedUtxo) throw new Error("no seed");
    const seed = refOf(seedUtxo);

    expect(built.purpose).toBe("issue");
    expect(built.titleId).toBe(titleAssetName(seed));
    expect(built.titleUnit).toBe(`${contracts.title.policyId}${built.titleId}`);
    expect(built.titleInput).toBeNull();
    const datum: TitleDatum = {
      version: 1n,
      carrier,
      blCommitment,
      docCommitment,
      holder: exporter,
      status: { kind: "Active" },
    };
    expect(built.expectedTitleDatum).toEqual(datum);

    // The seed is spent, and nothing but outputs reserved by the fee sponsor.
    expect(view.inputs).toContainEqual(seed);
    for (const input of view.inputs) expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    // The title script and the registry are read, not spent.
    expect(view.referenceInputs).toHaveLength(2);
    expect(view.referenceInputs).toEqual(
      expect.arrayContaining([refOf(titleReferenceUtxo), { txHash: "b2".repeat(31) + "00", outputIndex: 0 }]),
    );
    expect(view.mint).toEqual({ [built.titleUnit]: 1n });

    const [titleOutput, change, ...more] = view.outputs;
    expect(more).toEqual([]);
    expect(titleOutput).toEqual({
      address: contracts.title.address,
      lovelace: TITLE_LOVELACE,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(datum)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    // An enterprise script address on a test network: header byte 0x70.
    expect(contracts.title.address).toMatch(/^addr_test1w[02-9ac-hj-np-z]{52}$/);
    expect(change?.address).toBe(ctx.sponsor.address);
    expect(change?.assets).toEqual({});

    expect(view.requiredSigners).toEqual([carrier]);
    expect(built.requiredSigners).toEqual([
      { keyHash: carrier, role: "carrier" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(built.validity).toEqual({
      fromSlot: TIP,
      toSlot: TIP + 1800,
      fromMs: 1_796_904_000_000n,
      toMs: 1_796_905_800_000n,
    });
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]?.tag).toBe("mint");
    expect(view.redeemers[0]?.data).toBe(toCbor(encodeTitleMint({ kind: "Issue", seed })));
    // The units are those the validator used, not a default budget.
    expect(built.exUnits).toEqual(view.redeemers[0]?.exUnits);
    expect(built.exUnits.mem).toBeGreaterThan(100_000);
    expect(built.exUnits.mem).toBeLessThan(1_000_000);
    expect(built.exUnits.steps).toBeLessThan(500_000_000);
    // The tip was read from the chain.
    expect(chain.calls).toContain("tipSlot");
  });

  it("names the title by the golden vector when the seed is the golden seed", async () => {
    const goldenAk = readFileSync(
      fileURLToPath(new URL("../../../contracts/cardano/lib/clearshade/golden.ak", import.meta.url)),
      "utf8",
    );
    const golden = /const golden_title_asset_name: ByteArray =\s*#"([0-9a-f]{64})"/.exec(goldenAk)?.[1];
    expect(golden).toBeDefined();

    const { ctx } = scene();
    const first = adaUtxo(ctx.sponsor.address, 30_000_000n, goldenSeed.txHash);
    expect(refOf(first)).toEqual(goldenSeed);
    ctx.sponsor.utxos = [first, ...ctx.sponsor.utxos];
    const built = await buildIssue(ctx, request);
    expect(built.titleId).toBe(golden);
    expect(readTransaction(built.unsignedTx).mint).toEqual({ [`${contracts.title.policyId}${golden}`]: 1n });
  });

  it.each<[string, Partial<typeof request>, InvalidStateCode, RegExp]>([
    ["a holder of 27 bytes", { holder: "e1".repeat(27) }, "bad-input", /the holder must be 28 bytes.*not 27/],
    ["a holder of 32 bytes", { holder: "e1".repeat(32) }, "bad-input", /the holder must be 28 bytes/],
    ["a holder in upper case", { holder: "E1".repeat(28) }, "bad-input", /the holder must be 28 bytes/],
    ["a carrier of 29 bytes", { carrier: "ca".repeat(29) }, "bad-input", /the carrier must be 28 bytes/],
    [
      "a bill-number commitment of 31 bytes",
      { blCommitment: "b1".repeat(31) },
      "bad-input",
      /commitment must be 32 bytes/,
    ],
    [
      "a document commitment of 33 bytes",
      { docCommitment: "d0".repeat(33) },
      "bad-input",
      /commitment must be 32 bytes/,
    ],
    [
      "a carrier that is not in the registry",
      { carrier: strangerKey },
      "not-in-registry",
      /not a carrier in the registry/,
    ],
    ["a bank as carrier", { carrier: lender }, "not-in-registry", /not a carrier in the registry/],
  ])("refuses %s", async (_, change, code, message) => {
    const { ctx } = scene();
    const error = await refusal(() => buildIssue(ctx, { ...request, ...change }));
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("issue");
    expect(error.message).toMatch(message);
  });

  it("refuses when no output is reserved, or the collateral is not ADA only", async () => {
    const empty = scene();
    empty.ctx.sponsor.utxos = [];
    expect((await refusal(() => buildIssue(empty.ctx, request))).code).toBe("bad-funds");

    const tokens = scene();
    tokens.ctx.sponsor.collateral = {
      ...tokens.sponsorCollateral,
      output: {
        ...tokens.sponsorCollateral.output,
        amount: [...tokens.sponsorCollateral.output.amount, { unit: `${"ab".repeat(28)}01`, quantity: "1" }],
      },
    };
    const error = await refusal(() => buildIssue(tokens.ctx, request));
    expect(error.code).toBe("bad-funds");
    expect(error.message).toMatch(/collateral must be one output holding only ADA/);
  });

  it("stops when the registry is not on the chain", async () => {
    const { ctx } = scene({ registry: null });
    await expect(buildIssue(ctx, request)).rejects.toThrow(ChainStateError);
    await expect(buildIssue(ctx, request)).rejects.toThrow(/the registry is not on the chain/);
  });
});

describe("Transfer", () => {
  it("moves an Active title to the new holder, at the same address with the same ADA", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ title: titleUtxo(titleActive) });
    const built = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
    const view = expectUnsigned(built);
    const next: TitleDatum = { ...titleActive, holder: importer };

    expect(built.purpose).toBe("transfer");
    expect(built.titleId).toBe(TITLE_ID);
    expect(built.titleInput).toEqual(TITLE_REF);
    expect(built.expectedTitleDatum).toEqual(next);

    expect(view.inputs).toContainEqual(TITLE_REF);
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});

    const [titleOutput, change, ...more] = view.outputs;
    expect(more).toEqual([]);
    expect(titleOutput).toEqual({
      address: contracts.title.address,
      lovelace: TITLE_LOVELACE,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(next)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(change?.address).toBe(ctx.sponsor.address);

    expect(view.requiredSigners).toEqual([exporter]);
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "Transfer", newHolder: importer })),
    });
    expect(built.exUnits.mem).toBeGreaterThan(100_000);
  });

  it("keeps every lovelace of a title that holds more than the usual amount", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive, { lovelace: 7_500_000n }) });
    const built = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
    expect(readTransaction(built.unsignedTx).outputs[0]?.lovelace).toBe(7_500_000n);
  });

  it("points the redeemer at the title input's place among the inputs in the ledger's order", async () => {
    // The ledger sorts inputs by transaction hash, then index, and a redeemer names its input by
    // that place. A signer that works the place out for itself (custody) must find the same one.
    for (const [txHash, place] of [
      ["00".repeat(32), 0],
      ["ff".repeat(32), 1],
    ] as const) {
      const ref = { txHash, outputIndex: 0 };
      const { ctx } = scene({ title: titleUtxo(titleActive, { ref }) });
      const built = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
      const view = readTransaction(built.unsignedTx);
      expect(view.inputs).toHaveLength(2);
      expect(view.inputs[place]).toEqual(ref);
      expect(view.redeemers.map(({ tag, index }) => ({ tag, index }))).toEqual([
        { tag: "spend", index: place },
      ]);
    }
  });

  it("uses the validity window the context gives", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    ctx.validityWindows = { transfer: 5 * 60_000 };
    const built = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
    expect(built.validity.toSlot - built.validity.fromSlot).toBe(300);
  });

  it.each<[string, TitleDatum, string, InvalidStateCode, RegExp]>([
    ["a pledged title", titlePledged, importer, "wrong-status", /the title is Pledged: only an Active title/],
    ["a listed title", titleListedSwapUnpledged, lender, "wrong-status", /the title is Listed/],
    ["the holder as new holder", titleActive, exporter, "same-party", /already holds the title/],
    [
      "a new holder of 27 bytes",
      titleActive,
      "1e".repeat(27),
      "bad-input",
      /the new holder must be 28 bytes.*not 27/,
    ],
    [
      "a new holder of 29 bytes",
      titleActive,
      "1e".repeat(29),
      "bad-input",
      /the new holder must be 28 bytes/,
    ],
    ["an empty new holder", titleActive, "", "bad-input", /the new holder must be 28 bytes/],
  ])("refuses %s before anything is built", async (_, datum, newHolder, code, message) => {
    const { ctx, chain } = scene({ title: titleUtxo(datum) });
    const error = await refusal(() => buildTransfer(ctx, { titleId: TITLE_ID, newHolder }));
    expect(error.code).toBe(code);
    expect(error.message).toMatch(message);
    // Nothing was evaluated: the protocol parameters were never read.
    expect(chain.calls).not.toContain("fetchProtocolParameters");
  });

  it("refuses a new holder that is not 28 bytes even when the state checks are left out", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    const error = await refusal(() =>
      buildTransfer(ctx, { titleId: TITLE_ID, newHolder: "1e".repeat(20) }, { skipStateChecks: true }),
    );
    expect(error.code).toBe("bad-input");
  });

  it("pledged_transfer_rejected_by_evaluation: the validator refuses what the checks would have", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged) });
    let caught: unknown;
    try {
      await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer }, { skipStateChecks: true });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ScriptEvaluationError);
    const error = caught as ScriptEvaluationError;
    expect(error.purpose).toBe("transfer");
    expect(error.redeemer).toEqual({ tag: "spend", index: 0 });
    expect(error.evaluatorMessage).toMatch(/script evaluation failed/);
    expect(error.message).toMatch(/^transfer: script evaluation failed at spend\[0\]/);
  });

  it("the validator also refuses a transfer to the holder itself", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    await expect(
      buildTransfer(ctx, { titleId: TITLE_ID, newHolder: exporter }, { skipStateChecks: true }),
    ).rejects.toThrow(ScriptEvaluationError);
  });

  it("stops when the title is not on the chain, or the ID is not a title ID", async () => {
    const { ctx } = scene();
    await expect(buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer })).rejects.toThrow(
      ChainStateError,
    );
    await expect(buildTransfer(ctx, { titleId: "abc", newHolder: importer })).rejects.toThrow(
      /a title ID is 64 hexadecimal characters/,
    );
  });

  it("turns an evaluator's refusal into a ScriptEvaluationError and returns nothing", async () => {
    const evaluator: IEvaluator = {
      evaluateTx: () => Promise.reject(new Error("the node says no: Spend[0] failed")),
    };
    const { ctx } = scene({ title: titleUtxo(titleActive), evaluator });
    let caught: unknown;
    try {
      await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ScriptEvaluationError);
    expect((caught as ScriptEvaluationError).evaluatorMessage).toMatch(/the node says no/);
    expect((caught as ScriptEvaluationError).redeemer).toEqual({ tag: "spend", index: 0 });
  });

  describe("the units a transaction may use", () => {
    const evaluator: IEvaluator = {
      evaluateTx: () =>
        Promise.resolve([{ index: 0, tag: "SPEND", budget: { mem: 900_000, steps: 300_000_000 } }]),
    };

    it("refuses a transaction whose scripts need more than a transaction may use", async () => {
      const { ctx, chain } = scene({ title: titleUtxo(titleActive), evaluator });
      chain.parameters = { ...chain.parameters, maxTxExMem: "800000" };
      let caught: unknown;
      try {
        await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ScriptEvaluationError);
      expect((caught as Error).message).toMatch(/the scripts need 900000 memory .* more than the 800000/);
    });

    it("accepts the same units when they are exactly the limit", async () => {
      const { ctx, chain } = scene({ title: titleUtxo(titleActive), evaluator });
      chain.parameters = { ...chain.parameters, maxTxExMem: "900000" };
      const built = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
      expect(built.exUnits).toEqual({ mem: 900_000, steps: 300_000_000 });
    });
  });

  it("does not return a transaction that fails the check on what was built", async () => {
    // A fee sponsor whose change address is the title script's: the change would be a second
    // output at the title script. The evaluator here answers without running the script, so only
    // the builder's own check stands between this transaction and a signer.
    const evaluator: IEvaluator = {
      evaluateTx: () =>
        Promise.resolve([{ index: 0, tag: "SPEND", budget: { mem: 400_000, steps: 150_000_000 } }]),
    };
    const { ctx } = scene({ title: titleUtxo(titleActive), evaluator });
    ctx.sponsor.address = contracts.title.address;
    await expect(buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer })).rejects.toThrow(
      BuiltTxCheckError,
    );
    await expect(buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer })).rejects.toThrow(
      /more than one output goes to the title script/,
    );
  });

  it("needs an evaluator on a devnet, whose slot clock Mesh's own evaluator does not know", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    await expect(
      buildTransfer({ ...ctx, network: "devnet" }, { titleId: TITLE_ID, newHolder: importer }),
    ).rejects.toThrow(/a devnet build needs ctx\.evaluator/);
  });
});

describe("Pledge", () => {
  const request = { titleId: TITLE_ID, pledge };

  it("locks an Active title to the lender's key for exactly 600 slots from the tip", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ title: titleUtxo(titleActive) });
    const built = await buildPledge(ctx, request);
    const view = expectUnsigned(built);
    const next: TitleDatum = { ...titleActive, status: { kind: "Pledged", pledge } };

    expect(built.purpose).toBe("pledge");
    expect(built.expectedTitleDatum).toEqual(next);
    expect(built.validity).toEqual({
      fromSlot: TIP,
      toSlot: TIP + 600,
      fromMs: 1_796_904_000_000n,
      toMs: 1_796_904_600_000n,
    });
    expect(view.validFromSlot).toBe(TIP);
    expect(view.validToSlot).toBe(TIP + 600);

    expect(view.outputs[0]).toEqual({
      address: contracts.title.address,
      lovelace: TITLE_LOVELACE,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(next)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(view.requiredSigners).toHaveLength(2);
    expect(view.requiredSigners).toEqual(expect.arrayContaining([exporter, lender]));
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(view.redeemers[0]?.data).toBe(toCbor(encodeTitleAction({ kind: "Pledge", pledge })));

    // The lender contributes nothing: every input but the title is the fee sponsor's, the
    // collateral is the fee sponsor's, and nothing is paid to or from the lender's key.
    const others = view.inputs.filter((input) => input.txHash !== TITLE_REF.txHash);
    expect(others.length).toBeGreaterThan(0);
    for (const input of others) expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    expect(view.collateralReturn?.address).toBe(ctx.sponsor.address);
    const lenderAddress = enterpriseKeyAddress(lender);
    expect(view.outputs.map((output) => output.address)).not.toContain(lenderAddress);
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
  });

  it("is valid for ten minutes whatever window the context asks for", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive) });
    ctx.validityWindows = { pledge: 3_600_000, transfer: 3_600_000 } as typeof ctx.validityWindows;
    const built = await buildPledge(ctx, request);
    expect(built.validity.toSlot - built.validity.fromSlot).toBe(600);
  });

  it("starts at the tip the chain reports, not at a clock", async () => {
    const { ctx, chain } = scene({ title: titleUtxo(titleActive) });
    chain.tip = TIP + 12_345;
    const built = await buildPledge(ctx, request);
    expect(built.validity.fromSlot).toBe(TIP + 12_345);
    expect(built.validity.toSlot).toBe(TIP + 12_345 + 600);
  });

  it.each<[string, TitleDatum, Partial<typeof pledge>, InvalidStateCode, RegExp]>([
    [
      "a pledged title",
      titlePledged,
      {},
      "wrong-status",
      /the title is Pledged: only an Active title can be pledged/,
    ],
    ["a listed title", titleListedSwapUnpledged, {}, "wrong-status", /the title is Listed/],
    ["the holder as lender", titleActive, { lender: exporter }, "same-party", /the lender is the holder/],
    [
      "a lender of 27 bytes",
      titleActive,
      { lender: "1d".repeat(27) },
      "bad-input",
      /the lender must be 28 bytes/,
    ],
    [
      "a claim commitment of 31 bytes",
      titleActive,
      { claimCommitment: "c1".repeat(31) },
      "bad-input",
      /the claim commitment must be 32 bytes/,
    ],
    [
      "a report hash of 28 bytes",
      titleActive,
      { reportHash: "4e".repeat(28) },
      "bad-input",
      /the report hash must be 32 bytes/,
    ],
    [
      "a time given as a number",
      titleActive,
      { enforceableAfter: 1_797_465_600_000 as unknown as bigint },
      "bad-input",
      /enforceableAfter must be a bigint/,
    ],
  ])("refuses %s", async (_, datum, change, code, message) => {
    const { ctx } = scene({ title: titleUtxo(datum) });
    const error = await refusal(() =>
      buildPledge(ctx, { titleId: TITLE_ID, pledge: { ...pledge, ...change } }),
    );
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("pledge");
    expect(error.message).toMatch(message);
  });
});
