//// Tests for `clearshade/registry_rules` (DESIGN §5.2). Names are stable: #23 lists them.
//// Every value comes from `clearshade/fixtures`.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, OutputReference, Transaction,
}
use clearshade/fixtures
use clearshade/registry_rules
use clearshade/types.{RegistryDatum}
use clearshade/utils

// --- Builders ----------------------------------------------------------------

/// 2 ADA plus the auth NFT.
fn nft_value() -> assets.Assets {
  assets.from_lovelace(2_000_000)
    |> assets.add(fixtures.registry_policy, utils.registry_asset_name, 1)
}

fn registry_address() -> Address {
  utils.enterprise_script_address(fixtures.registry_policy)
}

/// An output at the registry address with the given value and inline datum.
fn registry_output(value: assets.Assets, datum: RegistryDatum) -> Output {
  Output {
    address: registry_address(),
    value,
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The wallet UTxO named by `fixtures.seed`.
fn seed_input() -> Input {
  Input {
    output_reference: fixtures.seed,
    output: fixtures.key_output(
      fixtures.admin_1,
      assets.from_lovelace(10_000_000),
    ),
  }
}

fn mint_one() -> assets.Assets {
  assets.from_asset(fixtures.registry_policy, utils.registry_asset_name, 1)
}

/// A valid Bootstrap transaction.
fn bootstrap_tx() -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [seed_input()],
    mint: mint_one(),
    outputs: [registry_output(nft_value(), fixtures.registry_datum)],
  }
}

fn bootstrap(self: Transaction) -> Bool {
  registry_rules.bootstrap_ok(fixtures.seed, fixtures.registry_policy, self)
}

fn bootstrap_with_datum(d: RegistryDatum) -> Bool {
  bootstrap(
    Transaction { ..bootstrap_tx(), outputs: [registry_output(nft_value(), d)] },
  )
}

/// The output reference of `fixtures.registry_input()`.
fn registry_ref() -> OutputReference {
  fixtures.registry_input().output_reference
}

/// An Update transaction that spends the registry and writes `new_datum`, signed by `signers`.
fn update_tx(
  new_datum: RegistryDatum,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [fixtures.registry_input()],
    outputs: [registry_output(nft_value(), new_datum)],
    extra_signatories: signers,
  }
}

fn update(self: Transaction) -> Bool {
  registry_rules.update_ok(fixtures.registry_datum, registry_ref(), self)
}

/// The demo datum with one more bank: a typical update.
fn added_bank() -> RegistryDatum {
  RegistryDatum {
    ..fixtures.registry_datum,
    version: 2,
    banks: [fixtures.lender, fixtures.bank_c, fixtures.stranger],
  }
}

fn two_admins() -> List<VerificationKeyHash> {
  [fixtures.admin_1, fixtures.admin_2]
}

// --- datum_valid -------------------------------------------------------------

test datum_valid_accepts_demo_datum() {
  registry_rules.datum_valid(fixtures.registry_datum)
}

test datum_valid_accepts_single_admin() {
  registry_rules.datum_valid(
    RegistryDatum {
      ..fixtures.registry_datum,
      admins: [fixtures.admin_1],
      threshold: 1,
    },
  )
}

// --- mint Bootstrap ----------------------------------------------------------

test bootstrap_ok() {
  bootstrap(bootstrap_tx())
}

test bootstrap_without_seed_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      inputs: [Input { ..seed_input(), output_reference: fixtures.out_ref(5) }],
    },
  )
}

test bootstrap_two_tokens_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      mint: assets.from_asset(
        fixtures.registry_policy,
        utils.registry_asset_name,
        2,
      ),
      outputs: [
        registry_output(
          assets.add(
            nft_value(),
            fixtures.registry_policy,
            utils.registry_asset_name,
            1,
          ),
          fixtures.registry_datum,
        ),
      ],
    },
  )
}

test bootstrap_wrong_asset_name_fails() {
  let value = assets.from_lovelace(2_000_000)
    |> assets.add(fixtures.registry_policy, "registri", 1)
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      mint: assets.from_asset(fixtures.registry_policy, "registri", 1),
      outputs: [registry_output(value, fixtures.registry_datum)],
    },
  )
}

test bootstrap_extra_asset_name_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      mint: assets.add(mint_one(), fixtures.registry_policy, "extra", 1),
      outputs: [
        registry_output(nft_value(), fixtures.registry_datum),
        fixtures.key_output(
          fixtures.admin_1,
          assets.from_asset(fixtures.registry_policy, "extra", 1),
        ),
      ],
    },
  )
}

test bootstrap_to_wallet_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      outputs: [
        Output {
          ..fixtures.key_output(fixtures.admin_1, nft_value()),
          datum: InlineDatum(fixtures.registry_datum),
        },
      ],
    },
  )
}

test bootstrap_to_staked_script_address_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      outputs: [
        Output {
          ..registry_output(nft_value(), fixtures.registry_datum),
          address: Address {
            payment_credential: Script(fixtures.registry_policy),
            stake_credential: Some(Inline(VerificationKey(fixtures.stake_key))),
          },
        },
      ],
    },
  )
}

test bootstrap_junk_token_in_output_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      outputs: [
        registry_output(
          assets.add(nft_value(), fixtures.junk_policy, "junk", 1),
          fixtures.registry_datum,
        ),
      ],
    },
  )
}

