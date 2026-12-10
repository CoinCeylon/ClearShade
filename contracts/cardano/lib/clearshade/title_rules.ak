//// Rules of the `title` validator (DESIGN §5.4). The validator only calls these.
////
//// mint `Issue`: a registry carrier mints exactly one title, straight into the title script's
//// enterprise address (the mint-time invariant). `Retire` burns titles; the spend handler makes
//// sure a burned title is spent with `Surrender`.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use clearshade/redeemers.{Issue, Retire, TitleMint}
use clearshade/types.{Active, TitleDatum}
use clearshade/utils

/// The asset name of the title minted with `seed`: `blake2b_256(cbor(seed))`.
/// In Plutus V3 the seed serialises as `Constr 0 [B transaction_id, I output_index]`, with no
/// wrapper around the transaction ID. A UTxO is spent only once, so every name is unique.
pub fn title_asset_name(seed: OutputReference) -> AssetName {
  crypto.blake2b_256(cbor.serialise(seed))
}

/// The mint handler of the `title` policy `policy_id`.
///
/// `Issue { seed }`: `seed` is spent; exactly one token named `title_asset_name(seed)` is minted
/// and nothing else under the policy; exactly one output holds it, at the title script's
/// enterprise address, with only ADA beside it and an inline `TitleDatum` with `version = 1`,
/// `status = Active` and 32-byte commitments; the datum's `carrier` signs and is a carrier in the
/// registry found through the auth NFT. `holder` is not checked.
///
/// `Retire`: the policy has entries in the mint field and every quantity is -1.
pub fn mint(
  registry_policy: PolicyId,
  redeemer: TitleMint,
  policy_id: PolicyId,
  self: Transaction,
) -> Bool {
  when redeemer is {
    Issue { seed } -> {
      let name = title_asset_name(seed)
      let registry = utils.find_registry(self.reference_inputs, registry_policy)
      expect [out] = list.filter(
        self.outputs,
        fn(o) { assets.quantity_of(o.value, policy_id, name) > 0 },
      )
      expect InlineDatum(raw) = out.datum
      expect datum: TitleDatum = raw
      and {
        list.any(self.inputs, fn(i) { i.output_reference == seed })?,
        (dict.to_pairs(assets.tokens(self.mint, policy_id)) == [Pair(name, 1)])?,
        (out.address == utils.enterprise_script_address(policy_id))?,
        utils.is_ada_plus_token(out.value, policy_id, name)?,
        (datum.version == 1)?,
        (datum.status == Active)?,
        utils.signed_by(self, datum.carrier)?,
        pairs.has_key(registry.carriers, datum.carrier)?,
        utils.is_hash32(datum.bl_commitment)?,
        utils.is_hash32(datum.doc_commitment)?,
      }
    }
    Retire -> {
      let burned = dict.to_pairs(assets.tokens(self.mint, policy_id))
      and {
        (burned != [])?,
        list.all(burned, fn(entry) { entry.2nd == -1 })?,
      }
    }
  }
}
