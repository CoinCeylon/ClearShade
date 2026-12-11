import { findRegistryUtxo, findTitleUtxo, type RegistryUtxo } from "../chain/find.js";
import { encodeTitleAction } from "../codecs/redeemers.js";
import type { SaleTerms, Settlement, TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  expectedSpend,
  referenceRegistry,
  refuser,
  requireCollateral,
  requireHash,
  requireKeyHash,
  spendTitle,
  titleDatumCbor,
} from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type ListRequest = {
  titleId: string;
  terms: SaleTerms;
  /**
   * Must be exactly true to list a pledged title for an atomic swap with a lender's amount of 0.
   * The validator allows it when the lender signs, but the sale would then pay the lender nothing
   * and the pledge would end with it, so it is never built unless the caller says it is meant.
   */
  lenderWaivesProceeds?: boolean;
};

/**
 * List: an Active or Pledged title is offered to one buyer (DESIGN §5.4, `List`). A pledge is
 * carried over unchanged. The transaction ends before the listing expires. Signers: the holder,
 * the lender if the title is pledged, and the fee sponsor.
 *
 * Settlement by atomic swap states a price and the lender's share in tUSD-D. Bank-confirmed
 * settlement states only the buyer's bank, which must be a bank in the registry (the registry is
 * then a reference input), and a hash of the terms.
 */
export async function buildList(ctx: BuildContext, request: ListRequest): Promise<BuiltTx> {
  const purpose = "list";
  const refuse = refuser(purpose);
  const buyer = requireKeyHash(purpose, request.terms.buyer, "the buyer");
  if (typeof request.terms.expiresAt !== "bigint")
    throw refuse("bad-input", "expiresAt must be a bigint of POSIX milliseconds");
  const collateral = requireCollateral(purpose, ctx.sponsor.collateral, "the fee sponsor's");

  const title = await findTitleUtxo(ctx, request.titleId);
  const { status } = title.datum;
  if (status.kind === "Listed")
    throw refuse("wrong-status", "the title is already Listed: cancel that listing first");
  const pledge = status.kind === "Pledged" ? status.pledge : null;
  if (buyer === title.datum.holder) throw refuse("same-party", "the buyer already holds the title");

  let settlement: Settlement;
  let registry: RegistryUtxo | null = null;
  if (request.terms.settlement.kind === "AtomicSwap") {
    const { price, lenderAmount } = request.terms.settlement;
    if (typeof price !== "bigint" || typeof lenderAmount !== "bigint")
      throw refuse("bad-input", "the price and the lender's amount must be bigints of tUSD-D base units");
    if (price <= 0n) throw refuse("bad-terms", "the price must be above 0");
    if (lenderAmount < 0n || lenderAmount > price)
      throw refuse("bad-terms", "the lender's amount must be between 0 and the price");
    if (pledge === null && lenderAmount !== 0n)
      throw refuse("bad-terms", "the lender's amount must be 0 for a title that is not pledged");
    if (pledge !== null && lenderAmount === 0n && request.lenderWaivesProceeds !== true)
      throw refuse(
        "bad-terms",
        "the title is pledged and the lender's amount is 0: this sale would pay the lender nothing. " +
          "If that is meant, say so with lenderWaivesProceeds",
      );
    if (request.lenderWaivesProceeds === true && !(pledge !== null && lenderAmount === 0n))
      throw refuse(
        "bad-terms",
        "lenderWaivesProceeds is only for a pledged title with a lender's amount of 0",
      );
    settlement = { kind: "AtomicSwap", price, lenderAmount };
  } else if (request.terms.settlement.kind === "BankConfirmed") {
    const buyerBank = requireKeyHash(purpose, request.terms.settlement.buyerBank, "the buyer's bank");
    const termsHash = requireHash(purpose, request.terms.settlement.termsHash, "the terms hash");
    registry = await findRegistryUtxo(ctx);
    if (!registry.datum.banks.includes(buyerBank))
      throw refuse("not-in-registry", "the buyer's bank is not a bank in the registry");
    settlement = { kind: "BankConfirmed", buyerBank, termsHash };
  } else {
    throw refuse("bad-input", "the settlement must be AtomicSwap or BankConfirmed");
  }

  const terms: SaleTerms = { buyer, expiresAt: request.terms.expiresAt, settlement };
  const next: TitleDatum = { ...title.datum, status: { kind: "Listed", pledge, terms } };
  const encoded = titleDatumCbor(next);
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
    endsBeforeMs: terms.expiresAt,
  });
  const signers: RequiredSigner[] = [
    { keyHash: title.datum.holder, role: "holder" },
    ...(pledge ? [{ keyHash: pledge.lender, role: "lender" as const }] : []),
  ];
  const funding = { address: ctx.sponsor.address, utxos: ctx.sponsor.utxos, collateral };
  const usedRegistry = registry;

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo, ...(usedRegistry ? [usedRegistry.utxo] : [])],
    compose: (tx) => {
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "List", terms }), encoded.json);
      if (usedRegistry) referenceRegistry(tx, usedRegistry);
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
      referenceInputs: [ctx.deployment.title.referenceScript, ...(usedRegistry ? [usedRegistry.ref] : [])],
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
