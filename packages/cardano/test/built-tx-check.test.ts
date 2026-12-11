import { getUtxoMinLovelace } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  BlueprintError,
  BuiltTxCheckError,
  buildTransfer,
  checkBuilt,
  deployedContracts,
  encodeTitleDatum,
  enterpriseKeyAddress,
  loadDeployment,
  readTransaction,
  TITLE_LOVELACE,
  toCbor,
  type Expected,
  type TitleDatum,
  type TxView,
} from "../src/index.js";
import {
  blueprint,
  contracts,
  deployment,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  strangerKey,
  TITLE_ID,
  TITLE_REF,
  titleReferenceUtxo,
  titleUtxo,
} from "./chain-fixture.js";
import { exporter, importer, titleActive, titleListedBankConfirmed } from "./fixtures.js";

/*
 * The check every builder runs on its own result before returning it. A real Transfer is built
 * once, in the set-up; each test then alters one thing in a copy of what was read from its bytes
 * and expects the check to refuse. These are the validator's rules for a title output, held on
 * the transaction itself.
 */

const next: TitleDatum = { ...titleActive, holder: importer };

type TransferExpected = Expected & { titleOutput: NonNullable<Expected["titleOutput"]> };

let builtOnce: { view: TxView; expected: TransferExpected } | undefined;

// The one build this file needs, and with it the builder's one-time cost: see SET_UP_LIMIT_MS.
beforeAll(async () => {
  const { ctx } = scene({ title: titleUtxo(titleActive) });
  const tx = await buildTransfer(ctx, { titleId: TITLE_ID, newHolder: importer });
  builtOnce = {
    view: readTransaction(tx.unsignedTx),
    expected: {
      purpose: "transfer",
      funding: { address: ctx.sponsor.address, utxos: ctx.sponsor.utxos, collateral: ctx.sponsor.collateral },
      validity: tx.validity,
      signers: [{ keyHash: exporter, role: "holder" }],
      titleAddress: contracts.title.address,
      titleInput: { ref: TITLE_REF, address: contracts.title.address, lovelace: TITLE_LOVELACE },
      titleOutput: {
        address: contracts.title.address,
        unit: tx.titleUnit,
        minLovelace: TITLE_LOVELACE,
        datumCbor: toCbor(encodeTitleDatum(next)),
      },
      mint: {},
      referenceInputs: [titleReferenceUtxo.input],
      payments: [],
    },
  };
}, SET_UP_LIMIT_MS);

/** A copy of the built transaction and of what is expected of it, for one test to alter. */
function built(): { view: TxView; expected: TransferExpected } {
  if (!builtOnce) throw new Error("the set-up did not build the transaction");
  return structuredClone(builtOnce);
}

const stranger = enterpriseKeyAddress(strangerKey);

