import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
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
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type ReleasePledgeRequest = { titleId: string };

/**
 * ReleasePledge: early repayment (DESIGN §7.2). A Pledged title becomes Active again, with the
 * same holder. The lender's one-time key is the only signer the validator asks for; the fee
 * sponsor pays, and the lender adds no input and no collateral.
 */
export async function buildReleasePledge(ctx: BuildContext, request: ReleasePledgeRequest): Promise<BuiltTx> {
  const purpose = "releasePledge";
  const refuse = refuser(purpose);
  const funding = sponsorFunding(ctx, purpose);

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind !== "Pledged")
    throw refuse(
      "wrong-status",
      status.kind === "Listed"
        ? "the title is Listed: cancel the listing first, then release the pledge"
        : "the title is Active: there is no pledge to release",
    );

  const next: TitleDatum = { ...title.datum, status: { kind: "Active" } };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  const signers: RequiredSigner[] = [{ keyHash: status.pledge.lender, role: "lender" }];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => spendTitle(tx, ctx, title, encodeTitleAction({ kind: "ReleasePledge" }), encoded.json),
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
