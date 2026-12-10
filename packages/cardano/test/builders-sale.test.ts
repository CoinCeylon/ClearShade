import { pubKeyAddress, serializeAddressObj, type UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  buildBuy,
  buildList,
  encodeOutputReference,
  encodeTitleAction,
  encodeTitleDatum,
  enterpriseKeyAddress,
  enterpriseScriptAddress,
  applyParams,
  InvalidStateError,
  readTransaction,
  toCbor,
  upperSlotBefore,
  PREPROD_SLOT_CONFIG,
  ValidityWindowError,
  type InvalidStateCode,
  type OutputReference,
  type SaleTerms,
  type TitleDatum,
} from "../src/index.js";
import {
  blueprint,
  contracts,
  fixedEvaluator,
  payerWallet,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  strangerKey,
  TIP,
  TITLE_ID,
  TITLE_REF,
  titleReferenceUtxo,
  titleUtxo,
  TUSD,
  warmUpBuilders,
} from "./chain-fixture.js";
import {
  atomicSwapTerms,
  atomicSwapTermsUnpledged,
  bankC,
  bankConfirmedTerms,
  exporter,
  importer,
  lender,
  lenderAmount,
  listingExpiresAt,
  pledge,
  price,
  titleActive,
  titleListedBankConfirmed,
  titleListedSwapPledged,
  titleListedSwapUnpledged,
  titlePledged,
} from "./fixtures.js";

/*
 * List and Buy. The title validator halts on both redeemers until their rules are merged (#22),
 * so these tests cannot evaluate the real script: an evaluator that answers with fixed units
 * stands in, and the tests assert on the transaction that was built. What they show is that each
 * transaction is the one DESIGN §5.4 describes; that the validator accepts it is not shown here.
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

/** Sun 13 Dec 2026 00:00 UTC is 216,000 slots after the tip: the default window is not cut. */
const EXPIRY_SLOT = TIP + 216_000;

