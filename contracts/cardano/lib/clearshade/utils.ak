//// Helpers shared by every validator. Names are stable from #8 on.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use aiken/primitive/bytearray
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Input, Output, Transaction, ValidityRange}
use clearshade/types.{RegistryDatum}

/// Asset name of the registry auth NFT ("registry").
pub const registry_asset_name: AssetName = "registry"

/// Asset name of the test deposit token ("tUSD-D").
pub const deposit_asset_name: AssetName = "tUSD-D"

/// The datum of the one reference input that holds the registry auth NFT.
/// A copy of the registry without the NFT is ignored. Fails if there is none, or more than one.
pub fn find_registry(
  refs: List<Input>,
  registry_policy: PolicyId,
) -> RegistryDatum {
  expect [registry] = list.filter(
    refs,
    fn(i) {
      assets.quantity_of(i.output.value, registry_policy, registry_asset_name) == 1
    },
  )
  expect InlineDatum(data) = registry.output.datum
  expect datum: RegistryDatum = data
  datum
}

/// The transaction carries a signature from `key`.
pub fn signed_by(self: Transaction, key: VerificationKeyHash) -> Bool {
  list.has(self.extra_signatories, key)
}

/// The validity range ends at a finite time strictly before `deadline`.
pub fn valid_before(range: ValidityRange, deadline: Int) -> Bool {
  when range.upper_bound.bound_type is {
    Finite(t) ->
      if range.upper_bound.is_inclusive {
        t < deadline
      } else {
        t <= deadline
      }
    _ -> False
  }
}

/// The validity range starts at a finite time at or after `t`.
pub fn valid_from(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(l) -> l >= t
    _ -> False
  }
}

/// The validity range starts at a finite time strictly after `t`.
pub fn starts_after(range: ValidityRange, t: Int) -> Bool {
  when range.lower_bound.bound_type is {
    Finite(l) ->
      if range.lower_bound.is_inclusive {
        l > t
      } else {
        l >= t
      }
    _ -> False
  }
}

/// Without lovelace, the value is exactly one unit of `(policy, name)`.
pub fn is_ada_plus_token(
  value: assets.Assets,
  policy: PolicyId,
  name: AssetName,
) -> Bool {
  assets.flatten(assets.without_lovelace(value)) == [(policy, name, 1)]
}

/// The enterprise address of a script: payment credential `Script(hash)`, no staking part.
pub fn enterprise_script_address(hash: ScriptHash) -> Address {
  Address { payment_credential: Script(hash), stake_credential: None }
}

/// The output's payment credential is the key `key`, whatever its staking part.
pub fn pays_to_key(output: Output, key: VerificationKeyHash) -> Bool {
  output.address.payment_credential == VerificationKey(key)
}

/// The output's payment credential is the script `hash`, whatever its staking part.
pub fn has_script_credential(output: Output, hash: ScriptHash) -> Bool {
  output.address.payment_credential == Script(hash)
}

/// The bytes are exactly 32 long (blake2b-256 and SHA-256 outputs).
pub fn is_hash32(bytes: ByteArray) -> Bool {
  bytearray.length(bytes) == 32
}

/// No element appears twice.
pub fn all_unique(xs: List<a>) -> Bool {
  when xs is {
    [] -> True
    [x, ..rest] -> !list.has(rest, x) && all_unique(rest)
  }
}
