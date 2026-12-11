import type { UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  buildCancelListing,
  buildConfirmRelease,
  buildSurrender,
  encodeTitleAction,
  encodeTitleDatum,
  encodeTitleMint,
  InvalidStateError,
  ListingNotExpiredError,
  readTransaction,
  toCbor,
  ValidityWindowError,
  type InvalidStateCode,
  type OutputReference,
  type TitleDatum,
} from "../src/index.js";
import {
  contracts,
  scene,
  SET_UP_LIMIT_MS,
  sponsorKey,
  TIP,
  TITLE_ID,
  TITLE_REF,
  titleReferenceUtxo,
  titleUtxo,
  warmUpBuilders,
} from "./chain-fixture.js";
import {
  atomicSwapTermsUnpledged,
  bankC,
  bankConfirmedTerms,
  carrier,
  exporter,
  importer,
  lender,
  listingExpiresAt,
  paymentRef,
  pledge,
  registryDatum,
  titleActive,
  titleListedBankConfirmed,
  titleListedSwapPledged,
  titleListedSwapUnpledged,
  titlePledged,
} from "./fixtures.js";

/*
 * CancelListing, ConfirmRelease and Surrender, each built and then evaluated by the real title
 * validator on this machine. One test per builder reads the transaction back and asserts on its
 * structure; the rest are the builder's own refusals. What the validator itself refuses is in
 * validator-refusals.test.ts.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

const refOf = (utxo: UTxO): OutputReference => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});
const REGISTRY_REF = { txHash: "b2".repeat(31) + "00", outputIndex: 0 };

/** Sun 13 Dec 2026 00:00:00 UTC, the fixtures' `expires_at`, begins this Preprod slot. */
const EXPIRY_SLOT = 86_400 + (1_797_120_000 - 1_655_769_600);

const listedBankConfirmedUnpledged: TitleDatum = {
  ...titleActive,
  status: { kind: "Listed", pledge: null, terms: bankConfirmedTerms },
};

async function refusal(run: () => Promise<unknown>): Promise<InvalidStateError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidStateError);
    return error as InvalidStateError;
  }
  throw new Error("the builder built a transaction");
}

const listed = (datum: TitleDatum, tip = TIP) => {
  const made = scene({ title: titleUtxo(datum) });
  made.chain.tip = tip;
  return made;
};

