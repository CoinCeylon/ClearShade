import { pubKeyAddress, serializeAddressObj, type UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  buildDepositBurn,
  buildDepositMint,
  ChainStateError,
  constr,
  DemoModeError,
  encodeOutputReference,
  enterpriseKeyAddress,
  InvalidStateError,
  readTransaction,
  ScriptEvaluationError,
  toCbor,
  type BuildContext,
  type InvalidStateCode,
  type OutputReference,
  type RequiredSigner,
} from "../src/index.js";
import { assemble, referenceRegistry } from "../src/builders/common.js";
import { findRegistryUtxo } from "../src/chain/find.js";
import {
  adaUtxo,
  contracts,
  depositReferenceUtxo,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  strangerKey,
  TIP,
  TITLE_REF,
  TUSD,
  warmUpBuilders,
} from "./chain-fixture.js";
import { bankC, carrier, importer, lender } from "./fixtures.js";

/*
 * tUSD-D, the demo token: minted by a registry bank, burned in place at a lender's one-time
 * address. Both are evaluated by the real `deposit` policy, which Mesh runs on this machine.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

const refOf = (utxo: UTxO): OutputReference => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});
const importerAddress = enterpriseKeyAddress(importer);
const REGISTRY_REF = { txHash: "b2".repeat(31) + "00", outputIndex: 0 };

async function refusal(run: () => Promise<unknown>): Promise<InvalidStateError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidStateError);
    return error as InvalidStateError;
  }
  throw new Error("the builder built a transaction");
}

describe("tUSD-D mint", () => {
  const request = { bank: bankC, recipient: importerAddress, amount: 48_500_000_000n };

  it("mints to the recipient, signed by a registry bank, paid for by the fee sponsor", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ demoMode: true });
    const built = await buildDepositMint(ctx, request);
    const view = readTransaction(built.unsignedTx);

    expect(built.purpose).toBe("depositMint");
    expect(built.unit).toBe(TUSD);
    expect(built.unit.endsWith("745553442d44")).toBe(true);
    expect(built.amount).toBe(48_500_000_000n);
    expect(view.mint).toEqual({ [TUSD]: 48_500_000_000n });

    const [toRecipient, change, ...more] = view.outputs;
    expect(more).toEqual([]);
    expect(toRecipient).toMatchObject({
      address: importerAddress,
      assets: { [TUSD]: 48_500_000_000n },
      inlineDatum: null,
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    // The minimum ADA an output of that size needs, and little more.
    expect(toRecipient?.lovelace).toBeGreaterThan(900_000n);
    expect(toRecipient?.lovelace).toBeLessThan(1_500_000n);
    expect(change?.address).toBe(ctx.sponsor.address);
    expect(change?.assets).toEqual({});

    // The policy and the registry are read, not spent; the fee sponsor's outputs pay.
    expect(view.referenceInputs).toHaveLength(2);
    expect(view.referenceInputs).toEqual(expect.arrayContaining([refOf(depositReferenceUtxo), REGISTRY_REF]));
    for (const input of view.inputs) expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);

    expect(view.requiredSigners).toEqual([bankC]);
    expect(built.requiredSigners).toEqual([
      { keyHash: bankC, role: "bank" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]).toMatchObject({ tag: "mint", data: "d87980" });
    expect(toCbor(constr(0))).toBe("d87980");
    // The policy's own units.
    expect(built.exUnits.mem).toBeGreaterThan(50_000);
    expect(built.exUnits.mem).toBeLessThan(500_000);
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
    expect(view.witnessCount).toBe(0);
    expect(view.isValid).toBe(true);
  });

  it("is refused unless the service runs with DEMO_MODE=true, before the chain is read", async () => {
    for (const demoMode of [undefined, false]) {
      const { ctx, chain } = scene(demoMode === undefined ? {} : { demoMode });
      await expect(buildDepositMint(ctx, request)).rejects.toThrow(DemoModeError);
      await expect(buildDepositMint(ctx, request)).rejects.toThrow(/depositMint: refused.*DEMO_MODE=true/);
      expect(chain.calls).toEqual([]);
    }
    // Only the value true: text from an environment file is not enough.
    const { ctx } = scene();
    await expect(
      buildDepositMint({ ...ctx, demoMode: "true" as unknown as boolean }, request),
    ).rejects.toThrow(DemoModeError);
  });

  it.each<[string, Partial<typeof request>, InvalidStateCode, RegExp]>([
    ["a carrier as minter", { bank: carrier }, "not-in-registry", /the bank is not a bank in the registry/],
    [
      "a key that is in no registry list",
      { bank: strangerKey },
      "not-in-registry",
      /not a bank in the registry/,
    ],
    ["a bank key of 27 bytes", { bank: "bc".repeat(27) }, "bad-input", /the bank must be 28 bytes/],
    ["an amount of 0", { amount: 0n }, "bad-input", /the amount must be above 0/],
    ["a negative amount", { amount: -5n }, "bad-input", /the amount must be above 0/],
    ["an amount given as a number", { amount: 5 as unknown as bigint }, "bad-input", /must be a bigint/],
    [
      "a recipient that is a script",
      { recipient: contracts.title.address },
      "bad-input",
      /not a test-network address of a key/,
    ],
    [
      "a recipient that is no address",
      { recipient: "importer" },
      "bad-input",
      /not a test-network address of a key/,
    ],
    [
      "a recipient on mainnet",
      { recipient: serializeAddressObj(pubKeyAddress(importer), 1) },
      "bad-input",
      /not a test-network address of a key/,
    ],
  ])("refuses %s", async (_, change, code, message) => {
    const { ctx, chain } = scene({ demoMode: true });
    const error = await refusal(() => buildDepositMint(ctx, { ...request, ...change }));
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("depositMint");
    expect(error.message).toMatch(message);
    expect(chain.calls).not.toContain("fetchProtocolParameters");
  });

  it("mints to an address with a staking part, as a wallet's usually is", async () => {
    const { ctx } = scene({ demoMode: true });
    const recipient = serializeAddressObj(pubKeyAddress(importer, strangerKey), 0);
    const built = await buildDepositMint(ctx, { ...request, recipient });
    expect(readTransaction(built.unsignedTx).outputs[0]?.address).toBe(recipient);
  });

  describe("what the policy refuses", () => {
    /** A mint assembled as given, with the builders' own machinery. */
    async function rawMint(
      ctx: BuildContext,
      signers: RequiredSigner[],
      withRegistry: boolean,
      name = contracts.deposit.assetName,
    ) {
      const registry = await findRegistryUtxo(ctx);
      const { policyId, referenceScript, scriptSize } = contracts.deposit;
      return assemble(ctx, {
        purpose: "depositMint",
        funding: {
          address: ctx.sponsor.address,
          utxos: ctx.sponsor.utxos,
          collateral: ctx.sponsor.collateral,
        },
        validity: { fromSlot: TIP, toSlot: TIP + 1800, fromMs: 0n, toMs: 0n },
        signers,
        known: [registry.utxo],
        compose: (tx) => {
          tx.mintPlutusScriptV3()
            .mint("500", policyId, name)
            .mintTxInReference(
              referenceScript.txHash,
              referenceScript.outputIndex,
              String(scriptSize),
              policyId,
            )
            .mintRedeemerValue(constr(0), "JSON");
          if (withRegistry) referenceRegistry(tx, registry);
          tx.txOut(importerAddress, [{ unit: `${policyId}${name}`, quantity: "500" }]);
        },
      });
    }

    it("accepts the mint a registry bank signs, with the registry read", async () => {
      await expect(rawMint(scene().ctx, [{ keyHash: bankC, role: "bank" }], true)).resolves.toBeDefined();
    });

    it("a mint signed by a carrier, or by nobody in the registry", async () => {
      for (const signer of [carrier, strangerKey, sponsorKey])
        await expect(rawMint(scene().ctx, [{ keyHash: signer, role: "bank" }], true)).rejects.toThrow(
          ScriptEvaluationError,
        );
    });

    it("a mint that does not read the registry", async () => {
      await expect(rawMint(scene().ctx, [{ keyHash: bankC, role: "bank" }], false)).rejects.toThrow(
        ScriptEvaluationError,
      );
    });

    it("a mint under another asset name", async () => {
      await expect(
        rawMint(scene().ctx, [{ keyHash: bankC, role: "bank" }], true, "745553442d45"),
      ).rejects.toThrow(ScriptEvaluationError);
    });
  });
});

