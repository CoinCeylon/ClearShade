//// The `deposit` minting policy for tUSD-D, the test token that stands in for a tokenised bank
//// deposit in Mode B settlement (DESIGN §5.3). A test token, never deployed outside Preprod or a
//// local devnet.
////
//// mint: banks in the registry mint; anyone holding tUSD-D may burn it.
//// There is no redeemer type: the handler takes `Data` and ignores it. Builders pass `Constr 0 []`.

use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}
use clearshade/deposit_rules
use clearshade/fixtures

validator deposit(registry_policy: PolicyId) {
  mint(_redeemer: Data, policy_id: PolicyId, self: Transaction) {
    deposit_rules.mint_ok(registry_policy, policy_id, self)
  }

  else(_) {
    fail
  }
}

// --- Handler wiring (the rules themselves are tested in clearshade/tests/deposit) ---

test deposit_mint_rejects_empty_transaction() {
  !deposit.mint(
    fixtures.registry_policy,
    Void,
    fixtures.deposit_policy,
    transaction.placeholder,
  )
}

test deposit_burn_through_handler_ok() {
  deposit.mint(
    fixtures.registry_policy,
    Void,
    fixtures.deposit_policy,
    Transaction {
      ..transaction.placeholder,
      mint: assets.from_asset(fixtures.deposit_policy, "tUSD-D", -1),
    },
  )
}
