import { findTitleUtxo } from "../chain/find.js";
import { encodeOutputReference } from "../codecs/output-reference.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import { toCbor } from "../plutus-cbor.js";
import type { TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  enterpriseKeyAddress,
  expectedSpend,
  paymentKeyHash,
  refuser,
  requireCollateral,
  spendTitle,
  titleDatumCbor,
  type Expected,
} from "./common.js";
import type { BuildContext, BuiltTx, Payer, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type BuyRequest = {
  titleId: string;
  /** The importer's wallet: it pays the price, the fee and the collateral. */
  payer: Payer;
};

/**
 * Buy: the buyer named in an atomic-swap listing pays and becomes the holder in one transaction
 * (DESIGN §5.4, `Buy`, and §7.2).
 *
 * Outputs, in this order: the title, Active, held by the buyer; the lender's share, if any, to
 * the lender's one-time key; the rest, if any, to the seller's key; then the buyer's change. Each
 * payment holds exactly its amount of tUSD-D and carries the spent title's output reference as
 * its inline datum, so one payment cannot settle two listings. The transaction ends before the
 * listing expires.
 *
 * The importer's wallet pays for everything: no output of the fee sponsor is spent or put up, and
 * the only signer is the buyer.
 */
export async function buildBuy(ctx: BuildContext, request: BuyRequest): Promise<BuiltTx> {
  const purpose = "buy";
  const refuse = refuser(purpose);
  const { payer } = request;
  const buyer = paymentKeyHash(payer.address);
  if (!buyer) throw refuse("bad-input", "the payer's address is not a test-network address of a key");
  const collateral = requireCollateral(purpose, payer.collateral, "the payer's");

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind !== "Listed" || status.terms.settlement.kind !== "AtomicSwap")
    throw refuse("not-for-sale", "the title is not offered for a payment in tUSD-D");
  const { pledge, terms } = status;
  const { price, lenderAmount } = status.terms.settlement;
  if (terms.buyer !== buyer)
    throw refuse("not-the-buyer", "the title is offered to another key than the payer's");
  // The validator refuses a listing that breaks these; a datum that does is not one to pay against.
  if (price <= 0n || lenderAmount < 0n || lenderAmount > price || (lenderAmount > 0n && pledge === null))
    throw refuse("bad-terms", "the listing's price and lender's amount break the listing rules");
  const sellerAmount = price - lenderAmount;

  const next: TitleDatum = { ...title.datum, holder: buyer, status: { kind: "Active" } };
  const encoded = titleDatumCbor(next);
  const tag = encodeOutputReference(title.ref);
  const tagCbor = toCbor(tag);
  const tusd = `${ctx.deployment.deposit.policyId}${ctx.deployment.deposit.assetName}`;
  const payments: Expected["payments"] = [
    ...(lenderAmount > 0n && pledge
      ? [
          {
            address: enterpriseKeyAddress(pledge.lender),
            unit: tusd,
            quantity: lenderAmount,
            datumCbor: tagCbor,
          },
        ]
      : []),
    ...(sellerAmount > 0n
      ? [
          {
            address: enterpriseKeyAddress(title.datum.holder),
            unit: tusd,
            quantity: sellerAmount,
            datumCbor: tagCbor,
          },
        ]
      : []),
  ];

  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
    endsBeforeMs: terms.expiresAt,
  });
  const signers: RequiredSigner[] = [{ keyHash: buyer, role: "buyer" }];
  const funding = { address: payer.address, utxos: payer.utxos, collateral };

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => {
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Buy" }), encoded.json);
      // No lovelace is named: each payment gets the minimum ADA its size needs.
      for (const payment of payments)
        tx.txOut(payment.address, [
          { unit: payment.unit, quantity: payment.quantity.toString() },
        ]).txOutInlineDatumValue(tag, "JSON");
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
      referenceInputs: [ctx.deployment.title.referenceScript],
      payments,
    },
    // The buyer alone: the fee sponsor has no part in a Buy.
    { titleId: title.titleId, titleUnit: title.unit, expectedTitleDatum: next, requiredSigners: signers },
  );
}
