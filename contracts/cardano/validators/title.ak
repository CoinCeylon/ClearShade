//// The `title` multi-validator (DESIGN §5.4).
////
//// mint: `Issue` mints one title straight into this script's enterprise address; `Retire` burns.
//// spend: every rule on a title UTxO for its whole life (from #21 on).
//// Policy ID and script hash are the same, so every title lives at this script's own address.
////
//// The parameter order is part of the script hash and of the deploy script: `registry_policy`,
//// then `deposit_policy` (the tUSD-D policy).

use cardano/assets.{PolicyId}
use cardano/transaction.{OutputReference, Transaction}
use clearshade/fixtures
use clearshade/redeemers.{Issue, Retire, TitleAction, TitleMint, Transfer}
use clearshade/testkit
use clearshade/title_rules
use clearshade/types.{TitleDatum}

validator title(registry_policy: PolicyId, deposit_policy: PolicyId) {
  mint(redeemer: TitleMint, policy_id: PolicyId, self: Transaction) {
    title_rules.mint(registry_policy, redeemer, policy_id, self)
  }

  spend(
    _datum: Option<TitleDatum>,
    _redeemer: TitleAction,
    _own_ref: OutputReference,
    _self: Transaction,
  ) {
    todo @"S21"
  }

  else(_) {
    fail
  }
}

// --- Handler wiring (the rules themselves are tested in clearshade/tests/title_mint) ---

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

/// Until the spend rules land (#21) the spend handler halts, so no title can leave the script.
test title_spend_halts_until_built() fail {
  title.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    Some(fixtures.title_active),
    Transfer { new_holder: fixtures.importer },
    fixtures.out_ref(10),
    transaction.placeholder,
  )
}
