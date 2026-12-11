import type { UTxO } from "@meshsdk/core";

import { constr } from "../plutus-json.js";
import type { OutputReference } from "../types.js";
import {
  assemble,
  enterpriseKeyAddress,
  finish,
  paymentKeyHash,
  refuser,
  sponsorFunding,
  withSponsor,
} from "./common.js";
import {
  ChainStateError,
  DemoModeError,
  type BuildContext,
  type BuiltDepositTx,
  type RequiredSigner,
} from "./types.js";
import { validityFor, windowFor } from "./validity.js";

export type DepositBurnRequest = {
  /** The one output at a lender's one-time address that holds the tUSD-D of one repayment. */
  utxo: OutputReference;
};

const quantityOf = (utxo: UTxO, unit: string): bigint =>
  utxo.output.amount.reduce((sum, asset) => (asset.unit === unit ? sum + BigInt(asset.quantity) : sum), 0n);

/**
 * Burns the tUSD-D a lender received at a one-time address, where it lies (DESIGN §5.5): the
 * repayment is never swept to an address that could be known as a bank's. All of the output's
 * tUSD-D is burned; the ADA that travelled with it goes to the fee sponsor's change and nowhere
 * else. The one-time key signs, because its output is spent, and the fee sponsor pays.
 *
 * One transaction frees one output of one one-time address. Outputs of two one-time addresses in
 * one transaction would link two loans, so the request takes a single output, and every output
 * the fee sponsor reserved must sit at the fee sponsor's own address.
 *
 * tUSD-D is a demo token: this is refused unless the service runs with `DEMO_MODE=true`.
 */
export async function buildDepositBurn(
  ctx: BuildContext,
  request: DepositBurnRequest,
): Promise<BuiltDepositTx> {
  const purpose = "depositBurn";
  if (ctx.demoMode !== true) throw new DemoModeError(purpose);
  const refuse = refuser(purpose);
  const funding = sponsorFunding(ctx, purpose);
  const stray = funding.utxos.find((utxo) => utxo.output.address !== funding.address);
  if (stray)
    throw refuse(
      "bad-funds",
      `the reserved output ${stray.input.txHash}#${stray.input.outputIndex} is not at the fee sponsor's address: ` +
        "a burn never spends the outputs of a second address",
    );

  const { policyId, assetName, referenceScript, scriptSize } = ctx.deployment.deposit;
  const unit = `${policyId}${assetName}`;
  const { txHash, outputIndex } = request.utxo;
  // A provider may answer with every output of the transaction: only the one asked for counts.
  const [utxo] = (await ctx.provider.fetchUTxOs(txHash, outputIndex)).filter(
    (candidate) => candidate.input.txHash === txHash && candidate.input.outputIndex === outputIndex,
  );
  if (!utxo)
    throw new ChainStateError(
      `the output ${txHash}#${outputIndex} is not on the chain: spent, or never made`,
    );

  const oneTimeKey = paymentKeyHash(utxo.output.address);
  if (oneTimeKey === undefined || enterpriseKeyAddress(oneTimeKey) !== utxo.output.address)
    throw refuse("bad-burn-utxo", "the output is not at a key's address without a staking part");
  if (utxo.output.address === funding.address)
    throw refuse(
      "bad-burn-utxo",
      "the output is at the fee sponsor's own address, not at a one-time address",
    );
  const amount = quantityOf(utxo, unit);
  if (amount <= 0n) throw refuse("bad-burn-utxo", "the output holds no tUSD-D");
  if (utxo.output.amount.some((asset) => asset.unit !== unit && asset.unit !== "lovelace"))
    throw refuse("bad-burn-utxo", "the output holds another token beside tUSD-D");
  if (utxo.output.scriptRef) throw refuse("bad-burn-utxo", "the output carries a reference script");

  const validity = validityFor(purpose, await ctx.provider.tipSlot(), ctx.slotConfig, {
    windowMs: windowFor(purpose, ctx.validityWindows),
  });
  // The policy lets anyone burn: the body requires no signer. The one-time key signs all the
  // same, since an output at its address is spent.
  const signers: RequiredSigner[] = [];

  const { unsignedTx, view } = await assemble(ctx, {
    purpose,
    funding,
    validity,
    signers,
    known: [utxo],
    compose: (tx) => {
      tx.txIn(txHash, outputIndex, utxo.output.amount, utxo.output.address, 0)
        .mintPlutusScriptV3()
        .mint((-amount).toString(), policyId, assetName)
        .mintTxInReference(referenceScript.txHash, referenceScript.outputIndex, String(scriptSize), policyId)
        .mintRedeemerValue(constr(0), "JSON");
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
      burnInput: request.utxo,
      titleOutput: null,
      mint: { [unit]: -amount },
      referenceInputs: [referenceScript],
      // No payment: every output is the fee sponsor's change.
      payments: [],
    },
    withSponsor(ctx, [{ keyHash: oneTimeKey, role: "lender" }]),
  );
  return { ...base, purpose, unit, amount };
}