describe("tUSD-D burn in place", () => {
  const oneTimeAddress = enterpriseKeyAddress(lender);
  const BURN_REF: OutputReference = { txHash: "d4".repeat(32), outputIndex: 1 };
  /** What a Buy leaves at the lender's one-time address: the lender's share, tagged with the title. */
  const repayment = (
    options: { address?: string; tokens?: { unit: string; quantity: string }[]; ref?: OutputReference } = {},
  ): UTxO => ({
    input: options.ref ?? BURN_REF,
    output: {
      address: options.address ?? oneTimeAddress,
      amount: [
        { unit: "lovelace", quantity: "1267140" },
        ...(options.tokens ?? [{ unit: TUSD, quantity: "30000000000" }]),
      ],
      plutusData: toCbor(encodeOutputReference(TITLE_REF)),
    },
  });

  it("burns all the tUSD-D where it lies; the ADA goes to the fee sponsor's change and nowhere else", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ demoMode: true, extra: [repayment()] });
    const built = await buildDepositBurn(ctx, { utxo: BURN_REF });
    const view = readTransaction(built.unsignedTx);

    expect(built.purpose).toBe("depositBurn");
    expect(built.unit).toBe(TUSD);
    expect(built.amount).toBe(30_000_000_000n);
    expect(view.mint).toEqual({ [TUSD]: -30_000_000_000n });

    // Every output is the fee sponsor's; none goes back to the one-time address or anywhere else.
    expect(view.outputs.length).toBeGreaterThan(0);
    for (const output of view.outputs) {
      expect(output.address).toBe(ctx.sponsor.address);
      expect(output.assets).toEqual({});
    }
    expect(view.outputs.map((output) => output.address)).not.toContain(oneTimeAddress);

    // It spends the one output it was given, and otherwise only what the fee sponsor reserved.
    expect(view.inputs).toContainEqual(BURN_REF);
    const others = view.inputs.filter((input) => input.txHash !== BURN_REF.txHash);
    for (const input of others) expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    expect(view.referenceInputs).toEqual([refOf(depositReferenceUtxo)]);

    // The policy lets anyone burn: the body names no signer. The one-time key signs for its output.
    expect(view.requiredSigners).toEqual([]);
    expect(built.requiredSigners).toEqual([
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]).toMatchObject({ tag: "mint", data: "d87980" });
    expect(built.exUnits.mem).toBeGreaterThan(10_000);
    expect(view.witnessCount).toBe(0);
    expect(view.isValid).toBe(true);
    expect(built.validity.toSlot).toBe(TIP + 1800);
  });

  it("burn_never_merges_one_time_addresses", async () => {
    // A second lender's repayment, at a second one-time address, among the outputs to pay with.
    const secondAddress = enterpriseKeyAddress(strangerKey);
    const second = repayment({ address: secondAddress, ref: { txHash: "d5".repeat(32), outputIndex: 0 } });
    const { ctx } = scene({ demoMode: true, extra: [repayment(), second] });
    ctx.sponsor.utxos = [...ctx.sponsor.utxos, second];
    const error = await refusal(() => buildDepositBurn(ctx, { utxo: BURN_REF }));
    expect(error.code).toBe("bad-funds");
    expect(error.message).toMatch(
      /d5d5.*#0 is not at the fee sponsor's address: a burn never spends the outputs of a second address/,
    );

    // Even an ADA-only output of another address is refused: only the fee sponsor's own pay.
    const fresh = scene({ demoMode: true, extra: [repayment()] });
    fresh.ctx.sponsor.utxos = [
      ...fresh.ctx.sponsor.utxos,
      adaUtxo(secondAddress, 9_000_000n, "d6".repeat(32)),
    ];
    expect((await refusal(() => buildDepositBurn(fresh.ctx, { utxo: BURN_REF }))).code).toBe("bad-funds");

    // And the request has room for one output only: what was built spends exactly one that is
    // not the fee sponsor's.
    const single = scene({ demoMode: true, extra: [repayment(), second] });
    const view = readTransaction((await buildDepositBurn(single.ctx, { utxo: BURN_REF })).unsignedTx);
    const sponsorRefs = single.sponsorUtxos.map(refOf);
    expect(view.inputs.filter((input) => !sponsorRefs.some((ref) => ref.txHash === input.txHash))).toEqual([
      BURN_REF,
    ]);
  });

  it("is refused unless the service runs with DEMO_MODE=true, before the chain is read", async () => {
    for (const demoMode of [undefined, false]) {
      const { ctx, chain } = scene({ extra: [repayment()], ...(demoMode === undefined ? {} : { demoMode }) });
      await expect(buildDepositBurn(ctx, { utxo: BURN_REF })).rejects.toThrow(DemoModeError);
      expect(chain.calls).toEqual([]);
    }
  });

  it("is refused for DEMO_MODE given as text: only the value true counts", async () => {
    const { ctx, chain } = scene({ extra: [repayment()] });
    await expect(
      buildDepositBurn({ ...ctx, demoMode: "true" as unknown as boolean }, { utxo: BURN_REF }),
    ).rejects.toThrow(DemoModeError);
    expect(chain.calls).toEqual([]);
  });

  it("takes only the output it was asked for, from a provider that answers with the whole transaction", async () => {
    // Output 0 of the same transaction: another lender's repayment, at another one-time address.
    const sibling = repayment({
      address: enterpriseKeyAddress(strangerKey),
      ref: { ...BURN_REF, outputIndex: 0 },
      tokens: [{ unit: TUSD, quantity: "777" }],
    });
    const { ctx, chain } = scene({ demoMode: true, extra: [sibling, repayment()] });
    const byIndex = chain.fetchUTxOs.bind(chain);
    // This provider ignores the index it is given.
    chain.fetchUTxOs = (hash: string) => byIndex(hash);
    const built = await buildDepositBurn(ctx, { utxo: BURN_REF });
    expect(built.amount).toBe(30_000_000_000n);
    const view = readTransaction(built.unsignedTx);
    expect(view.inputs).toContainEqual(BURN_REF);
    expect(view.inputs).not.toContainEqual({ ...BURN_REF, outputIndex: 0 });
    // And when only the sibling exists, the output asked for is not on the chain.
    const alone = scene({ demoMode: true, extra: [sibling] });
    const all = alone.chain.fetchUTxOs.bind(alone.chain);
    alone.chain.fetchUTxOs = (hash: string) => all(hash);
    await expect(buildDepositBurn(alone.ctx, { utxo: BURN_REF })).rejects.toThrow(ChainStateError);
  });

  it("stops when the output is not on the chain", async () => {
    const { ctx } = scene({ demoMode: true });
    await expect(buildDepositBurn(ctx, { utxo: BURN_REF })).rejects.toThrow(ChainStateError);
    await expect(buildDepositBurn(ctx, { utxo: BURN_REF })).rejects.toThrow(/d4d4.*#1 is not on the chain/);
    // Another output of the same transaction is not it.
    const other = scene({ demoMode: true, extra: [repayment({ ref: { ...BURN_REF, outputIndex: 0 } })] });
    await expect(buildDepositBurn(other.ctx, { utxo: BURN_REF })).rejects.toThrow(ChainStateError);
  });

  it.each<[string, () => UTxO, RegExp]>([
    [
      "an output at an address with a staking part",
      () => repayment({ address: serializeAddressObj(pubKeyAddress(lender, strangerKey), 0) }),
      /not at a key's address without a staking part/,
    ],
    [
      "an output at a script address",
      () => repayment({ address: contracts.title.address }),
      /not at a key's address/,
    ],
    ["an output that holds no tUSD-D", () => repayment({ tokens: [] }), /the output holds no tUSD-D/],
    [
      "an output that holds another token beside tUSD-D",
      () =>
        repayment({
          tokens: [
            { unit: TUSD, quantity: "5" },
            { unit: `${"ab".repeat(28)}01`, quantity: "1" },
          ],
        }),
      /holds another token beside tUSD-D/,
    ],
    [
      "an output that holds only another token",
      () => repayment({ tokens: [{ unit: `${"ab".repeat(28)}01`, quantity: "1" }] }),
      /the output holds no tUSD-D/,
    ],
    [
      "an output that carries a reference script",
      () => {
        const utxo = repayment();
        return {
          ...utxo,
          output: { ...utxo.output, scriptRef: depositReferenceUtxo.output.scriptRef ?? "" },
        };
      },
      /carries a reference script/,
    ],
    [
      "an output at the fee sponsor's own address",
      () => repayment({ address: enterpriseKeyAddress(sponsorKey) }),
      /at the fee sponsor's own address, not at a one-time address/,
    ],
  ])("refuses %s", async (_, utxo, message) => {
    const { ctx, chain } = scene({ demoMode: true, extra: [utxo()] });
    const error = await refusal(() => buildDepositBurn(ctx, { utxo: BURN_REF }));
    expect(error.code).toBe("bad-burn-utxo");
    expect(error.purpose).toBe("depositBurn");
    expect(error.message).toMatch(message);
    expect(chain.calls).not.toContain("fetchProtocolParameters");
  });
});
