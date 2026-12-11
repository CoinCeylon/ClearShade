import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import { firstSlotAtOrAfter, SlotTimeError } from "../time.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  refuser,
  requireKeyHash,
  spendTitle,
  sponsorFunding,
  titleDatumCbor,
  withSponsor,
} from "./common.js";
import { NotYetEnforceableError, type BuildContext, type BuiltTx, type RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type EnforceRequest = {
  titleId: string;
  /** A key the lender controls: it becomes the holder. */
  newHolder: string;
};

/**
 * Enforce: a loan in default (DESIGN §7.2). The lender moves a Pledged title to a key it
 * controls, once the pledge's `enforceable_after` has come. The lender's one-time key is the only
 * signer the validator asks for; the fee sponsor pays.
 *
 * The validator wants a finite lower validity bound at or after `enforceable_after`. The range
 * therefore starts at the first slot that begins at or after it, the earliest bound that is
 * valid, and the builder refuses while the chain tip has not reached that slot: there is no way
 * to enforce early, in demo mode or otherwise. A Listed title is not enforced directly: the
 * listing is cancelled first, in a transaction of its own.
 */
export async function buildEnforce(ctx: BuildContext, request: EnforceRequest): Promise<BuiltTx> {
  const purpose = "enforce";
  const refuse = refuser(purpose);
  // The validator does not check the length; a title given to a holder that is not a key hash
  // could never move again.
  const newHolder = requireKeyHash(purpose, request.newHolder, "the new holder");
  const funding = sponsorFunding(ctx, purpose);

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind === "Listed")
    throw refuse(
      "wrong-status",
      "the title is Listed: cancel the listing first (the lender may), then enforce in a second transaction",
    );
  if (status.kind !== "Pledged")
    throw refuse("wrong-status", "the title is Active: there is no pledge to enforce");
  const { pledge } = status;

  const tip = await ctx.provider.tipSlot();
  let firstSlot: number | null;
  try {
    firstSlot = firstSlotAtOrAfter(pledge.enforceableAfter, ctx.slotConfig);
  } catch (error) {
    // A time so far ahead that no slot number reaches it.
    if (!(error instanceof SlotTimeError)) throw error;
    firstSlot = null;
  }
  if (firstSlot === null || tip < firstSlot)
    throw new NotYetEnforceableError(pledge.enforceableAfter, firstSlot, tip);

  const next: TitleDatum = { ...title.datum, holder: newHolder, status: { kind: "Active" } };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, tip, ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
    startsAtOrAfterMs: pledge.enforceableAfter,
  });
  const signers: RequiredSigner[] = [{ keyHash: pledge.lender, role: "lender" }];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) =>
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Enforce", newHolder }), encoded.json),
  });
  return builtTx(
    unsignedTx,
    view,
    {
      purpose,
      funding,
      validity,
      signers,
      ...expectedSpend(ctx, title, encoded.cbor),
      referenceInputs: [ctx.deployment.title.referenceScript],
      payments: [],
    },
    {
      titleId: title.titleId,
      titleUnit: title.unit,
      expectedTitleDatum: next,
      requiredSigners: withSponsor(ctx, signers),
    },
  );
}
