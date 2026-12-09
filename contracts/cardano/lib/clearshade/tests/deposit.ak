//// Tests for `clearshade/deposit_rules` (DESIGN §5.3). Names are stable: issue #9 lists them.
//// Every value comes from `clearshade/fixtures`.

use aiken/crypto.{VerificationKeyHash}
use cardano/address
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use clearshade/deposit_rules
use clearshade/fixtures
use clearshade/types
use clearshade/utils

// --- Builders ----------------------------------------------------------------

/// `quantity` of tUSD-D under the deposit policy.
fn tusd(quantity: Int) -> assets.Assets {
  assets.from_asset(fixtures.deposit_policy, utils.deposit_asset_name, quantity)
}

/// A mint of 1,000 tUSD-D with the real registry as a reference input, signed by `signers`.
fn mint_tx(signers: List<VerificationKeyHash>) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    reference_inputs: [fixtures.registry_input()],
    mint: tusd(1_000),
    outputs: [
      fixtures.key_output(
        fixtures.importer,
        assets.merge(assets.from_lovelace(2_000_000), tusd(1_000)),
      ),
    ],
    extra_signatories: signers,
  }
}

/// A burn of 500 tUSD-D from a key input, with no registry and no signer.
fn burn_tx() -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: fixtures.out_ref(2),
        output: fixtures.key_output(
          fixtures.lender,
          assets.merge(assets.from_lovelace(2_000_000), tusd(500)),
        ),
      },
    ],
    mint: tusd(-500),
  }
}

fn rule(self: Transaction) -> Bool {
  deposit_rules.mint_ok(fixtures.registry_policy, fixtures.deposit_policy, self)
}

// --- Mint --------------------------------------------------------------------

test mint_by_registry_bank_ok() {
  rule(mint_tx([fixtures.bank_c]))
}

test mint_by_any_listed_bank_among_other_signers_ok() {
  rule(mint_tx([fixtures.stranger, fixtures.lender]))
}

test mint_without_registry_reference_fails() fail {
  rule(Transaction { ..mint_tx([fixtures.bank_c]), reference_inputs: [] })
}

/// A copy of the registry without the auth NFT lists the signer as a bank: it counts for nothing.
test mint_with_fake_registry_fails() fail {
  let fake = Input {
    ..fixtures.registry_copy_input(),
    output: Output {
      ..fixtures.registry_copy_input().output,
      datum: InlineDatum(
        types.RegistryDatum {
          ..fixtures.registry_datum,
          banks: [fixtures.stranger],
        },
      ),
    },
  }
  rule(Transaction { ..mint_tx([fixtures.stranger]), reference_inputs: [fake] })
}

/// With both the real registry and a fake one, only the real one's banks count.
test mint_fake_registry_beside_real_ignored() {
  let fake = Input {
    ..fixtures.registry_copy_input(),
    output: Output {
      ..fixtures.registry_copy_input().output,
      datum: InlineDatum(
        types.RegistryDatum {
          ..fixtures.registry_datum,
          banks: [fixtures.stranger],
        },
      ),
    },
  }
  !rule(
    Transaction {
      ..mint_tx([fixtures.stranger]),
      reference_inputs: [fake, fixtures.registry_input()],
    },
  )
}

test mint_by_carrier_fails() {
  !rule(mint_tx([fixtures.carrier]))
}

test mint_by_admin_only_fails() {
  !rule(mint_tx([fixtures.admin_1, fixtures.admin_2, fixtures.admin_3]))
}

test mint_unsigned_fails() {
  !rule(mint_tx([]))
}

test mint_wrong_asset_name_fails() {
  !rule(
    Transaction {
      ..mint_tx([fixtures.bank_c]),
      mint: assets.from_asset(fixtures.deposit_policy, "tUSD-X", 1_000),
    },
  )
}

test mint_two_asset_names_fails() {
  !rule(
    Transaction {
      ..mint_tx([fixtures.bank_c]),
      mint: tusd(1_000)
        |> assets.add(fixtures.deposit_policy, "other", 1),
    },
  )
}

test mint_nothing_under_policy_fails() {
  !rule(Transaction { ..mint_tx([fixtures.bank_c]), mint: assets.zero })
}

/// Tokens of other policies in the same mint do not matter to this policy.
test mint_beside_other_policy_ok() {
  rule(
    Transaction {
      ..mint_tx([fixtures.bank_c]),
      mint: tusd(1_000)
        |> assets.add(fixtures.junk_policy, "junk", 1),
    },
  )
}

// --- Burn --------------------------------------------------------------------

test burn_without_signer_ok() {
  rule(burn_tx())
}

test burn_without_registry_ok() {
  rule(Transaction { ..burn_tx(), reference_inputs: [] })
}

test burn_wrong_asset_name_fails() {
  !rule(
    Transaction {
      ..burn_tx(),
      mint: assets.from_asset(fixtures.deposit_policy, "tUSD-X", -500),
    },
  )
}

test burn_two_asset_names_fails() {
  !rule(
    Transaction {
      ..burn_tx(),
      mint: tusd(-500)
        |> assets.add(fixtures.deposit_policy, "other", -1),
    },
  )
}

/// The lender burns a repayment where it landed: a UTxO at its one-time key address that carries
/// an inline datum. Only the one-time key and the fee sponsor sign, neither is in the registry,
/// and no registry is referenced.
test burn_in_place_at_one_time_address_ok() {
  let one_time_key = fixtures.lender
  let fee_sponsor = fixtures.stranger
  let repayment = Input {
    output_reference: fixtures.out_ref(3),
    output: Output {
      address: address.from_verification_key(one_time_key),
      value: assets.merge(assets.from_lovelace(2_000_000), tusd(30_000)),
      datum: InlineDatum(fixtures.payment_ref),
      reference_script: None,
    },
  }
  let sponsor_utxo = Input {
    output_reference: fixtures.out_ref(4),
    output: fixtures.key_output(fee_sponsor, assets.from_lovelace(5_000_000)),
  }
  rule(
    Transaction {
      ..transaction.placeholder,
      inputs: [repayment, sponsor_utxo],
      mint: tusd(-30_000),
      outputs: [
        fixtures.key_output(fee_sponsor, assets.from_lovelace(6_800_000)),
      ],
      extra_signatories: [one_time_key, fee_sponsor],
    },
  )
}