describe("List", () => {
  it("offers an Active title for an atomic swap, with no pledge and no lender", async () => {
    const evaluator = fixedEvaluator();
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ title: titleUtxo(titleActive), evaluator });
    const built = await buildList(ctx, { titleId: TITLE_ID, terms: atomicSwapTermsUnpledged });
    const view = readTransaction(built.unsignedTx);
    const next: TitleDatum = {
      ...titleActive,
      status: { kind: "Listed", pledge: null, terms: atomicSwapTermsUnpledged },
    };

    expect(built.purpose).toBe("list");
    expect(built.expectedTitleDatum).toEqual(next);
    expect(next).toEqual(titleListedSwapUnpledged);
    expect(built.titleInput).toEqual(TITLE_REF);
    expect(view.outputs[0]).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(titleListedSwapUnpledged)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "List", terms: atomicSwapTermsUnpledged })),
      exUnits: { mem: 400_000, steps: 150_000_000 },
    });
    expect(view.requiredSigners).toEqual([exporter]);
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    // An atomic swap does not read the registry.
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    // The default window, which ends long before the listing does.
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
    expect(view.witnessCount).toBe(0);
    expect(evaluator.seen.length).toBeGreaterThan(0);
  });

  it("carries a pledge over unchanged and asks the lender to sign", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged), evaluator: fixedEvaluator() });
    const built = await buildList(ctx, { titleId: TITLE_ID, terms: atomicSwapTerms });
    const view = readTransaction(built.unsignedTx);
    expect(built.expectedTitleDatum).toEqual(titleListedSwapPledged);
    expect(view.outputs[0]?.inlineDatum).toBe(toCbor(encodeTitleDatum(titleListedSwapPledged)));
    expect(view.requiredSigners).toHaveLength(2);
    expect(view.requiredSigners).toEqual(expect.arrayContaining([exporter, lender]));
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    // The lender signs and pays nothing.
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
  });

  it("reads the registry for a bank-confirmed listing, whose buyer's bank must be a registry bank", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged), evaluator: fixedEvaluator() });
    const built = await buildList(ctx, { titleId: TITLE_ID, terms: bankConfirmedTerms });
    const view = readTransaction(built.unsignedTx);
    expect(built.expectedTitleDatum).toEqual(titleListedBankConfirmed);
    expect(view.outputs[0]?.inlineDatum).toBe(toCbor(encodeTitleDatum(titleListedBankConfirmed)));
    expect(view.referenceInputs).toHaveLength(2);
    expect(view.referenceInputs).toEqual(
      expect.arrayContaining([refOf(titleReferenceUtxo), { txHash: "b2".repeat(31) + "00", outputIndex: 0 }]),
    );

    const notABank: SaleTerms = {
      ...bankConfirmedTerms,
      settlement: { kind: "BankConfirmed", buyerBank: strangerKey, termsHash: "74".repeat(32) },
    };
    const error = await refusal(() => buildList(ctx, { titleId: TITLE_ID, terms: notABank }));
    expect(error.code).toBe("not-in-registry");
    expect(error.message).toMatch(/the buyer's bank is not a bank in the registry/);
    expect(bankConfirmedTerms.settlement).toMatchObject({ buyerBank: bankC });
  });

  it("ends one whole slot before the listing expires when that is sooner than the window", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive), evaluator: fixedEvaluator() });
    // Expires 10 minutes after the tip: slot TIP + 600 begins exactly then.
    const expiresAt = 1_796_904_000_000n + 600_000n;
    const built = await buildList(ctx, {
      titleId: TITLE_ID,
      terms: { ...atomicSwapTermsUnpledged, expiresAt },
    });
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 599);
    expect(built.validity.toSlot).toBe(upperSlotBefore(expiresAt, PREPROD_SLOT_CONFIG));
    expect(built.validity.toMs).toBe(expiresAt - 1000n);
    expect(readTransaction(built.unsignedTx).validToSlot).toBe(TIP + 599);
  });

  it("refuses a listing that expires before a transaction could be signed and submitted", async () => {
    const { ctx } = scene({ title: titleUtxo(titleActive), evaluator: fixedEvaluator() });
    const soon = { ...atomicSwapTermsUnpledged, expiresAt: 1_796_904_000_000n + 30_000n };
    await expect(buildList(ctx, { titleId: TITLE_ID, terms: soon })).rejects.toThrow(ValidityWindowError);
    const past = { ...atomicSwapTermsUnpledged, expiresAt: 1_796_904_000_000n - 86_400_000n };
    await expect(buildList(ctx, { titleId: TITLE_ID, terms: past })).rejects.toThrow(ValidityWindowError);
  });

  it.each<[string, TitleDatum, SaleTerms, InvalidStateCode, RegExp]>([
    [
      "a title that is already listed",
      titleListedSwapUnpledged,
      atomicSwapTermsUnpledged,
      "wrong-status",
      /already Listed/,
    ],
    [
      "the holder as buyer",
      titleActive,
      { ...atomicSwapTermsUnpledged, buyer: exporter },
      "same-party",
      /the buyer already holds the title/,
    ],
    [
      "a buyer of 27 bytes",
      titleActive,
      { ...atomicSwapTermsUnpledged, buyer: "1e".repeat(27) },
      "bad-input",
      /the buyer must be 28 bytes/,
    ],
    [
      "a price of 0",
      titleActive,
      { ...atomicSwapTermsUnpledged, settlement: { kind: "AtomicSwap", price: 0n, lenderAmount: 0n } },
      "bad-terms",
      /the price must be above 0/,
    ],
    [
      "a negative price",
      titleActive,
      { ...atomicSwapTermsUnpledged, settlement: { kind: "AtomicSwap", price: -1n, lenderAmount: 0n } },
      "bad-terms",
      /the price must be above 0/,
    ],
    [
      "a lender's amount above the price",
      titlePledged,
      { ...atomicSwapTerms, settlement: { kind: "AtomicSwap", price: 10n, lenderAmount: 11n } },
      "bad-terms",
      /between 0 and the price/,
    ],
    [
      "a negative lender's amount",
      titlePledged,
      { ...atomicSwapTerms, settlement: { kind: "AtomicSwap", price: 10n, lenderAmount: -1n } },
      "bad-terms",
      /between 0 and the price/,
    ],
    [
      "a lender's amount on a title that is not pledged",
      titleActive,
      atomicSwapTerms,
      "bad-terms",
      /must be 0 for a title that is not pledged/,
    ],
    [
      "a price given as a number",
      titleActive,
      {
        ...atomicSwapTermsUnpledged,
        settlement: { kind: "AtomicSwap", price: 5 as unknown as bigint, lenderAmount: 0n },
      },
      "bad-input",
      /must be bigints/,
    ],
    [
      "an expiry given as a number",
      titleActive,
      { ...atomicSwapTermsUnpledged, expiresAt: 1_797_120_000_000 as unknown as bigint },
      "bad-input",
      /expiresAt must be a bigint/,
    ],
    [
      "a terms hash of 31 bytes",
      titleActive,
      {
        ...bankConfirmedTerms,
        settlement: { kind: "BankConfirmed", buyerBank: bankC, termsHash: "74".repeat(31) },
      },
      "bad-input",
      /the terms hash must be 32 bytes/,
    ],
    [
      "a buyer's bank of 29 bytes",
      titleActive,
      {
        ...bankConfirmedTerms,
        settlement: { kind: "BankConfirmed", buyerBank: "bc".repeat(29), termsHash: "74".repeat(32) },
      },
      "bad-input",
      /the buyer's bank must be 28 bytes/,
    ],
    [
      "an unknown kind of settlement",
      titleActive,
      { ...atomicSwapTermsUnpledged, settlement: { kind: "Barter" } as unknown as SaleTerms["settlement"] },
      "bad-input",
      /AtomicSwap or BankConfirmed/,
    ],
  ])("refuses %s", async (_, datum, terms, code, message) => {
    const evaluator = fixedEvaluator();
    const { ctx } = scene({ title: titleUtxo(datum), evaluator });
    const error = await refusal(() => buildList(ctx, { titleId: TITLE_ID, terms }));
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("list");
    expect(error.message).toMatch(message);
    expect(evaluator.seen).toEqual([]);
  });

  it("accepts a lender's amount equal to the price", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged), evaluator: fixedEvaluator() });
    const terms: SaleTerms = {
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price, lenderAmount: price },
    };
    const built = await buildList(ctx, { titleId: TITLE_ID, terms });
    expect(built.expectedTitleDatum?.status).toEqual({ kind: "Listed", pledge, terms });
  });

  describe("a pledged title listed with a lender's amount of 0", () => {
    const terms: SaleTerms = {
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price, lenderAmount: 0n },
    };

    it("is refused unless the caller says the lender waives the proceeds", async () => {
      for (const lenderWaivesProceeds of [undefined, false, "yes" as unknown as boolean]) {
        const evaluator = fixedEvaluator();
        const { ctx } = scene({ title: titleUtxo(titlePledged), evaluator });
        const error = await refusal(() =>
          buildList(ctx, {
            titleId: TITLE_ID,
            terms,
            ...(lenderWaivesProceeds === undefined ? {} : { lenderWaivesProceeds }),
          }),
        );
        expect(error.code).toBe("bad-terms");
        expect(error.message).toMatch(
          /the title is pledged and the lender's amount is 0: this sale would pay the lender nothing/,
        );
        expect(error.message).toMatch(/lenderWaivesProceeds/);
        expect(evaluator.seen).toEqual([]);
      }
    });

    it("is built when the caller says so, and the lender still has to sign", async () => {
      const { ctx } = scene({ title: titleUtxo(titlePledged), evaluator: fixedEvaluator() });
      const built = await buildList(ctx, { titleId: TITLE_ID, terms, lenderWaivesProceeds: true });
      expect(built.expectedTitleDatum?.status).toEqual({ kind: "Listed", pledge, terms });
      expect(built.requiredSigners).toEqual([
        { keyHash: exporter, role: "holder" },
        { keyHash: lender, role: "lender" },
        { keyHash: sponsorKey, role: "feeSponsor" },
      ]);
    });

    it("the option is refused where it does not apply", async () => {
      // A pledged title with a lender's amount above 0, and a title that is not pledged.
      const pledged = scene({ title: titleUtxo(titlePledged), evaluator: fixedEvaluator() });
      const withAmount = await refusal(() =>
        buildList(pledged.ctx, { titleId: TITLE_ID, terms: atomicSwapTerms, lenderWaivesProceeds: true }),
      );
      expect(withAmount.code).toBe("bad-terms");
      expect(withAmount.message).toMatch(
        /lenderWaivesProceeds is only for a pledged title with a lender's amount of 0/,
      );
      const free = scene({ title: titleUtxo(titleActive), evaluator: fixedEvaluator() });
      const unpledged = await refusal(() =>
        buildList(free.ctx, {
          titleId: TITLE_ID,
          terms: atomicSwapTermsUnpledged,
          lenderWaivesProceeds: true,
        }),
      );
      expect(unpledged.code).toBe("bad-terms");
    });
  });
});

