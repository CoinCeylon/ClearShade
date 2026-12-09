//// Rules of the `registry` validator (DESIGN §5.2). The validator only calls these.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use clearshade/types.{RegistryDatum}
use clearshade/utils

/// The datum is well formed: `1 <= threshold <= length(admins)`, and no admin key,
/// bank key, carrier key or carrier code appears twice.
pub fn datum_valid(d: RegistryDatum) -> Bool {
  and {
    d.threshold >= 1,
    d.threshold <= list.length(d.admins),
    utils.all_unique(d.admins),
    utils.all_unique(d.banks),
    utils.all_unique(pairs.keys(d.carriers)),
    utils.all_unique(pairs.values(d.carriers)),
  }
}

/// The output carries an inline datum that decodes to a valid `RegistryDatum`.
/// A datum hash or no datum gives False. Inline data that is not a `RegistryDatum` fails.
fn has_valid_registry_datum(output: Output) -> Bool {
  when output.datum is {
    InlineDatum(data) -> {
      expect d: RegistryDatum = data
      datum_valid(d)
    }
    _ -> False
  }
}

/// mint `Bootstrap`: the seed is spent, exactly one "registry" token is minted under
/// `policy_id` and nothing else, and the single output holding it sits at the
/// registry's enterprise address with only ADA beside it and a valid inline datum.
pub fn bootstrap_ok(
  seed: OutputReference,
  policy_id: PolicyId,
  self: Transaction,
) -> Bool {
  let seed_spent = list.any(self.inputs, fn(i) { i.output_reference == seed })
  let minted_once = dict.to_pairs(assets.tokens(self.mint, policy_id)) == [
    Pair(utils.registry_asset_name, 1),
  ]
  let holders = list.filter(
    self.outputs,
    fn(o) {
      assets.quantity_of(o.value, policy_id, utils.registry_asset_name) > 0
    },
  )
  when holders is {
    [out] -> and {
        seed_spent,
        minted_once,
        out.address == utils.enterprise_script_address(policy_id),
        utils.is_ada_plus_token(out.value, policy_id, utils.registry_asset_name),
        has_valid_registry_datum(out),
      }
    _ -> False
  }
}

/// spend `Update`: at least `threshold` of the current admins sign, exactly one output
/// continues at the same address with the auth NFT and only ADA, its inline datum is
/// valid, and nothing is minted or burned under the registry policy.
pub fn update_ok(
  d: RegistryDatum,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  expect Some(own_input) = transaction.find_input(self.inputs, own_ref)
  expect Script(own_hash) = own_input.output.address.payment_credential
  let signatures = list.count(d.admins, fn(a) { utils.signed_by(self, a) })
  let continuing = list.filter(
    self.outputs,
    fn(o) { o.address == own_input.output.address },
  )
  when continuing is {
    [out] -> and {
        signatures >= d.threshold,
        utils.is_ada_plus_token(out.value, own_hash, utils.registry_asset_name),
        has_valid_registry_datum(out),
        dict.is_empty(assets.tokens(self.mint, own_hash)),
      }
    _ -> False
  }
}
