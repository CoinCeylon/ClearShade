import { findRegistryUtxo, findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  referenceRegistry,
  refuser,
  requireHash,
  spendTitle,
  sponsorFunding,
  titleDatumCbor,
  withSponsor,
} from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type ConfirmReleaseRequest = {
  titleId: string;
  /**
   * 32 bytes: the hash of the bank payment reference. The buyer's bank computes it and keeps the
   * reference itself; only the hash goes on the chain.
   */
  paymentRef: string;
};

/**
 * ConfirmRelease: a bank-confirmed sale is completed (Mode A, DESIGN §7.2). The title goes to the
 * buyer, Active. The buyer's bank confirms the payment, the holder confirms receipt, and the
 * lender's one-time key signs if the title is pledged; the buyer does not sign. The buyer's bank
 * must still be a bank in the registry, which is a reference input. The transaction ends before
 * the listing expires, and is valid for two hours at most because three parties sign in turn.
 */
export async function buildConfirmRelease(
  ctx: BuildContext,
  request: ConfirmReleaseRequest,
): Promise<BuiltTx> {
  const purpose = "confirmRelease";
  const refuse = refuser(purpose);
  const paymentRef = requireHash(purpose, request.paymentRef, "the payment reference hash");
  const funding = sponsorFunding(ctx, purpose);

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind !== "Listed" || status.terms.settlement.kind !== "BankConfirmed")
    throw refuse("wrong-status", "the title is not listed for a bank-confirmed sale");
  const { pledge, terms } = status;
  const { buyerBank } = status.terms.settlement;

  const registry = await findRegistryUtxo(ctx);
  if (!registry.datum.banks.includes(buyerBank))
    throw refuse("not-in-registry", "the buyer's bank is no longer a bank in the registry");

  const next: TitleDatum = { ...title.datum, holder: terms.buyer, status: { kind: "Active" } };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
    endsBeforeMs: terms.expiresAt,
  });
  const signers: RequiredSigner[] = [
    { keyHash: buyerBank, role: "bank" },
    { keyHash: title.datum.holder, role: "holder" },
    ...(pledge ? [{ keyHash: pledge.lender, role: "lender" as const }] : []),
  ];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo, registry.utxo],
    compose: (tx) => {
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "ConfirmRelease", paymentRef }), encoded.json);
      referenceRegistry(tx, registry);
    },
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
      referenceInputs: [ctx.deployment.title.referenceScript, registry.ref],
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
