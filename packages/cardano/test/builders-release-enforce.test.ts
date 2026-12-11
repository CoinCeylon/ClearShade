import type { UTxO } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  buildEnforce,
  buildReleasePledge,
  ChainStateError,
  encodeTitleAction,
  encodeTitleDatum,
  enterpriseKeyAddress,
  InvalidStateError,
  NotYetEnforceableError,
  readTransaction,
  ScriptEvaluationError,
  slotToPosixMs,
  PREPROD_SLOT_CONFIG,
  toCbor,
  type BuildContext,
  type OutputReference,
  type PlutusJson,
  type RequiredSigner,
  type TitleDatum,
  type Validity,
} from "../src/index.js";
import { assemble, spendTitle } from "../src/builders/common.js";
import { findTitleUtxo } from "../src/chain/find.js";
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
  enforceableAfter,
  exporter,
  importer,
  lender,
  pledge,
  titleActive,
  titleListedSwapPledged,
  titlePledged,
} from "./fixtures.js";

/*
 * ReleasePledge and Enforce, built against a chain in memory and evaluated by the real title
 * validator, which Mesh runs on this machine. A test that expects a transaction also shows the
 * validator accepting it; the refusals at the end build what the builders never would and show
 * the validator refusing it.
 */

beforeAll(warmUpBuilders, SET_UP_LIMIT_MS);

const refOf = (utxo: UTxO): OutputReference => ({
  txHash: utxo.input.txHash,
  outputIndex: utxo.input.outputIndex,
});

/** Thu 17 Dec 2026 00:00:00 UTC, the fixtures' `enforceable_after`, begins this Preprod slot. */
const DUE_SLOT = 86_400 + (1_797_465_600 - 1_655_769_600);

async function refusal(run: () => Promise<unknown>): Promise<InvalidStateError> {
  try {
    await run();
  } catch (error) {
    expect(error).toBeInstanceOf(InvalidStateError);
    return error as InvalidStateError;
  }
  throw new Error("the builder built a transaction");
}

/**
 * A spend of the title assembled as given, right or wrong, with the builders' own machinery: the
 * way to put before the validator what no builder would build.
 */
async function rawSpend(
  ctx: BuildContext,
  redeemer: PlutusJson,
  next: TitleDatum,
  signers: RequiredSigner[],
  validity: Validity,
) {
  const title = await findTitleUtxo(ctx, TITLE_ID);
  return assemble(ctx, {
    purpose: "enforce",
    funding: { address: ctx.sponsor.address, utxos: ctx.sponsor.utxos, collateral: ctx.sponsor.collateral },
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => spendTitle(tx, ctx, title, redeemer, encodeTitleDatum(next)),
  });
}

const range = (fromSlot: number, toSlot: number): Validity => ({
  fromSlot,
  toSlot,
  fromMs: slotToPosixMs(fromSlot, PREPROD_SLOT_CONFIG),
  toMs: slotToPosixMs(toSlot, PREPROD_SLOT_CONFIG),
});

