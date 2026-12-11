import { findTitleUtxo } from "../chain/find.js";
import { encodeTitleAction, encodeTitleMint } from "../codecs/redeemers.js";
import { assemble, builtTx, refuser, spendTitle, sponsorFunding, withSponsor } from "./common.js";
import type { BuildContext, BuiltTx, RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type SurrenderRequest = { titleId: string };

/**
 * Surrender: the goods are released and the title ends (DESIGN §5.4). An Active title is spent
 * with `Surrender` and its token is burned with `Retire`, both through the one reference script.
 * The mint field holds exactly this title's token at -1 and nothing else under the policy. No
 * output goes to the title script; the ADA that was locked with the title goes to the fee
 * sponsor's change. Signers: the holder and the carrier that issued the title.
 */
export async function buildSurrender(ctx: BuildContext, request: SurrenderRequest): Promise<BuiltTx> {
  const purpose = "surrender";
  const refuse = refuser(purpose);
  const funding = sponsorFunding(ctx, purpose);

  const title = await findTitleUtxo(ctx, request.titleId);
  if (title.datum.status.kind !== "Active")
    throw refuse(
      "wrong-status",
      `the title is ${title.datum.status.kind}: only a title that is neither pledged nor listed can be surrendered`,
    );

  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  const { holder, carrier } = title.datum;
  // A carrier that holds its own title signs once.
  const signers: RequiredSigner[] = [
    { keyHash: holder, role: "holder" },
    ...(carrier === holder ? [] : [{ keyHash: carrier, role: "carrier" as const }]),
  ];
  const { referenceScript, scriptSize, policyId, address } = ctx.deployment.title;

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [title.utxo],
    compose: (tx) => {
      spendTitle(tx, ctx, title, encodeTitleAction({ kind: "Surrender" }), null);
      tx.mintPlutusScriptV3()
        .mint("-1", policyId, title.titleId)
        .mintTxInReference(referenceScript.txHash, referenceScript.outputIndex, String(scriptSize), policyId)
        .mintRedeemerValue(encodeTitleMint({ kind: "Retire" }), "JSON");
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
      titleAddress: address,
      titleInput: { ref: title.ref, address: title.utxo.output.address, lovelace: title.lovelace },
      titleOutput: null,
      mint: { [title.unit]: -1n },
      referenceInputs: [referenceScript],
      payments: [],
    },
    {
      titleId: title.titleId,
      titleUnit: title.unit,
      expectedTitleDatum: null,
      requiredSigners: withSponsor(ctx, signers),
    },
  );
}
