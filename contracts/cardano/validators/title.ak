//// The `title` multi-validator (DESIGN §5.4).
////
//// mint: `Issue` mints one title straight into this script's enterprise address; `Retire` burns.
//// spend: every rule on a title UTxO for its whole life. A UTxO without a datum, or with one
//// that is not a `TitleDatum`, cannot be spent.
//// Policy ID and script hash are the same, so every title lives at this script's own address.
////
//// The parameter order is part of the script hash and of the deploy script: `registry_policy`,
//// then `deposit_policy` (the tUSD-D policy).

use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use clearshade/fixtures
use clearshade/redeemers.{Issue, Retire, TitleAction, TitleMint}
use clearshade/testkit
use clearshade/title_rules
use clearshade/types.{TitleDatum}

validator title(registry_policy: PolicyId, deposit_policy: PolicyId) {
  mint(redeemer: TitleMint, policy_id: PolicyId, self: Transaction) {
    title_rules.mint(registry_policy, redeemer, policy_id, self)
  }

  spend(
    datum: Option<TitleDatum>,
    redeemer: TitleAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(d) = datum
    title_rules.spend(
      registry_policy,
      deposit_policy,
      d,
      redeemer,
      own_ref,
      self,
    )
  }

  else(_) {
    fail
  }
}

// --- Handler wiring (the rules themselves are tested in clearshade/tests/title_mint and
// clearshade/tests/title_spend) ---

test title_issue_through_handler_ok() {
  title.mint(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Issue { seed: fixtures.seed },
    fixtures.title_policy,
    testkit.issue_tx(fixtures.seed, fixtures.title_active),
  )
}

test title_retire_through_handler_ok() {
  title.mint(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Retire,
    fixtures.title_policy,
    testkit.retire_tx(fixtures.seed, fixtures.title_active),
  )
}

test title_mint_rejects_empty_transaction() fail {
  title.mint(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Issue { seed: fixtures.seed },
    fixtures.title_policy,
    transaction.placeholder,
  )
}

/// The handler reads the registry policy from its first parameter, not its second.
test title_mint_uses_first_parameter_as_registry() fail {
  title.mint(
    fixtures.deposit_policy,
    fixtures.registry_policy,
    Issue { seed: fixtures.seed },
    fixtures.title_policy,
    testkit.issue_tx(fixtures.seed, fixtures.title_active),
  )
}

test title_transfer_through_handler_ok() {
  let s = testkit.transfer()
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// The handler returns what the rules return: a Transfer the holder did not sign.
test title_spend_refusal_through_handler() {
  let s = testkit.signed_by_only(testkit.transfer(), [testkit.fee_sponsor])
  !title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// A UTxO at the script address without a datum cannot be spent.
test title_spend_without_datum_fails() fail {
  let s = testkit.transfer()
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    None,
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// The handler passes on the out-ref it is given: the fee sponsor's input is not a title.
test title_spend_uses_given_out_ref() fail {
  let s = testkit.transfer()
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    testkit.wallet_ref(),
    s.tx,
  )
}

/// The handler hands `deposit_policy` to the rules: a Buy paid in tUSD-D of that policy passes.
test title_buy_through_handler_ok() {
  let s = testkit.buy(True)
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// The handler hands `registry_policy` to the rules: the buyer's bank is found in the registry.
test title_confirm_release_through_handler_ok() {
  let s = testkit.confirm_release(True)
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

test title_surrender_through_handler_ok() {
  let s = testkit.surrender()
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// With the two parameters the other way round, the tUSD-D payment is not recognised.
test title_spend_parameter_order_matters() {
  let s = testkit.buy(True)
  !title.spend(
    fixtures.deposit_policy,
    fixtures.registry_policy,
    Some(s.datum),
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}