describe("ReleasePledge", () => {
  it("release_pledge_builds_active_with_same_holder", async () => {
    const { ctx, sponsorUtxos, sponsorCollateral } = scene({ title: titleUtxo(titlePledged) });
    const built = await buildReleasePledge(ctx, { titleId: TITLE_ID });
    const view = readTransaction(built.unsignedTx);
    const next: TitleDatum = { ...titlePledged, status: { kind: "Active" } };

    expect(built.purpose).toBe("releasePledge");
    expect(built.expectedTitleDatum).toEqual(next);
    expect(built.expectedTitleDatum?.holder).toBe(exporter);
    expect(next).toEqual(titleActive);
    expect(built.titleInput).toEqual(TITLE_REF);
    expect(built.titleId).toBe(TITLE_ID);

    const [titleOutput, change, ...more] = view.outputs;
    expect(more).toEqual([]);
    expect(titleOutput).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(titleActive)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(change?.address).toBe(ctx.sponsor.address);
    expect(view.inputs).toContainEqual(TITLE_REF);
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.collateral).toEqual([refOf(sponsorCollateral)]);
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});
    expect(view.redeemers).toHaveLength(1);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "ReleasePledge" })),
    });
    // The validator's own units, not a default budget.
    expect(built.exUnits.mem).toBeGreaterThan(100_000);
    expect(built.exUnits.mem).toBeLessThan(1_000_000);
    expect(built.validity).toEqual(range(TIP, TIP + 1800));
    expect(view.witnessCount).toBe(0);
    expect(view.isValid).toBe(true);
  });

  it("release_pledge_signers_are_lender_and_sponsor", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged) });
    const built = await buildReleasePledge(ctx, { titleId: TITLE_ID });
    const view = readTransaction(built.unsignedTx);
    expect(view.requiredSigners).toEqual([lender]);
    expect(built.requiredSigners).toEqual([
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    // The lender adds nothing and receives nothing: only the title and the fee sponsor appear.
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
    expect(view.outputs.map((output) => output.address)).not.toContain(enterpriseKeyAddress(lender));
    expect(view.collateralReturn?.address).toBe(ctx.sponsor.address);
  });

  it("release_pledge_requires_pledged", async () => {
    const active = scene({ title: titleUtxo(titleActive) });
    const fromActive = await refusal(() => buildReleasePledge(active.ctx, { titleId: TITLE_ID }));
    expect(fromActive.code).toBe("wrong-status");
    expect(fromActive.message).toMatch(/the title is Active: there is no pledge to release/);
    expect(active.chain.calls).not.toContain("fetchProtocolParameters");

    const listed = scene({ title: titleUtxo(titleListedSwapPledged) });
    const fromListed = await refusal(() => buildReleasePledge(listed.ctx, { titleId: TITLE_ID }));
    expect(fromListed.code).toBe("wrong-status");
    expect(fromListed.message).toMatch(/the title is Listed: cancel the listing first/);
  });

  it("stops when the title is not on the chain", async () => {
    await expect(buildReleasePledge(scene().ctx, { titleId: TITLE_ID })).rejects.toThrow(ChainStateError);
  });

  it("the validator refuses a release that the lender did not sign", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged) });
    const release = encodeTitleAction({ kind: "ReleasePledge" });
    // The same transaction with the lender's signature passes: only the signer differs below.
    await expect(
      rawSpend(ctx, release, titleActive, [{ keyHash: lender, role: "lender" }], range(TIP, TIP + 1800)),
    ).resolves.toBeDefined();
    for (const signer of [exporter, sponsorKey])
      await expect(
        rawSpend(ctx, release, titleActive, [{ keyHash: signer, role: "holder" }], range(TIP, TIP + 1800)),
      ).rejects.toThrow(ScriptEvaluationError);
  });

  it("the validator refuses a release that also changes the holder", async () => {
    const { ctx } = scene({ title: titleUtxo(titlePledged) });
    await expect(
      rawSpend(
        ctx,
        encodeTitleAction({ kind: "ReleasePledge" }),
        { ...titleActive, holder: importer },
        [{ keyHash: lender, role: "lender" }],
        range(TIP, TIP + 1800),
      ),
    ).rejects.toThrow(ScriptEvaluationError);
  });
});