describe("Buy", () => {
  const tag = toCbor(encodeOutputReference(TITLE_REF));
  const lenderAddress = enterpriseKeyAddress(lender);
  const sellerAddress = enterpriseKeyAddress(exporter);

  it("pays the lender, then the seller, each tagged with the title's output reference", async () => {
    const payer = payerWallet(importer, price + 5_000n);
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({
      title: titleUtxo(titleListedSwapPledged),
      evaluator: fixedEvaluator(),
      extra: [...payer.utxos, payer.collateral],
    });
    const built = await buildBuy(ctx, { titleId: TITLE_ID, payer });
    const view = readTransaction(built.unsignedTx);
    const next: TitleDatum = { ...titleListedSwapPledged, holder: importer, status: { kind: "Active" } };

    expect(built.purpose).toBe("buy");
    expect(built.expectedTitleDatum).toEqual(next);
    expect(built.titleInput).toEqual(TITLE_REF);

    const [titleOutput, toLender, toSeller, change, ...more] = view.outputs;
    expect(more).toEqual([]);
    expect(titleOutput).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(next)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    // Exactly the lender's amount, to the lender's key with no staking part, tagged.
    expect(toLender).toMatchObject({
      address: lenderAddress,
      assets: { [TUSD]: lenderAmount },
      inlineDatum: tag,
      hasReferenceScript: false,
    });
    // Exactly the rest, to the seller's key, with the same tag.
    expect(toSeller).toMatchObject({
      address: sellerAddress,
      assets: { [TUSD]: price - lenderAmount },
      inlineDatum: tag,
      hasReferenceScript: false,
    });
    expect(tag).toBe(`d8799f5820${TITLE_REF.txHash}01ff`);
    // Each payment carries the minimum ADA an output needs, and little more.
    for (const payment of [toLender, toSeller]) {
      expect(payment?.lovelace).toBeGreaterThan(900_000n);
      expect(payment?.lovelace).toBeLessThan(2_000_000n);
    }
    // The change, with the tUSD-D that was not owed, comes back to the importer.
    expect(change?.address).toBe(payer.address);
    expect(change?.assets).toEqual({ [TUSD]: 5_000n });

    // The importer pays for everything: no output of the fee sponsor is spent or put up.
    const sponsorRefs = [...sponsorUtxos, sponsorCollateral].map(refOf);
    for (const input of view.inputs) expect(sponsorRefs).not.toContainEqual(input);
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(payer.utxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(payer.collateral)]);
    expect(view.collateralReturn?.address).toBe(payer.address);
    expect(view.outputs.map((output) => output.address)).not.toContain(ctx.sponsor.address);
    // And the buyer alone signs.
    expect(view.requiredSigners).toEqual([importer]);
    expect(built.requiredSigners).toEqual([{ keyHash: importer, role: "buyer" }]);

    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "Buy" })),
    });
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});
    expect(view.witnessCount).toBe(0);
    // Before the listing expires: here the default window is the shorter.
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
    expect(built.validity.toSlot).toBeLessThan(EXPIRY_SLOT);
  });

  it("pays the seller alone when the title is not pledged", async () => {
    const payer = payerWallet(importer, price);
    const { ctx } = scene({ title: titleUtxo(titleListedSwapUnpledged), evaluator: fixedEvaluator() });
    const built = await buildBuy(ctx, { titleId: TITLE_ID, payer });
    const view = readTransaction(built.unsignedTx);
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      sellerAddress,
      payer.address,
    ]);
    expect(view.outputs[1]).toMatchObject({ assets: { [TUSD]: price }, inlineDatum: tag });
    expect(view.outputs[2]?.assets).toEqual({});
  });

  it("pays the lender alone when the lender's amount is the whole price", async () => {
    const terms: SaleTerms = {
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price, lenderAmount: price },
    };
    const datum: TitleDatum = { ...titleListedSwapPledged, status: { kind: "Listed", pledge, terms } };
    const payer = payerWallet(importer, price);
    const { ctx } = scene({ title: titleUtxo(datum), evaluator: fixedEvaluator() });
    const built = await buildBuy(ctx, { titleId: TITLE_ID, payer });
    const view = readTransaction(built.unsignedTx);
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      lenderAddress,
      payer.address,
    ]);
    expect(view.outputs[1]).toMatchObject({ assets: { [TUSD]: price }, inlineDatum: tag });
  });

  it("pays the seller alone when a pledged title is listed with a lender's amount of 0", async () => {
    const terms: SaleTerms = {
      ...atomicSwapTerms,
      settlement: { kind: "AtomicSwap", price, lenderAmount: 0n },
    };
    const datum: TitleDatum = { ...titleListedSwapPledged, status: { kind: "Listed", pledge, terms } };
    const payer = payerWallet(importer, price);
    const { ctx } = scene({ title: titleUtxo(datum), evaluator: fixedEvaluator() });
    const view = readTransaction((await buildBuy(ctx, { titleId: TITLE_ID, payer })).unsignedTx);
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      sellerAddress,
      payer.address,
    ]);
  });

  it("ends one whole slot before the listing expires when that is sooner than the window", async () => {
    const expiresAt = 1_796_904_000_000n + 900_000n;
    const datum: TitleDatum = {
      ...titleListedSwapUnpledged,
      status: { kind: "Listed", pledge: null, terms: { ...atomicSwapTermsUnpledged, expiresAt } },
    };
    const { ctx } = scene({ title: titleUtxo(datum), evaluator: fixedEvaluator() });
    const built = await buildBuy(ctx, { titleId: TITLE_ID, payer: payerWallet(importer, price) });
    expect(built.validity.toSlot).toBe(TIP + 899);
    expect(built.validity.toMs).toBeLessThan(expiresAt);
  });

  it("refuses a listing that has expired, or is about to", async () => {
    for (const expiresAt of [1_796_904_000_000n - 1n, 1_796_904_000_000n, 1_796_904_000_000n + 59_000n]) {
      const datum: TitleDatum = {
        ...titleListedSwapUnpledged,
        status: { kind: "Listed", pledge: null, terms: { ...atomicSwapTermsUnpledged, expiresAt } },
      };
      const { ctx } = scene({ title: titleUtxo(datum), evaluator: fixedEvaluator() });
      await expect(buildBuy(ctx, { titleId: TITLE_ID, payer: payerWallet(importer, price) })).rejects.toThrow(
        ValidityWindowError,
      );
    }
  });

  it.each<[string, TitleDatum, string, InvalidStateCode, RegExp]>([
    ["an Active title", titleActive, importer, "not-for-sale", /not offered for a payment in tUSD-D/],
    ["a pledged title", titlePledged, importer, "not-for-sale", /not offered/],
    ["a bank-confirmed listing", titleListedBankConfirmed, importer, "not-for-sale", /not offered/],
    [
      "a payer who is not the buyer",
      titleListedSwapPledged,
      strangerKey,
      "not-the-buyer",
      /offered to another key/,
    ],
    ["the seller as payer", titleListedSwapPledged, exporter, "not-the-buyer", /offered to another key/],
    [
      "a listing with a lender's amount and no pledge",
      { ...titleListedSwapUnpledged, status: { kind: "Listed", pledge: null, terms: atomicSwapTerms } },
      importer,
      "bad-terms",
      /break the listing rules/,
    ],
    [
      "a listing whose lender's amount is above its price",
      {
        ...titleListedSwapPledged,
        status: {
          kind: "Listed",
          pledge,
          terms: { ...atomicSwapTerms, settlement: { kind: "AtomicSwap", price: 5n, lenderAmount: 6n } },
        },
      },
      importer,
      "bad-terms",
      /break the listing rules/,
    ],
    [
      "a listing with a price of 0",
      {
        ...titleListedSwapUnpledged,
        status: {
          kind: "Listed",
          pledge: null,
          terms: {
            ...atomicSwapTermsUnpledged,
            settlement: { kind: "AtomicSwap", price: 0n, lenderAmount: 0n },
          },
        },
      },
      importer,
      "bad-terms",
      /break the listing rules/,
    ],
  ])("refuses %s", async (_, datum, payerKey, code, message) => {
    const evaluator = fixedEvaluator();
    const { ctx } = scene({ title: titleUtxo(datum), evaluator });
    const error = await refusal(() =>
      buildBuy(ctx, { titleId: TITLE_ID, payer: payerWallet(payerKey, price) }),
    );
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("buy");
    expect(error.message).toMatch(message);
    expect(evaluator.seen).toEqual([]);
  });

  it("refuses a payer whose address is a script's, or is not an address", async () => {
    const { ctx } = scene({ title: titleUtxo(titleListedSwapPledged), evaluator: fixedEvaluator() });
    const wallet = payerWallet(importer, price);
    const scriptAddress = enterpriseScriptAddress(applyParams(blueprint, "always_fail").code, 0);
    for (const address of [scriptAddress, "not an address", ""]) {
      const error = await refusal(() => buildBuy(ctx, { titleId: TITLE_ID, payer: { ...wallet, address } }));
      expect(error.code).toBe("bad-input");
      expect(error.message).toMatch(/not a test-network address of a key/);
    }
  });

  it("refuses a payer whose address is a mainnet address, of the same made-up key", async () => {
    const { ctx } = scene({ title: titleUtxo(titleListedSwapPledged), evaluator: fixedEvaluator() });
    const wallet = payerWallet(importer, price);
    // Network 1, worked out here from the made-up key hash: nobody's address.
    const mainnet = serializeAddressObj(pubKeyAddress(importer), 1);
    expect(mainnet.startsWith("addr1")).toBe(true);
    const error = await refusal(() =>
      buildBuy(ctx, { titleId: TITLE_ID, payer: { ...wallet, address: mainnet } }),
    );
    expect(error.code).toBe("bad-input");
  });

  it("builds nothing for a wallet with too little ADA, though the fee sponsor has plenty", async () => {
    const { ctx } = scene({ title: titleUtxo(titleListedSwapPledged), evaluator: fixedEvaluator() });
    const wallet = payerWallet(importer, price);
    const [, tokens] = wallet.utxos;
    if (!tokens) throw new Error("the wallet has no token output");
    // Only the output with the tUSD-D and 4 ADA: not enough for two payments, the fee and change.
    await expect(
      buildBuy(ctx, { titleId: TITLE_ID, payer: { ...wallet, utxos: [tokens] } }),
    ).rejects.toThrow();
    // The same wallet with its ADA builds.
    await expect(buildBuy(ctx, { titleId: TITLE_ID, payer: wallet })).resolves.toMatchObject({
      purpose: "buy",
    });
  });

  it("refuses a collateral that holds a token", async () => {
    const { ctx } = scene({ title: titleUtxo(titleListedSwapPledged), evaluator: fixedEvaluator() });
    const wallet = payerWallet(importer, price);
    const [, withTokens] = wallet.utxos;
    if (!withTokens) throw new Error("the wallet has no token output");
    const error = await refusal(() =>
      buildBuy(ctx, { titleId: TITLE_ID, payer: { ...wallet, collateral: withTokens } }),
    );
    expect(error.code).toBe("bad-funds");
    expect(error.message).toMatch(/the payer's collateral must be one output holding only ADA/);
  });

  it("builds nothing for a wallet that holds too little tUSD-D", async () => {
    const { ctx } = scene({ title: titleUtxo(titleListedSwapPledged), evaluator: fixedEvaluator() });
    await expect(
      buildBuy(ctx, { titleId: TITLE_ID, payer: payerWallet(importer, price - 1n) }),
    ).rejects.toThrow();
  });

  it("does not need the listing's expiry fixture to be anywhere near the tip", () => {
    expect(upperSlotBefore(listingExpiresAt, PREPROD_SLOT_CONFIG)).toBe(EXPIRY_SLOT - 1);
  });
});
