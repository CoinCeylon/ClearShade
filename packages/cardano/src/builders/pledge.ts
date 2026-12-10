import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import type { Pledge, TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  refuser,
  requireCollateral,
  requireHash,
  requireKeyHash,
  spendTitle,
  titleDatumCbor,
} from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { PLEDGE_WINDOW_MS, validityFor } from "./validity.js";

export type PledgeRequest = {
  titleId: string;
  pledge: Pledge;
};

/**
 * Pledge: an Active title is locked to a lender's one-time key (DESIGN §5.4 and §7.1, steps 7 to
 * 9). Valid for exactly ten minutes from the chain tip. Signers: the holder, the lender and the
 * fee sponsor.
 *
 * The lender contributes no input and no collateral: the fee sponsor's reserved outputs pay for
 * everything, so the transaction does not show which bank lent (DESIGN §5.5).
 */
export async function buildPledge(ctx: BuildContext, request: PledgeRequest): Promise<BuiltTx> {
  const purpose = "pledge";
  const refuse = refuser(purpose);
  const lender = requireKeyHash(purpose, request.pledge.lender, "the lender");
  const claimCommitment = requireHash(purpose, request.pledge.claimCommitment, "the claim commitment");
  const reportHash = requireHash(purpose, request.pledge.reportHash, "the report hash");
  if (typeof request.pledge.enforceableAfter !== "bigint")
    throw refuse("bad-input", "enforceableAfter must be a bigint of POSIX milliseconds");
  const pledge: Pledge = {
    lender,
    claimCommitment,
    reportHash,
    enforceableAfter: request.pledge.enforceableAfter,
  };
  const collateral = requireCollateral(purpose, ctx.sponsor.collateral, "the fee sponsor's");

  const title = await findTitleUtxo(ctx, request.titleId);
  if (title.datum.status.kind !== "Active")
    throw refuse(
      "wrong-status",
      `the title is ${title.datum.status.kind}: only an Active title can be pledged`,
    );
  if (lender === title.datum.holder) throw refuse("same-party", "the lender is the holder");

  const next: TitleDatum = { ...title.datum, status: { kind: "Pledged", pledge } };
  const encoded = titleDatumCbor(next);
  // Never the context's window: a Pledge is valid for ten minutes, whatever a caller asks.
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: PLEDGE_WINDOW_MS,
  });
  const signers: RequiredSigner[] = [
    { keyHash: title.datum.holder, role: "holder" },
    { keyHash: lender, role: "lender" },
  ];
  const funding = { address: ctx.sponsor.address, utxos: ctx.sponsor.utxos, collateral };

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Pledge", pledge }), encoded.json),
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
