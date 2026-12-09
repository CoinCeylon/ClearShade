//// The `registry` multi-validator (DESIGN §5.2).
////
//// mint: a one-shot auth NFT, possible only in the transaction that spends `seed`.
//// spend: the registry UTxO holding that NFT, updated by a threshold of admins.
//// Policy ID and script hash are the same, so the NFT lives at this script's own address.

use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use clearshade/fixtures
use clearshade/redeemers.{Bootstrap, RegistryAction, RegistryMint, Update}
use clearshade/registry_rules
use clearshade/types.{RegistryDatum}

validator registry(seed: OutputReference) {
  mint(_redeemer: RegistryMint, policy_id: PolicyId, self: Transaction) {
    registry_rules.bootstrap_ok(seed, policy_id, self)
  }

  spend(
    datum: Option<RegistryDatum>,
    _redeemer: RegistryAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    registry_rules.update_ok(d, own_ref, self)
  }

  else(_) {
    fail
  }
}

// --- Handler wiring (the rules themselves are tested in clearshade/tests/registry) ---

test registry_spend_without_datum_fails() fail {
  registry.spend(
    fixtures.seed,
    None,
    Update,
    fixtures.out_ref(0),
    transaction.placeholder,
  )
}

test registry_mint_rejects_empty_transaction() fail {
  registry.mint(
    fixtures.seed,
    Bootstrap,
    fixtures.registry_policy,
    transaction.placeholder,
  )
}
