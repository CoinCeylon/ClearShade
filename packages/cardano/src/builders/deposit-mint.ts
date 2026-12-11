import { findRegistryUtxo } from "../chain/find.js";
import { constr } from "../plutus-json.js";
import {
  assemble,
  finish,
  paymentKeyHash,
  referenceRegistry,
  refuser,
  requireKeyHash,
  sponsorFunding,
  withSponsor,
} from "./common.js";
import { DemoModeError, type BuildContext, type BuiltDepositTx, type RequiredSigner } from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type DepositMintRequest = {
  /** The minting bank's registry key hash: a bank in the registry. It signs. */
  bank: string;
  /** Where the tUSD-D goes: a test-network address of a key (the importer's wallet). */
  recipient: string;
  /** tUSD-D base units, above 0. */
  amount: bigint;
};

/**
 * Mints tUSD-D, the test token that stands in for a tokenised bank deposit (DESIGN §5.3), to one
 * recipient. A bank in the registry signs; the registry is a reference input; the fee sponsor
 * pays, and the recipient's output carries the minimum ADA beside the tokens.
 *
 * tUSD-D is a demo token: this is refused unless the service runs with `DEMO_MODE=true`.
 */
export async function buildDepositMint(
  ctx: BuildContext,
  request: DepositMintRequest,
): Promise<BuiltDepositTx> {
  const purpose = "depositMint";
  if (ctx.demoMode !== true) throw new DemoModeError(purpose);
  const refuse = refuser(purpose);
  const bank = requireKeyHash(purpose, request.bank, "the bank");
  const { amount, recipient } = request;
  if (typeof amount !== "bigint")
    throw refuse("bad-input", "the amount must be a bigint of tUSD-D base units");
  if (amount <= 0n) throw refuse("bad-input", "the amount must be above 0");
  if (paymentKeyHash(recipient) === undefined)
    throw refuse("bad-input", "the recipient is not a test-network address of a key");
  const funding = sponsorFunding(ctx, purpose);

  const registry = await findRegistryUtxo(ctx);
  if (!registry.datum.banks.includes(bank))
    throw refuse("not-in-registry", "the bank is not a bank in the registry");

  const { policyId, assetName, referenceScript, scriptSize } = ctx.deployment.deposit;
  const unit = `${policyId}${assetName}`;
  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  const signers: RequiredSigner[] = [{ keyHash: bank, role: "bank" }];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [registry.utxo],
    compose: (tx) => {
      tx.mintPlutusScriptV3()
        .mint(amount.toString(), policyId, assetName)
        .mintTxInReference(referenceScript.txHash, referenceScript.outputIndex, String(scriptSize), policyId)
        // The policy has no redeemer type: it ignores the redeemer.
        .mintRedeemerValue(constr(0), "JSON");
      referenceRegistry(tx, registry);
      // No lovelace is named: the output gets the minimum ADA its size needs.
      tx.txOut(recipient, [{ unit, quantity: amount.toString() }]);
    },
  });
  const base = finish(
    unsignedTx,
    view,
    {
      purpose,
      funding,
      validity,
      signers,
      titleAddress: ctx.deployment.title.address,
      titleInput: null,
      titleOutput: null,
      mint: { [unit]: amount },
      referenceInputs: [referenceScript, registry.ref],
      payments: [{ address: recipient, unit, quantity: amount, datumCbor: null }],
    },
    withSponsor(ctx, signers),
  );
  return { ...base, purpose, unit, amount };
}