describe("Enforce", () => {
  const request = { titleId: TITLE_ID, newHolder: importer };
  const enforced: TitleDatum = { ...titlePledged, holder: importer, status: { kind: "Active" } };

  /** A scene whose title is pledged until `due`, with the chain tip at `tip`. */
  function at(tip: number, due: bigint = enforceableAfter) {
    const made = scene({
      title: titleUtxo({
        ...titlePledged,
        status: { kind: "Pledged", pledge: { ...pledge, enforceableAfter: due } },
      }),
    });
    made.chain.tip = tip;
    return made;
  }

  it("moves a pledged title to the lender's key once enforceable_after has come, signed by the lender only", async () => {
    const { ctx, sponsorUtxos } = at(DUE_SLOT);
    const built = await buildEnforce(ctx, request);
    const view = readTransaction(built.unsignedTx);

    expect(built.purpose).toBe("enforce");
    expect(built.expectedTitleDatum).toEqual(enforced);
    expect(view.outputs[0]).toEqual({
      address: contracts.title.address,
      lovelace: 3_000_000n,
      assets: { [built.titleUnit]: 1n },
      inlineDatum: toCbor(encodeTitleDatum(enforced)),
      hasDatumHash: false,
      hasReferenceScript: false,
    });
    expect(view.outputs.map((output) => output.address)).toEqual([
      contracts.title.address,
      ctx.sponsor.address,
    ]);
    expect(view.requiredSigners).toEqual([lender]);
    expect(built.requiredSigners).toEqual([
      { keyHash: lender, role: "lender" },
      { keyHash: sponsorKey, role: "feeSponsor" },
    ]);
    // The holder has no part in it.
    expect(view.requiredSigners).not.toContain(exporter);
    expect(view.redeemers[0]).toMatchObject({
      tag: "spend",
      data: toCbor(encodeTitleAction({ kind: "Enforce", newHolder: importer })),
    });
    for (const input of view.inputs.filter((ref) => ref.txHash !== TITLE_REF.txHash))
      expect(sponsorUtxos.map(refOf)).toContainEqual(input);
    expect(view.referenceInputs).toEqual([refOf(titleReferenceUtxo)]);
    expect(view.mint).toEqual({});
    // The range starts at the slot that begins exactly at enforceable_after.
    expect(built.validity).toEqual({
      fromSlot: DUE_SLOT,
      toSlot: DUE_SLOT + 1800,
      fromMs: enforceableAfter,
      toMs: enforceableAfter + 1_800_000n,
    });
    expect(view.validFromSlot).toBe(DUE_SLOT);
    expect(built.exUnits.mem).toBeGreaterThan(100_000);
  });

  describe("the boundary, at a slot start and one millisecond either side", () => {
    it.each<[string, bigint, number]>([
      ["exactly at a slot start", enforceableAfter, DUE_SLOT],
      ["one millisecond after a slot start", enforceableAfter + 1n, DUE_SLOT + 1],
      ["one millisecond before a slot start", enforceableAfter - 1n, DUE_SLOT],
      ["at the last millisecond of a slot", enforceableAfter + 999n, DUE_SLOT + 1],
    ])("enforceable_after %s", async (_, due, firstSlot) => {
      // One slot too early: refused, with the date and the slot it can be done from.
      let caught: unknown;
      try {
        await buildEnforce(at(firstSlot - 1, due).ctx, request);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(NotYetEnforceableError);
      const early = caught as NotYetEnforceableError;
      expect(early.enforceableAfter).toBe(due);
      expect(early.firstSlot).toBe(firstSlot);
      expect(early.tip).toBe(firstSlot - 1);
      expect(early.message).toContain(new Date(Number(due)).toISOString());
      expect(early.message).toContain(`slot ${firstSlot}`);

      // At that slot: built, the lower bound is that slot, and the validator accepts it.
      const built = await buildEnforce(at(firstSlot, due).ctx, request);
      expect(built.validity.fromSlot).toBe(firstSlot);
      expect(built.validity.fromMs).toBeGreaterThanOrEqual(due);
      expect(built.validity.fromMs - due).toBeLessThan(1000n);
      expect(built.validity.toSlot).toBe(firstSlot + 1800);
    });

    it("names the date in the refusal", async () => {
      await expect(buildEnforce(at(DUE_SLOT - 1).ctx, request)).rejects.toThrow(
        "enforce: the pledge can be enforced from 2026-12-17T00:00:00.000Z (slot 141782400); the chain tip is at slot 141782399",
      );
    });
  });

  it("keeps the earliest valid lower bound when enforceable_after is long past, and counts the window from the tip", async () => {
    const tip = DUE_SLOT + 250_000;
    const built = await buildEnforce(at(tip).ctx, request);
    expect(built.validity.fromSlot).toBe(DUE_SLOT);
    expect(built.validity.toSlot).toBe(tip + 1800);
    expect(readTransaction(built.unsignedTx).validFromSlot).toBe(DUE_SLOT);
  });

  it("starts at the network's first slot for an enforceable_after before the network began", async () => {
    for (const due of [0n, -5n, 1_655_769_600_000n]) {
      const built = await buildEnforce(at(TIP, due).ctx, request);
      expect(built.validity.fromSlot).toBe(86_400);
      expect(built.validity.toSlot).toBe(TIP + 1800);
    }
  });

  it("refuses an enforceable_after no slot reaches", async () => {
    let caught: unknown;
    try {
      await buildEnforce(at(TIP, 10n ** 30n).ctx, request);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NotYetEnforceableError);
    expect((caught as NotYetEnforceableError).firstSlot).toBeNull();
    expect((caught as Error).message).toContain(`${10n ** 30n} ms`);
  });

  it("has no early path in demo mode: the chain's clock decides", async () => {
    const { ctx, chain } = at(DUE_SLOT - 1);
    await expect(buildEnforce({ ...ctx, demoMode: true }, request)).rejects.toThrow(NotYetEnforceableError);
    // Nothing was built: the protocol parameters were never read.
    expect(chain.calls).not.toContain("fetchProtocolParameters");
  });

  it("enforce_refuses_listed_title", async () => {
    const { ctx, chain } = scene({ title: titleUtxo(titleListedSwapPledged) });
    chain.tip = DUE_SLOT + 10;
    const error = await refusal(() => buildEnforce(ctx, request));
    expect(error.code).toBe("wrong-status");
    expect(error.purpose).toBe("enforce");
    expect(error.message).toMatch(
      /the title is Listed: cancel the listing first .* then enforce in a second transaction/,
    );
  });

  it("refuses a title that is not pledged, and a new holder that is not 28 bytes", async () => {
    const active = scene({ title: titleUtxo(titleActive) });
    active.chain.tip = DUE_SLOT;
    const notPledged = await refusal(() => buildEnforce(active.ctx, request));
    expect(notPledged.code).toBe("wrong-status");
    expect(notPledged.message).toMatch(/the title is Active: there is no pledge to enforce/);

    for (const newHolder of ["1e".repeat(27), "1e".repeat(29), "1E".repeat(28), ""]) {
      const error = await refusal(() => buildEnforce(at(DUE_SLOT).ctx, { titleId: TITLE_ID, newHolder }));
      expect(error.code).toBe("bad-input");
      expect(error.message).toMatch(/the new holder must be 28 bytes/);
    }
  });

  describe("what the validator refuses", () => {
    const enforce = encodeTitleAction({ kind: "Enforce", newHolder: importer });
    const byLender: RequiredSigner[] = [{ keyHash: lender, role: "lender" }];

    it("a lower bound one slot before enforceable_after, and accepts the bound at it", async () => {
      await expect(
        rawSpend(at(DUE_SLOT).ctx, enforce, enforced, byLender, range(DUE_SLOT, DUE_SLOT + 1800)),
      ).resolves.toBeDefined();
      await expect(
        rawSpend(at(DUE_SLOT).ctx, enforce, enforced, byLender, range(DUE_SLOT - 1, DUE_SLOT + 1800)),
      ).rejects.toThrow(ScriptEvaluationError);
    });

    it("a lower bound at the slot start when enforceable_after is one millisecond later", async () => {
      const due = enforceableAfter + 1n;
      const next: TitleDatum = { ...enforced };
      await expect(
        rawSpend(at(DUE_SLOT + 1, due).ctx, enforce, next, byLender, range(DUE_SLOT, DUE_SLOT + 1800)),
      ).rejects.toThrow(ScriptEvaluationError);
      await expect(
        rawSpend(at(DUE_SLOT + 1, due).ctx, enforce, next, byLender, range(DUE_SLOT + 1, DUE_SLOT + 1800)),
      ).resolves.toBeDefined();
    });

    it("an Enforce signed by the holder, or by anyone but the lender", async () => {
      for (const signer of [exporter, importer, sponsorKey])
        await expect(
          rawSpend(
            at(DUE_SLOT).ctx,
            enforce,
            enforced,
            [{ keyHash: signer, role: "holder" }],
            range(DUE_SLOT, DUE_SLOT + 1800),
          ),
        ).rejects.toThrow(ScriptEvaluationError);
    });

    it("an Enforce that keeps the pledge on the title", async () => {
      await expect(
        rawSpend(
          at(DUE_SLOT).ctx,
          enforce,
          { ...titlePledged, holder: importer },
          byLender,
          range(DUE_SLOT, DUE_SLOT + 1800),
        ),
      ).rejects.toThrow(ScriptEvaluationError);
    });
  });
});
