import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  refuser,
  requireCollateral,
  requireKeyHash,
  spendTitle,
  titleDatumCbor,
} from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type TransferRequest = {
  titleId: string;
  /** The new holder's key hash. */
  newHolder: string;
};

export type BuildOptions = {
  /**
   * Leaves out the builder's own checks of the title's state, so that the validator's refusal can
   * be shown (the demo of a refused transfer, DESIGN §5.6). The scripts are still evaluated, and
   * a transaction they refuse is still not returned.
   */
  skipStateChecks?: boolean;
};

/**
 * Transfer: an Active title goes to a new holder (DESIGN §5.4). Signers: the holder and the fee
 * sponsor.
 */
export async function buildTransfer(
  ctx: BuildContext,
  request: TransferRequest,
  options: BuildOptions = {},
): Promise<BuiltTx> {
  const purpose = "transfer";
  const refuse = refuser(purpose);
  // Never skipped: the validator does not check the length, and a title given to a holder that is
  // not a key hash can never move again.
  const newHolder = requireKeyHash(purpose, request.newHolder, "the new holder");
  const collateral = requireCollateral(purpose, ctx.sponsor.collateral, "the fee sponsor's");

  const title = await findTitleUtxo(ctx, request.titleId);
  if (!options.skipStateChecks) {
    if (title.datum.status.kind !== "Active")
      throw refuse(
        "wrong-status",
        `the title is ${title.datum.status.kind}: only an Active title can be transferred`,
      );
    if (newHolder === title.datum.holder)
      throw refuse("same-party", "the new holder already holds the title");
  }

  const next: TitleDatum = { ...title.datum, holder: newHolder };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  const signers: RequiredSigner[] = [{ keyHash: title.datum.holder, role: "holder" }];
  const funding = { address: ctx.sponsor.address, utxos: ctx.sponsor.utxos, collateral };

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) =>
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Transfer", newHolder }), encoded.json),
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
      requiredSigners: [...signers, { keyHash: ctx.sponsor.keyHash, role: "feeSponsor" }],
    },
  );
}