describe("checkBuilt", () => {
  it("passes the transaction a builder built", () => {
    const { view, expected } = built();
    expect(() => checkBuilt(view, expected)).not.toThrow();
  });

  it.each<[string, (view: TxView, expected: TransferExpected) => void, RegExp]>([
    [
      "an input that is neither the title nor reserved",
      (view) => view.inputs.push({ txHash: "99".repeat(32), outputIndex: 0 }),
      /it spends 9999.*#0, which is neither the title nor an output reserved for it/,
    ],
    [
      "a title that is not spent",
      (view) => (view.inputs = view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash)),
      /it does not spend the title/,
    ],
    [
      "another collateral",
      (view) => (view.collateral = [{ txHash: "99".repeat(32), outputIndex: 0 }]),
      /its collateral is not the one given/,
    ],
    ["no collateral", (view) => (view.collateral = []), /its collateral is not the one given/],
    [
      "no stated total collateral",
      (view) => (view.totalCollateral = null),
      /does not state how much collateral/,
    ],
    [
      "collateral change that goes to someone else",
      (view) => view.collateralReturn && (view.collateralReturn.address = stranger),
      /collateral change does not go back to the payer/,
    ],
    [
      "a title output at another address than the input's",
      (_, expected) => (expected.titleOutput.address = stranger),
      /would not go back to exactly the address it is spent from/,
    ],
    [
      "a first output that is not the title's",
      (view) => view.outputs.reverse(),
      /its first output is not the title's/,
    ],
    [
      "a second output to the title script",
      (view) => view.outputs.push({ ...(view.outputs[0] as TxView["outputs"][number]) }),
      /more than one output goes to the title script/,
    ],
    [
      "a junk token beside the title",
      (view) => view.outputs[0] && (view.outputs[0].assets[`${"ab".repeat(28)}01`] = 1n),
      /does not hold exactly the title token/,
    ],
    [
      "two of the title token",
      (view, expected) => view.outputs[0] && (view.outputs[0].assets[expected.titleOutput.unit] = 2n),
      /does not hold exactly the title token/,
    ],
    [
      "no title token",
      (view) => view.outputs[0] && (view.outputs[0].assets = {}),
      /does not hold exactly the title token/,
    ],
    [
      "one lovelace less on the title",
      (view) => view.outputs[0] && (view.outputs[0].lovelace = TITLE_LOVELACE - 1n),
      /holds 2999999 lovelace, less than the 3000000 it must keep/,
    ],
    [
      "another datum",
      (view) => view.outputs[0] && (view.outputs[0].inlineDatum = toCbor(encodeTitleDatum(titleActive))),
      /inline datum is not the expected one/,
    ],
    [
      "no inline datum",
      (view) => view.outputs[0] && (view.outputs[0].inlineDatum = null),
      /inline datum is not the expected one/,
    ],
    [
      "a reference script on the title output",
      (view) => view.outputs[0] && (view.outputs[0].hasReferenceScript = true),
      /the title output carries a reference script/,
    ],
    [
      "a reference script on the change",
      (view) => view.outputs[1] && (view.outputs[1].hasReferenceScript = true),
      /an output carries a reference script/,
    ],
    [
      "an output to an address nobody asked for",
      (view) => view.outputs.push({ ...(view.outputs[1] as TxView["outputs"][number]), address: stranger }),
      /an output goes to addr_test1.*, which nobody asked for/,
    ],
    [
      "a mint",
      (view, expected) => (view.mint[expected.titleOutput.unit] = 1n),
      /does not mint exactly what was meant/,
    ],
    [
      "a burn",
      (view, expected) => (view.mint[expected.titleOutput.unit] = -1n),
      /does not mint exactly what was meant/,
    ],
    [
      "a certificate or a withdrawal",
      (view) => (view.hasOtherParts = true),
      /a certificate, a withdrawal, a vote or a donation/,
    ],
    [
      "a missing reference input",
      (view) => (view.referenceInputs = []),
      /reference inputs are not the expected ones/,
    ],
    [
      "an extra reference input",
      (view) => view.referenceInputs.push({ txHash: "99".repeat(32), outputIndex: 0 }),
      /reference inputs are not the expected ones/,
    ],
    [
      "a later end of validity",
      (view) => (view.validToSlot = (view.validToSlot ?? 0) + 1),
      /validity range is not the one worked out/,
    ],
    [
      "an earlier start of validity",
      (view) => (view.validFromSlot = (view.validFromSlot ?? 0) - 1),
      /validity range is not the one worked out/,
    ],
    ["no end of validity", (view) => (view.validToSlot = null), /validity range is not the one worked out/],
    [
      "a missing required signer",
      (view) => (view.requiredSigners = []),
      /required signers are not the expected ones/,
    ],
    [
      "another required signer",
      (view) => (view.requiredSigners = [sponsorKey]),
      /required signers are not the expected ones/,
    ],
    [
      "an extra required signer",
      (view) => view.requiredSigners.push(sponsorKey),
      /required signers are not the expected ones/,
    ],
    ["a witness", (view) => (view.witnessCount = 1), /it already carries a witness/],
    [
      "a transaction marked invalid",
      (view) => (view.isValid = false),
      /it is marked invalid, which would let the node take the collateral/,
    ],
    [
      "a title spent from another address than the title script's",
      (_, expected) => expected.titleInput && (expected.titleInput.address = stranger),
      /the title it spends is not at the title script's address/,
    ],
  ])("refuses %s", (_, alter, message) => {
    const { view, expected } = built();
    alter(view, expected);
    expect(() => checkBuilt(view, expected)).toThrow(BuiltTxCheckError);
    expect(() => checkBuilt(view, expected)).toThrow(message);
  });

  it("refuses an Issue that does not spend the seed its title is named after", () => {
    const { view, expected } = built();
    const [reserved] = expected.funding.utxos;
    if (!reserved) throw new Error("nothing is reserved");
    const seed = { txHash: reserved.input.txHash, outputIndex: reserved.input.outputIndex };
    // The Transfer spends this reserved output, so naming it as the seed passes.
    expect(view.inputs).toContainEqual(seed);
    expect(() => checkBuilt(view, { ...expected, seed })).not.toThrow();
    view.inputs = view.inputs.filter((input) => input.txHash !== seed.txHash);
    expect(() => checkBuilt(view, { ...expected, seed })).toThrow(
      /does not spend the seed the title is named after/,
    );
  });

  it("refuses a payment that is missing, short, untagged or to another address", () => {
    const { view, expected } = built();
    const unit = `${contracts.deposit.policyId}${contracts.deposit.assetName}`;
    const payment = { address: stranger, unit, quantity: 500n, datumCbor: "d87980" };
    expected.payments = [payment];
    expect(() => checkBuilt(view, expected)).toThrow(
      /the payment to addr_test1.* is not the output it should be/,
    );

    const change = view.outputs[1] as TxView["outputs"][number];
    const paid = { ...change, address: stranger, assets: { [unit]: 500n }, inlineDatum: "d87980" };
    view.outputs = [view.outputs[0] as TxView["outputs"][number], paid, change];
    expect(() => checkBuilt(view, expected)).not.toThrow();

    for (const wrong of [
      { ...paid, assets: { [unit]: 499n } },
      { ...paid, assets: { [unit]: 501n } },
      { ...paid, inlineDatum: null },
      { ...paid, inlineDatum: "d87a80" },
      { ...paid, address: enterpriseKeyAddress(importer) },
      { ...paid, assets: { [unit]: 500n, [`${"ab".repeat(28)}01`]: 1n } },
    ]) {
      view.outputs = [view.outputs[0] as TxView["outputs"][number], wrong, change];
      expect(() => checkBuilt(view, expected)).toThrow(BuiltTxCheckError);
    }
  });
});