describe("CancelListing", () => {
  it("by the holder: an unpledged listing goes back to Active, signed by the holder", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = listed(titleListedSwapUnpledged);
    const built = await buildCancelListing(ctx, { titleId: TITLE_ID, by: "holder" });
    const view = readTransaction(built.unsignedTx);

    expect(built.purpose).toBe("cancelListing");
    expect(built.expectedTitleDatum).toEqual(titleActive);
    expect(view.outputs[0]).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(titleActive)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
    expect(view.requiredSigners).toEqual([exporter]);
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "CancelListing" })),
    });
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
  });

  it("by the holder: a pledged listing goes back to Pledged with the same pledge", async () => {
    const built = await buildCancelListing(listed(titleListedSwapPledged).ctx, {
      titleId: TITLE_ID,
      by: "holder",
    });
    expect(built.expectedTitleDatum).toEqual(titlePledged);
    expect(built.expectedTitleDatum?.status).toEqual({ kind: "Pledged", pledge });
    expect(readTransaction(built.unsignedTx).outputs[0]?.inlineDatum).toBe(
      toCbor(encodeTitleDatum(titlePledged)),
    );
    expect(readTransaction(built.unsignedTx).requiredSigners).toEqual([exporter]);
  });

  it("by the lender: signed by the lender's one-time key, the pledge restored", async () => {
    const built = await buildCancelListing(listed(titleListedBankConfirmed).ctx, {
      titleId: TITLE_ID,
      by: "lender",
    });
    const view = readTransaction(built.unsignedTx);
    expect(built.expectedTitleDatum).toEqual(titlePledged);
    expect(view.requiredSigners).toEqual([lender]);
    expect(built.requiredSigners).toEqual([
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    // The holder is not asked.
    expect(view.requiredSigners).not.toContain(exporter);
  });

  it("by the lender is refused on a title that is not pledged", async () => {
    const error = await refusal(() =>
      buildCancelListing(listed(titleListedSwapUnpledged).ctx, { titleId: TITLE_ID, by: "lender" }),
    );
    expect(error.code).toBe("wrong-status");
    expect(error.message).toMatch(/the title is not pledged: there is no lender who could cancel/);
  });

  it("cancel_by_expiry_has_no_required_signer", async () => {
    const { ctx } = listed(titleListedSwapPledged, EXPIRY_SLOT + 1);
    const built = await buildCancelListing(ctx, { titleId: TITLE_ID, by: "expiry" });
    const view = readTransaction(built.unsignedTx);
    expect(view.requiredSigners).toEqual([]);
    // Only the fee sponsor signs, for its own outputs.
    expect(built.requiredSigners).toEqual([{ keyHash: sponsorKey, role: "feeSponsor" }]);
    expect(built.expectedTitleDatum).toEqual(titlePledged);
    // The range starts at the first slot that begins after expires_at.
    expect(built.validity.fromSlot).toBe(EXPIRY_SLOT + 1);
    expect(built.validity.fromMs).toBe(listingExpiresAt + 1000n);
    expect(view.validFromSlot).toBe(EXPIRY_SLOT + 1);
    expect(built.validity.toSlot).toBe(EXPIRY_SLOT + 1 + 1800);
  });

  describe("by expiry, at a slot start and one millisecond either side", () => {
    const expiring = (expiresAt: bigint): TitleDatum => ({
      ...titleActive,
      status: { kind: "Listed", pledge: null, terms: { ...atomicSwapTermsUnpledged, expiresAt } },
    });

    it.each<[string, bigint, number]>([
      // At exactly expires_at a stranger cannot cancel yet: the slot that begins there is not after it.
      ["exactly at a slot start", listingExpiresAt, EXPIRY_SLOT + 1],
      ["one millisecond after a slot start", listingExpiresAt + 1n, EXPIRY_SLOT + 1],
      ["one millisecond before a slot start", listingExpiresAt - 1n, EXPIRY_SLOT],
    ])("expires_at %s", async (_, expiresAt, firstSlot) => {
      let caught: unknown;
      try {
        await buildCancelListing(listed(expiring(expiresAt), firstSlot - 1).ctx, {
          titleId: TITLE_ID,
          by: "expiry",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ListingNotExpiredError);
      const early = caught as ListingNotExpiredError;
      expect(early.expiresAt).toBe(expiresAt);
      expect(early.firstSlot).toBe(firstSlot);
      expect(early.tip).toBe(firstSlot - 1);
      expect(early.message).toContain(new Date(Number(expiresAt)).toISOString());

      const built = await buildCancelListing(listed(expiring(expiresAt), firstSlot).ctx, {
        titleId: TITLE_ID,
        by: "expiry",
      });
      expect(built.validity.fromSlot).toBe(firstSlot);
      expect(built.validity.fromMs).toBeGreaterThan(expiresAt);
      expect(built.validity.fromMs - expiresAt).toBeLessThanOrEqual(1000n);
      expect(built.expectedTitleDatum).toEqual(titleActive);
    });

    it("keeps that lower bound long after the expiry, and counts the window from the tip", async () => {
      const tip = EXPIRY_SLOT + 90_000;
      const built = await buildCancelListing(listed(titleListedSwapUnpledged, tip).ctx, {
        titleId: TITLE_ID,
        by: "expiry",
      });
      expect(built.validity.fromSlot).toBe(EXPIRY_SLOT + 1);
      expect(built.validity.toSlot).toBe(tip + 1800);
    });

    it("refuses before the expiry, and an expiry no slot reaches", async () => {
      await expect(
        buildCancelListing(listed(titleListedSwapUnpledged, TIP).ctx, { titleId: TITLE_ID, by: "expiry" }),
      ).rejects.toThrow(/anyone may cancel only after 2026-12-13T00:00:00.000Z \(from slot 141436801\)/);
      let caught: unknown;
      try {
        await buildCancelListing(listed(expiring(10n ** 30n)).ctx, { titleId: TITLE_ID, by: "expiry" });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ListingNotExpiredError);
      expect((caught as ListingNotExpiredError).firstSlot).toBeNull();
    });

    it("the holder can cancel before the expiry, with no lower bound but the tip", async () => {
      const built = await buildCancelListing(listed(titleListedSwapUnpledged, TIP).ctx, {
        titleId: TITLE_ID,
        by: "holder",
      });
      expect(built.validity.fromSlot).toBe(TIP);
    });
  });

  it.each<[string, TitleDatum]>([
    ["an Active title", titleActive],
    ["a pledged title", titlePledged],
  ])("refuses %s, by any of the three", async (_, datum) => {
    for (const by of ["holder", "lender", "expiry"] as const) {
      const error = await refusal(() =>
        buildCancelListing(listed(datum, EXPIRY_SLOT + 5).ctx, { titleId: TITLE_ID, by }),
      );
      expect(error.code).toBe("wrong-status");
      expect(error.message).toMatch(/there is no listing to cancel/);
    }
  });

  it("refuses a way of cancelling it does not know", async () => {
    const error = await refusal(() =>
      buildCancelListing(listed(titleListedSwapUnpledged).ctx, {
        titleId: TITLE_ID,
        by: "admin" as "holder",
      }),
    );
    expect(error.code).toBe("bad-input");
  });
});

describe("ConfirmRelease", () => {
  const request = { titleId: TITLE_ID, paymentRef };

  it("gives a pledged, bank-confirmed listing to the buyer: the buyer's bank, the holder and the lender sign", async () => {
    const { ctx, sponsorUtxos } = listed(titleListedBankConfirmed);
    const built = await buildConfirmRelease(ctx, request);
    const view = readTransaction(built.unsignedTx);
    const next: TitleDatum = { ...titleListedBankConfirmed, holder: importer, status: { kind: "Active" } };

    expect(built.purpose).toBe("confirmRelease");
    expect(built.expectedTitleDatum).toEqual(next);
    expect(view.outputs[0]).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(next)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    // Nothing is paid on the chain: the payment went through the banks.
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
    expect(view.requiredSigners).toHaveLength(3);
    expect(view.requiredSigners).toEqual(expect.arrayContaining([bankC, exporter, lender]));
    // The fee sponsor signs last; the buyer does not sign at all.
    expect(built.requiredSigners).toEqual([
      { keyHash: bankC, role: "bank" },
      { keyHash: exporter, role: "holder" },
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(built.requiredSigners.map((signer) => signer.keyHash)).not.toContain(importer);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "ConfirmRelease", paymentRef })),
    });
    // Tag 1280: the eighth constructor.
    expect(view.redeemers[0]?.data.startsWith("d90500")).toBe(true);
    expect(view.referenceInputs).toHaveLength(2);
    expect(view.referenceInputs).toEqual(expect.arrayContaining([refOf(titleReferenceUtxo), REGISTRY_REF]));
    expect(view.mint).toEqual({});
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    // Two hours, because three parties sign in turn.
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 7200);
  });

  it("asks no lender for a listing that is not pledged", async () => {
    const built = await buildConfirmRelease(listed(listedBankConfirmedUnpledged).ctx, request);
    expect(built.requiredSigners).toEqual([
      { keyHash: bankC, role: "bank" },
      { keyHash: exporter, role: "holder" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(readTransaction(built.unsignedTx).requiredSigners).toHaveLength(2);
    expect(built.expectedTitleDatum).toEqual({ ...titleActive, holder: importer });
  });

  it("ends one whole slot before the listing expires when that is sooner than two hours", async () => {
    // An hour before the expiry.
    const built = await buildConfirmRelease(
      listed(titleListedBankConfirmed, EXPIRY_SLOT - 3600).ctx,
      request,
    );
    expect(built.validity.fromSlot).toBe(EXPIRY_SLOT - 3600);
    expect(built.validity.toSlot).toBe(EXPIRY_SLOT - 1);
    expect(built.validity.toMs).toBe(listingExpiresAt - 1000n);
  });

  it("refuses a listing that has expired, or is about to", async () => {
    for (const tip of [EXPIRY_SLOT - 30, EXPIRY_SLOT, EXPIRY_SLOT + 100])
      await expect(buildConfirmRelease(listed(titleListedBankConfirmed, tip).ctx, request)).rejects.toThrow(
        ValidityWindowError,
      );
  });

  it("refuses when the buyer's bank is no longer a bank in the registry", async () => {
    const made = scene({
      title: titleUtxo(titleListedBankConfirmed),
      registry: { ...registryDatum, banks: [lender] },
    });
    const error = await refusal(() => buildConfirmRelease(made.ctx, request));
    expect(error.code).toBe("not-in-registry");
    expect(error.message).toMatch(/the buyer's bank is no longer a bank in the registry/);
  });

  it.each<[string, TitleDatum, string, InvalidStateCode, RegExp]>([
    [
      "an atomic-swap listing",
      titleListedSwapPledged,
      paymentRef,
      "wrong-status",
      /not listed for a bank-confirmed sale/,
    ],
    ["an Active title", titleActive, paymentRef, "wrong-status", /not listed for a bank-confirmed sale/],
    ["a pledged title", titlePledged, paymentRef, "wrong-status", /not listed for a bank-confirmed sale/],
    [
      "a payment reference of 31 bytes",
      titleListedBankConfirmed,
      "9a".repeat(31),
      "bad-input",
      /the payment reference hash must be 32 bytes/,
    ],
    [
      "a payment reference of 28 bytes",
      titleListedBankConfirmed,
      "9a".repeat(28),
      "bad-input",
      /must be 32 bytes/,
    ],
    [
      "a payment reference in upper case",
      titleListedBankConfirmed,
      "9A".repeat(32),
      "bad-input",
      /must be 32 bytes/,
    ],
  ])("refuses %s", async (_, datum, reference, code, message) => {
    const made = listed(datum);
    const error = await refusal(() =>
      buildConfirmRelease(made.ctx, { titleId: TITLE_ID, paymentRef: reference }),
    );
    expect(error.code).toBe(code);
    expect(error.purpose).toBe("confirmRelease");
    expect(error.message).toMatch(message);
  });
});

describe("Surrender", () => {
  it("spends the title and burns its token through the one reference script, signed by holder and carrier", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = listed(titleActive);
    const built = await buildSurrender(ctx, { titleId: TITLE_ID });
    const view = readTransaction(built.unsignedTx);

    expect(built.purpose).toBe("surrender");
    expect(built.titleId).toBe(TITLE_ID);
    expect(built.titleInput).toEqual(TITLE_REF);
    // No title is left: there is no datum to expect.
    expect(built.expectedTitleDatum).toBeNull();

    // Exactly this title's token at -1, and nothing else under the policy.
    expect(view.mint).toEqual({ [built.titleUnit]: -1n });
    // No output goes to the title script; the ADA that was locked comes to the fee sponsor.
    expect(view.outputs.length).toBeGreaterThan(0);
    for (const output of view.outputs) {
      expect(output.address).toBe(ctx.sponsor.address);
      expect(output.assets).toEqual({});
    }
    expect(view.outputs.map((output) => output.address)).not.toContain(contracts.title.address);

    expect(view.inputs).toContainEqual(TITLE_REF);
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    // One reference input serves the spend and the mint.
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);

    expect(view.requiredSigners).toHaveLength(2);
    expect(view.requiredSigners).toEqual(expect.arrayContaining([exporter, carrier]));
    expect(built.requiredSigners).toEqual([
      { keyHash: exporter, role: "holder" },
      { keyHash: carrier, role: "carrier" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(view.redeemers).toHaveLength(2);
    expect(view.redeemers.find((redeemer) => redeemer.tag === "spend")?.data).toBe(
      toCbor(encodeTitleAction({ kind: "Surrender" })),
    );
    expect(view.redeemers.find((redeemer) => redeemer.tag === "spend")?.data).toBe("d9050180");
    expect(view.redeemers.find((redeemer) => redeemer.tag === "mint")?.data).toBe(
      toCbor(encodeTitleMint({ kind: "Retire" })),
    );
    // The units of both redeemers, added up.
    expect(built.exUnits.mem).toBe(view.redeemers.reduce((sum, redeemer) => sum + redeemer.exUnits.mem, 0));
    expect(built.exUnits.mem).toBeGreaterThan(100_000);
    expect(built.exUnits.mem).toBeLessThan(1_500_000);
    expect(built.validity.fromSlot).toBe(TIP);
    expect(built.validity.toSlot).toBe(TIP + 1800);
    expect(view.witnessCount).toBe(0);
    expect(view.isValid).toBe(true);
  });

  it("asks a carrier that holds its own title to sign once", async () => {
    const built = await buildSurrender(listed({ ...titleActive, holder: carrier }).ctx, {
      titleId: TITLE_ID,
    });
    expect(built.requiredSigners).toEqual([
      { keyHash: carrier, role: "holder" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    expect(readTransaction(built.unsignedTx).requiredSigners).toEqual([carrier]);
  });

  it.each<[string, TitleDatum, RegExp]>([
    [
      "a pledged title",
      titlePledged,
      /the title is Pledged: only a title that is neither pledged nor listed/,
    ],
    ["a listed title", titleListedSwapUnpledged, /the title is Listed/],
    ["a listed and pledged title", titleListedBankConfirmed, /the title is Listed/],
  ])("refuses %s", async (_, datum, message) => {
    const made = listed(datum);
    const error = await refusal(() => buildSurrender(made.ctx, { titleId: TITLE_ID }));
    expect(error.code).toBe("wrong-status");
    expect(error.purpose).toBe("surrender");
    expect(error.message).toMatch(message);
  });
});
