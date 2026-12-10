import { findRegistryUtxo } from "../chain/find.js";
import { encodeTitleMint } from "../codecs/redeemers.js";
import { titleAssetName } from "../codecs/output-reference.js";
import { TITLE_DATUM_VERSION } from "../codecs/title.js";
import type { OutputReference, TitleDatum } from "../types.js";
import {
  assemble,
  builtTx,
  referenceRegistry,
  refuser,
  requireCollateral,
  requireHash,
  requireKeyHash,
  TITLE_LOVELACE,
  titleDatumCbor,
} from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type IssueRequest = {
  /** The issuing carrier's key hash: a carrier in the registry. It signs. */
  carrier: string;
  /** The first holder's key hash (the exporter). */
  holder: string;
  /** 32 bytes: the commitment to the bill number. */
  blCommitment: string;
  /** 32 bytes: the commitment to the bill of lading document. */
  docCommitment: string;
};

/**
 * Issue: the carrier mints one title straight into the title script's enterprise address
 * (DESIGN §5.4, mint `Issue`).
 *
 * The seed is the first output the caller reserved for this transaction. It is spent, and the
 * title's name is the hash of its reference, so no two titles share a name. The registry is a
 * reference input. Signers: the carrier and the fee sponsor.
 */
export async function buildIssue(ctx: BuildContext, request: IssueRequest): Promise<BuiltTx> {
  const purpose = "issue";
  const refuse = refuser(purpose);
  const carrier = requireKeyHash(purpose, request.carrier, "the carrier");
  // The validator does not look at the holder: a holder that is not a key hash would be stuck.
  const holder = requireKeyHash(purpose, request.holder, "the holder");
  const blCommitment = requireHash(purpose, request.blCommitment, "the bill-number commitment");
  const docCommitment = requireHash(purpose, request.docCommitment, "the document commitment");
  const collateral = requireCollateral(purpose, ctx.sponsor.collateral, "the fee sponsor's");
  const [seedUtxo, ...others] = ctx.sponsor.utxos;
  if (!seedUtxo)
    throw refuse("bad-funds", "no output is reserved for this transaction: the first one is the seed");

  const registry = await findRegistryUtxo(ctx);
  if (!registry.datum.carriers.some((entry) => entry.keyHash === carrier))
    throw refuse("not-in-registry", "the carrier is not a carrier in the registry");

  const seed: OutputReference = { txHash: seedUtxo.input.txHash, outputIndex: seedUtxo.input.outputIndex };
  const titleId = titleAssetName(seed);
  const { title } = ctx.deployment;
  const unit = `${title.policyId}${titleId}`;
  const datum: TitleDatum = {
    version: TITLE_DATUM_VERSION,
    carrier,
    blCommitment,
    docCommitment,
    holder,
    status: { kind: "Active" },
  };
  const encoded = titleDatumCbor(datum);
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  const signers: RequiredSigner[] = [{ keyHash: carrier, role: "carrier" }];
  const funding = { address: ctx.sponsor.address, utxos: [seedUtxo, ...others], collateral };

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [registry.utxo],
    selectFrom: others,
    compose: (tx) => {
      tx.txIn(seed.txHash, seed.outputIndex, seedUtxo.output.amount, seedUtxo.output.address, 0)
        .mintPlutusScriptV3()
        .mint("1", title.policyId, titleId)
        .mintTxInReference(
          title.referenceScript.txHash,
          title.referenceScript.outputIndex,
          String(title.scriptSize),
          title.policyId,
        )
        .mintRedeemerValue(encodeTitleMint({ kind: "Issue", seed }), "JSON");
      referenceRegistry(tx, registry);
      // The enterprise address: the validator refuses a mint into any other.
      tx.txOut(title.address, [
        { unit: "lovelace", quantity: TITLE_LOVELACE.toString() },
        { unit, quantity: "1" },
      ]).txOutInlineDatumValue(encoded.json, "JSON");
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
      titleAddress: title.address,
      titleInput: null,
      seed,
      titleOutput: { address: title.address, unit, minLovelace: TITLE_LOVELACE, datumCbor: encoded.cbor },
      mint: { [unit]: 1n },
      referenceInputs: [title.referenceScript, registry.ref],
      payments: [],
    },
    {
      titleId,
      titleUnit: unit,
      expectedTitleDatum: datum,
      requiredSigners: [...signers, { keyHash: ctx.sponsor.keyHash, role: "feeSponsor" }],
    },
  );
}