describe("checkBuilt, for a transaction that makes no title output", () => {
  /** The built Transfer with its title output taken away: what a Surrender or a burn looks like. */
  function withoutTitleOutput(): { view: TxView; expected: Expected } {
    const { view, expected } = built();
    view.outputs = view.outputs.slice(1);
    return { view, expected: { ...expected, titleOutput: null } };
  }

  it("passes when no output goes to the title script", () => {
    const { view, expected } = withoutTitleOutput();
    expect(() => checkBuilt(view, expected)).not.toThrow();
  });

  it("refuses any output to the title script, with or without the token", () => {
    const { view, expected } = built();
    // The title output is still there, and none was meant.
    expect(() => checkBuilt(view, { ...expected, titleOutput: null })).toThrow(
      /an output goes to the title script/,
    );
    const bare = withoutTitleOutput();
    bare.view.outputs.push({
      ...(bare.view.outputs[0] as TxView["outputs"][number]),
      address: contracts.title.address,
    });
    expect(() => checkBuilt(bare.view, bare.expected)).toThrow(/an output goes to the title script/);
  });

  it("refuses a burn that does not spend the output whose tUSD-D it burns, and lets it spend that output", () => {
    const { view, expected } = withoutTitleOutput();
    const burnInput = { txHash: "d4".repeat(32), outputIndex: 1 };
    expect(() => checkBuilt(view, { ...expected, burnInput })).toThrow(
      /it does not spend the output whose tUSD-D it burns/,
    );
    view.inputs.push(burnInput);
    expect(() => checkBuilt(view, { ...expected, burnInput })).not.toThrow();
    // Without being named, the same input is one nobody reserved.
    expect(() => checkBuilt(view, expected)).toThrow(/neither the title nor an output reserved for it/);
  });

  it("refuses a payment that should carry no datum and carries one", () => {
    const { view, expected } = withoutTitleOutput();
    const unit = `${contracts.deposit.policyId}${contracts.deposit.assetName}`;
    const change = view.outputs[0] as TxView["outputs"][number];
    const paid = { ...change, address: stranger, assets: { [unit]: 500n }, inlineDatum: null };
    const wanted = { ...expected, payments: [{ address: stranger, unit, quantity: 500n, datumCbor: null }] };
    view.outputs = [paid, change];
    expect(() => checkBuilt(view, wanted)).not.toThrow();
    view.outputs = [{ ...paid, inlineDatum: "d87980" }, change];
    expect(() => checkBuilt(view, wanted)).toThrow(BuiltTxCheckError);
    view.outputs = [{ ...paid, hasDatumHash: true }, change];
    expect(() => checkBuilt(view, wanted)).toThrow(BuiltTxCheckError);
  });
});

