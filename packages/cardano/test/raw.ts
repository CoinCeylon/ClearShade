import type { MeshTxBuilder } from "@meshsdk/core";

import {
  encodeTitleDatum,
  PREPROD_SLOT_CONFIG,
  slotToPosixMs,
  type BuildContext,
  type PlutusJson,
  type TitleDatum,
  type TxView,
  type Validity,
} from "../src/index.js";
import { assemble, referenceRegistry, spendTitle, type Funding } from "../src/builders/common.js";
import { findRegistryUtxo, findTitleUtxo } from "../src/chain/find.js";
import { TIP, TITLE_ID } from "./chain-fixture.js";

/*
 * Transactions assembled as given, right or wrong, with the builders' own machinery and without
 * their checks. The builders refuse to build what the validator would refuse; this is the way to
 * put such a transaction before the validator all the same and see the validator refuse it.
 * Every script is still evaluated: `assemble` throws `ScriptEvaluationError` when one refuses.
 */

/** The validity range from one slot to another, on Preprod. */
export const range = (fromSlot: number, toSlot: number): Validity => ({
  fromSlot,
  toSlot,
  fromMs: slotToPosixMs(fromSlot, PREPROD_SLOT_CONFIG),
  toMs: slotToPosixMs(toSlot, PREPROD_SLOT_CONFIG),
});

export type RawSpend = {
  redeemer: PlutusJson;
  /** The datum of the continuing output, or null to make no output at the title script. */
  next: TitleDatum | null;
  /** The key hashes the body requires to sign. */
  signers: string[];
  /** From the tip for half an hour, unless given. */
  validity?: Validity;
  /** The fee sponsor pays, unless given. */
  funding?: Funding;
  /** Whether the registry is a reference input. */
  registry?: boolean;
  /** Anything else: payments, a mint, a second input. */
  more?: (tx: MeshTxBuilder) => void;
  titleId?: string;
};

/** Spends the title as given and returns the transaction, if every script accepts it. */
export async function rawSpend(
  ctx: BuildContext,
  spec: RawSpend,
): Promise<{ unsignedTx: string; view: TxView }> {
  const title = await findTitleUtxo(ctx, spec.titleId ?? TITLE_ID);
  const registry = spec.registry ? await findRegistryUtxo(ctx) : null;
  return assemble(ctx, {
    purpose: "transfer",
    funding: spec.funding ?? {
      address: ctx.sponsor.address,
      utxos: ctx.sponsor.utxos,
      collateral: ctx.sponsor.collateral,
    },
    validity: spec.validity ?? range(TIP, TIP + 1800),
    signers: spec.signers.map((keyHash) => ({ keyHash, role: "holder" })),
    known: [title.utxo, ...(registry ? [registry.utxo] : [])],
    compose: (tx) => {
      spendTitle(tx, ctx, title, spec.redeemer, spec.next === null ? null : encodeTitleDatum(spec.next));
      if (registry) referenceRegistry(tx, registry);
      spec.more?.(tx);
    },
  });
}