test bootstrap_datum_hash_not_inline_fails() {
  !bootstrap(
    Transaction {
      ..bootstrap_tx(),
      outputs: [
        Output {
          ..registry_output(nft_value(), fixtures.registry_datum),
          datum: DatumHash(fixtures.terms_hash),
        },
      ],
    },
  )
}

test bootstrap_threshold_zero_fails() {
  !bootstrap_with_datum(
    RegistryDatum { ..fixtures.registry_datum, threshold: 0 },
  )
}

test bootstrap_threshold_above_admins_fails() {
  !bootstrap_with_datum(
    RegistryDatum { ..fixtures.registry_datum, threshold: 4 },
  )
}

test bootstrap_duplicate_admin_fails() {
  !bootstrap_with_datum(
    RegistryDatum {
      ..fixtures.registry_datum,
      admins: [fixtures.admin_1, fixtures.admin_2, fixtures.admin_1],
    },
  )
}

test bootstrap_duplicate_bank_fails() {
  !bootstrap_with_datum(
    RegistryDatum {
      ..fixtures.registry_datum,
      banks: [fixtures.lender, fixtures.bank_c, fixtures.lender],
    },
  )
}

test bootstrap_duplicate_carrier_key_fails() {
  !bootstrap_with_datum(
    RegistryDatum {
      ..fixtures.registry_datum,
      carriers: [Pair(fixtures.carrier, "DEMO"), Pair(fixtures.carrier, "OTHR")],
    },
  )
}

test bootstrap_duplicate_carrier_code_fails() {
  !bootstrap_with_datum(
    RegistryDatum {
      ..fixtures.registry_datum,
      carriers: [
        Pair(fixtures.carrier, "DEMO"),
        Pair(fixtures.stranger, "DEMO"),
      ],
    },
  )
}

// --- spend Update ------------------------------------------------------------

test update_two_of_three_ok() {
  update(update_tx(added_bank(), two_admins()))
}

test update_three_of_three_ok() {
  update(
    update_tx(
      added_bank(),
      [fixtures.admin_1, fixtures.admin_2, fixtures.admin_3],
    ),
  )
}

test update_one_of_three_fails() {
  !update(update_tx(added_bank(), [fixtures.admin_3]))
}

test update_non_admin_signers_not_counted_fails() {
  !update(
    update_tx(
      added_bank(),
      [fixtures.admin_1, fixtures.stranger, fixtures.exporter],
    ),
  )
}

test update_uses_current_threshold_fails() {
  !update(
    update_tx(
      RegistryDatum { ..fixtures.registry_datum, threshold: 1 },
      [fixtures.admin_1],
    ),
  )
}

test update_no_continuing_output_fails() {
  !update(Transaction { ..update_tx(added_bank(), two_admins()), outputs: [] })
}

test update_two_continuing_outputs_fails() {
  !update(
    Transaction {
      ..update_tx(added_bank(), two_admins()),
      outputs: [
        registry_output(nft_value(), added_bank()),
        registry_output(assets.from_lovelace(2_000_000), added_bank()),
      ],
    },
  )
}

test update_moves_to_other_address_fails() {
  !update(
    Transaction {
      ..update_tx(added_bank(), two_admins()),
      outputs: [
        Output {
          ..registry_output(nft_value(), added_bank()),
          address: Address {
            payment_credential: Script(fixtures.registry_policy),
            stake_credential: Some(Inline(VerificationKey(fixtures.stake_key))),
          },
        },
      ],
    },
  )
}

test update_nft_sent_to_wallet_fails() {
  !update(
    Transaction {
      ..update_tx(added_bank(), two_admins()),
      outputs: [
        registry_output(assets.from_lovelace(2_000_000), added_bank()),
        fixtures.key_output(fixtures.admin_1, nft_value()),
      ],
    },
  )
}

test update_junk_token_fails() {
  !update(
    Transaction {
      ..update_tx(added_bank(), two_admins()),
      outputs: [
        registry_output(
          assets.add(nft_value(), fixtures.junk_policy, "junk", 1),
          added_bank(),
        ),
      ],
    },
  )
}

test update_invalid_new_datum_fails() {
  !update(
    update_tx(RegistryDatum { ..added_bank(), threshold: 0 }, two_admins()),
  )
}

test update_burns_nft_fails() {
  !update(
    Transaction {
      ..update_tx(added_bank(), two_admins()),
      mint: assets.from_asset(
        fixtures.registry_policy,
        utils.registry_asset_name,
        -1,
      ),
    },
  )
}

test update_spend_without_nft_fails() {
  let copy = fixtures.registry_copy_input()
  expect InlineDatum(data) = copy.output.datum
  expect copy_datum: RegistryDatum = data
  !registry_rules.update_ok(
    copy_datum,
    copy.output_reference,
    Transaction {
      ..transaction.placeholder,
      inputs: [copy],
      outputs: [registry_output(assets.from_lovelace(2_000_000), copy_datum)],
      extra_signatories: [fixtures.stranger],
    },
  )
}

// --- Lookup ------------------------------------------------------------------

/// A reference input with a valid datum at the registry address but no NFT is never returned.
test fake_registry_ignored_by_lookup() fail {
  utils.find_registry(
    [fixtures.registry_copy_input()],
    fixtures.registry_policy,
  ) == fixtures.registry_datum
}