describe("the ADA locked with a title", () => {
  it("covers the minimum for the largest datum", () => {
    const largest = toCbor(encodeTitleDatum(titleListedBankConfirmed));
    const minimum = getUtxoMinLovelace(
      {
        address: contracts.title.address,
        amount: [
          { unit: "lovelace", quantity: TITLE_LOVELACE.toString() },
          { unit: `${contracts.title.policyId}${TITLE_ID}`, quantity: "1" },
        ],
        plutusData: largest,
      },
      4310,
    );
    // About 2.75 ADA at Preprod's 4,310 lovelace per byte: 3 ADA covers it by about a quarter
    // of an ADA, which is some 58 bytes. Not much: a larger datum or a dearer byte would need more.
    expect(minimum).toBeGreaterThan(2_500_000n);
    expect(minimum).toBeLessThan(TITLE_LOVELACE);
    expect(TITLE_LOVELACE - minimum).toBeGreaterThanOrEqual(200_000n);
    expect(TITLE_LOVELACE).toBe(3_000_000n);
  });
});

describe("deployedContracts", () => {
  it("gives the hashes and addresses worked out from plutus.json, and the title's reference script", () => {
    expect(contracts.title.policyId).toBe(deployment.title?.policyId);
    expect(contracts.title.address).toBe(deployment.title?.address);
    expect(contracts.title.referenceScript).toEqual(titleReferenceUtxo.input);
    expect(contracts.title.scriptSize).toBeGreaterThan(3000);
    expect(contracts.registry.policyId).toBe(deployment.registry?.policyId);
    expect(contracts.registry.address).toBe(deployment.registry?.address);
    expect(contracts.deposit).toMatchObject({
      policyId: deployment.deposit?.policyId,
      assetName: "745553442d44",
    });
    expect(contracts.deposit.referenceScript).toEqual(deployment.deposit?.referenceScript);
    expect(contracts.deposit.scriptSize).toBeGreaterThan(700);
    expect(contracts.network).toBe("preprod");
  });

  it("says that title is not deployed on Preprod, as long as the committed file records none", () => {
    const preprod = loadDeployment("preprod");
    if (preprod.title !== null) return;
    expect(() => deployedContracts(blueprint, preprod)).toThrow(BlueprintError);
    expect(() => deployedContracts(blueprint, preprod)).toThrow(/title is not deployed on preprod yet/);
  });

  it("refuses a file with a validator missing, or without the title's reference script", () => {
    expect(() => deployedContracts(blueprint, { ...deployment, title: null })).toThrow(
      /title is not deployed/,
    );
    expect(() => deployedContracts(blueprint, { ...deployment, deposit: null, title: null })).toThrow(
      /deposit, title are not deployed/,
    );
    const { referenceScript: _dropped, ...withoutReference } = deployment.title ?? {};
    void _dropped;
    expect(() => deployedContracts(blueprint, { ...deployment, title: withoutReference })).toThrow(
      /records no reference-script output for title/,
    );
  });

  it("refuses a file whose title policy ID was edited", () => {
    const edited = { ...deployment, title: { ...deployment.title, policyId: "0".repeat(56) } };
    expect(() => deployedContracts(blueprint, edited)).toThrow(/title\.policyId: recorded 0000/);
  });
});
