import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import { firstSlotAfter, SlotTimeError } from "../time.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  refuser,
  spendTitle,
  sponsorFunding,
  titleDatumCbor,
  withSponsor,
} from "./common.js";
import { ListingNotExpiredError, type BuildContext, type BuiltTx, type RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type CancelListingRequest = {
  titleId: string;
  /**
   * Who cancels: the holder, the lender of a pledged title, or anyone once the listing has
   * expired (`expiry`), in which case the validator asks for no signature at all.
   */
  by: "holder" | "lender" | "expiry";
};

/**
 * CancelListing: a Listed title goes back to what it was before (DESIGN §5.4): Pledged with the
 * same pledge if it was pledged, Active otherwise. The holder and every other field stay.
 *
 * By expiry, the validator wants the validity range to start strictly after `expires_at`. The
 * range therefore starts at the first slot that begins after it, and the builder refuses while
 * the chain tip has not reached that slot: at exactly `expires_at` a stranger cannot cancel yet.
 */
export async function buildCancelListing(ctx: BuildContext, request: CancelListingRequest): Promise<BuiltTx> {
  const purpose = "cancelListing";
  const refuse = refuser(purpose);
  const { by } = request;
  if (by !== "holder" && by !== "lender" && by !== "expiry")
    throw refuse("bad-input", "a listing is cancelled by the holder, by the lender, or by expiry");
  const funding = sponsorFunding(ctx, purpose);

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind !== "Listed")
    throw refuse("wrong-status", `the title is ${status.kind}: there is no listing to cancel`);
  const { pledge, terms } = status;
  if (by === "lender" && pledge === null)
    throw refuse("wrong-status", "the title is not pledged: there is no lender who could cancel");

  const tip = await ctx.provider.tipSlot();
  let signers: RequiredSigner[];
  let startsAfterMs: bigint | undefined;
  if (by === "expiry") {
    let firstSlot: number | null;
    try {
      firstSlot = firstSlotAfter(terms.expiresAt, ctx.slotConfig);
    } catch (error) {
      if (!(error instanceof SlotTimeError)) throw error;
      firstSlot = null;
    }
    if (firstSlot === null || tip < firstSlot)
      throw new ListingNotExpiredError(terms.expiresAt, firstSlot, tip);
    signers = [];
    startsAfterMs = terms.expiresAt;
  } else if (by === "lender" && pledge !== null) {
    signers = [{ keyHash: pledge.lender, role: "lender" }];
  } else {
    signers = [{ keyHash: title.datum.holder, role: "holder" }];
  }

  const next: TitleDatum = {
    ...title.datum,
    status: pledge === null ? { kind: "Active" } : { kind: "Pledged", pledge },
  };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, tip, ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
    ...(startsAfterMs === undefined ? {} : { startsAfterMs }),
  });

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => spendTitle(tx, ctx, title, encodeTitleAction({ kind: "CancelListing" }), encoded.json),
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
      // By expiry nobody but the fee sponsor signs.
      requiredSigners: withSponsor(ctx, signers),
    },
  );
}
