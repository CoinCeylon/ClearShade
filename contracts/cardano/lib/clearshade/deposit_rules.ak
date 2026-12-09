//// Rules of the `deposit` minting policy for tUSD-D (DESIGN §5.3).
////
//// Mint (positive quantity): a bank in the real registry signs. The registry is read from a
//// reference input that holds the auth NFT, so a copy without the NFT counts for nothing.
//// Burn (negative quantity): always allowed, with no signature and no registry, so a lender can
//// burn repayments in place at a one-time address (DESIGN §5.5) and a registry update can never
//// trap them. The ledger already makes sure burned tokens come from the inputs.
//// Under this policy only the asset name `tUSD-D` is ever minted or burned.

use aiken/collection/dict
use aiken/collection/list
use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use clearshade/utils

/// The transaction mints or burns tUSD-D, and only tUSD-D, under `policy_id` as the rules allow.
pub fn mint_ok(
  registry_policy: PolicyId,
  policy_id: PolicyId,
  self: Transaction,
) -> Bool {
  when dict.to_pairs(assets.tokens(self.mint, policy_id)) is {
    [Pair(name, quantity)] ->
      if name != utils.deposit_asset_name {
        False
      } else if quantity > 0 {
        let registry = utils.find_registry(
          self.reference_inputs,
          registry_policy,
        )
        list.any(registry.banks, fn(bank) { utils.signed_by(self, bank) })
      } else {
        quantity < 0
      }
    _ -> False
  }
}
