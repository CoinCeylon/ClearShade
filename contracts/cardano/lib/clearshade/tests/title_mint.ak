//// Tests for the mint rules of `clearshade/title_rules` (DESIGN §5.4 "Mint redeemers" and
//// "Mint-time invariant"). Names are stable: issue #20 and DESIGN §5.7 list them.
//// Every transaction is `testkit.issue_tx` or `testkit.retire_tx` with one thing changed.
////
//// A test marked `fail` covers a rule that halts the script (an `expect`); the others cover a
//// rule that makes the handler return False.

use aiken/cbor
use aiken/collection/list
use aiken/primitive/bytearray
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{AssetName}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use clearshade/fixtures
use clearshade/redeemers.{Issue, Retire}
use clearshade/testkit
use clearshade/title_rules
use clearshade/types.{Listed, Pledged, RegistryDatum, TitleDatum}

// --- Builders ----------------------------------------------------------------

/// The asset name of the title minted with `fixtures.seed`.
fn name() -> AssetName {
  title_rules.title_asset_name(fixtures.seed)
}

/// The baseline valid Issue.
fn issue_tx() -> Transaction {
  testkit.issue_tx(fixtures.seed, fixtures.title_active)
}

/// The baseline title output.
fn title_output() -> Output {
  testkit.title_output(name(), fixtures.title_active)
}

/// The mint rule with `Issue { seed: fixtures.seed }`.
fn issue(self: Transaction) -> Bool {
  title_rules.mint(
    fixtures.registry_policy,
    Issue { seed: fixtures.seed },
    fixtures.title_policy,
    self,
  )
}

/// The baseline Issue with `datum` in the title output.
fn issue_with_datum(datum: TitleDatum) -> Bool {
  issue(testkit.issue_tx(fixtures.seed, datum))
}

/// The baseline valid Retire.
fn retire_tx() -> Transaction {
  testkit.retire_tx(fixtures.seed, fixtures.title_active)
}

/// The mint rule with `Retire`.
fn retire(self: Transaction) -> Bool {
  title_rules.mint(
    fixtures.registry_policy,
    Retire,
    fixtures.title_policy,
    self,
  )
}

/// `quantity` of the title token `asset_name`.
fn minted(asset_name: AssetName, quantity: Int) -> assets.Assets {
  assets.from_asset(fixtures.title_policy, asset_name, quantity)
}

/// A registry copy without the auth NFT that lists `fixtures.stranger` as a carrier.
fn fake_registry() -> Input {
  Input {
    ..fixtures.registry_copy_input(),
    output: Output {
      ..fixtures.registry_copy_input().output,
      datum: InlineDatum(
        RegistryDatum {
          ..fixtures.registry_datum,
          carriers: [Pair(fixtures.stranger, "FAKE")],
        },
      ),
    },
  }
}

// --- Asset name --------------------------------------------------------------

/// The seed serialises as `Constr 0 [B transaction_id, I output_index]`, with no wrapper around
/// the transaction ID. The off-chain code (#24) must hash exactly these bytes.
test seed_cbor_has_no_transaction_id_wrapper() {
  cbor.serialise(fixtures.seed) == #"d8799f58205eed00000000000000000000000000000000000000000000000000000000000000ff"
}

/// blake2b_256 of the bytes above, computed outside Aiken.
test title_asset_name_matches_known_vector() {
  name() == #"8b69cc21ee52312e588cfa614dafabad97eca04240b6d38fc323fc0d6190f557"
}

test title_asset_name_differs_per_output_index() {
  title_rules.title_asset_name(
    OutputReference { ..fixtures.seed, output_index: 1 },
  ) != name()
}

// --- mint Issue: happy paths -------------------------------------------------

test issue_ok() {
  issue(issue_tx())
}

/// The validator does not check `holder` at mint: custody checks it off-chain (#16).
test issue_any_holder_ok() {
  issue_with_datum(
    TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
  )
}

/// The position of the title output among the outputs does not matter.
test issue_title_output_last_ok() {
  issue(
    issue_tx()
      |> testkit.with_outputs([testkit.change_output(), title_output()]),
  )
}

/// Tokens of other policies in the same mint do not matter to this policy.
test issue_beside_other_policy_mint_ok() {
  issue(
    issue_tx()
      |> testkit.with_mint(
          testkit.title_token(name())
            |> assets.add(fixtures.junk_policy, "junk", 1),
        )
      |> testkit.with_outputs(
          [
            title_output(),
            fixtures.key_output(
              testkit.fee_sponsor,
              assets.from_lovelace(6_800_000)
                |> assets.add(fixtures.junk_policy, "junk", 1),
            ),
          ],
        ),
  )
}

/// With the real registry and a copy beside it, the real one is used.
test issue_real_registry_beside_copy_ok() {
  issue(
    issue_tx()
      |> testkit.with_reference_inputs(
          [fake_registry(), fixtures.registry_input()],
        ),
  )
}

// --- mint Issue: the mint-time invariant (T1, T6) ----------------------------

/// T1: the title goes to the carrier's key address, where no lock would apply.
test mint_into_wallet_fails() {
  !issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            address: address.from_verification_key(fixtures.carrier),
          },
        ),
  )
}

/// T6: the title script is the payment credential, but the address has a staking part.
test mint_to_staked_address_fails() {
  !issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            address: Address {
              payment_credential: Script(fixtures.title_policy),
              stake_credential: Some(
                Inline(VerificationKey(fixtures.stake_key)),
              ),
            },
          },
        ),
  )
}

/// The same with a script as the staking part.
test mint_to_script_staked_address_fails() {
  !issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            address: Address {
              payment_credential: Script(fixtures.title_policy),
              stake_credential: Some(Inline(Script(fixtures.title_policy))),
            },
          },
        ),
  )
}

/// The title goes to another script's enterprise address.
test mint_to_other_script_fails() {
  !issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            address: address.from_script(fixtures.registry_policy),
          },
        ),
  )
}

// --- mint Issue: the carrier -------------------------------------------------

/// The datum names the signer, but the signer is not a carrier in the registry.
test issue_by_non_carrier_fails() {
  !issue(
    testkit.issue_tx(
      fixtures.seed,
      TitleDatum { ..fixtures.title_active, carrier: fixtures.stranger },
    )
      |> testkit.with_signers([fixtures.stranger]),
  )
}

/// A bank in the registry is not a carrier.
test issue_by_registry_bank_fails() {
  !issue(
    testkit.issue_tx(
      fixtures.seed,
      TitleDatum { ..fixtures.title_active, carrier: fixtures.bank_c },
    )
      |> testkit.with_signers([fixtures.bank_c]),
  )
}

/// The datum names a registry carrier who did not sign.
test issue_carrier_not_signing_fails() {
  !issue(issue_tx() |> testkit.with_signers([fixtures.stranger]))
}

test issue_unsigned_fails() {
  !issue(issue_tx() |> testkit.with_signers([]))
}

/// A registry carrier signs, but the datum names somebody else as the carrier.
test issue_datum_names_other_carrier_fails() {
  !issue_with_datum(
    TitleDatum { ..fixtures.title_active, carrier: fixtures.stranger },
  )
}

test issue_without_registry_fails() fail {
  issue(issue_tx() |> testkit.with_reference_inputs([]))
}

/// The signer is a carrier only in a registry copy that does not hold the auth NFT.
test issue_registry_copy_without_nft_fails() fail {
  issue(
    testkit.issue_tx(
      fixtures.seed,
      TitleDatum { ..fixtures.title_active, carrier: fixtures.stranger },
    )
      |> testkit.with_signers([fixtures.stranger])
      |> testkit.with_reference_inputs([fake_registry()]),
  )
}

/// With the real registry and a copy beside it, a carrier listed only in the copy counts for nothing.
test issue_carrier_only_in_copy_beside_real_fails() {
  !issue(
    testkit.issue_tx(
      fixtures.seed,
      TitleDatum { ..fixtures.title_active, carrier: fixtures.stranger },
    )
      |> testkit.with_signers([fixtures.stranger])
      |> testkit.with_reference_inputs(
          [fake_registry(), fixtures.registry_input()],
        ),
  )
}

/// The registry is spent, not referenced: it is not among the reference inputs.
test issue_registry_as_input_only_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_inputs(
          [testkit.wallet_input(fixtures.seed), fixtures.registry_input()],
        )
      |> testkit.with_reference_inputs([]),
  )
}

// --- mint Issue: the token ---------------------------------------------------

/// Quantity 2 in one title output, and a second asset name under the policy.
test issue_second_token_fails() {
  let two_of_one_name = issue_tx()
    |> testkit.with_mint(minted(name(), 2))
    |> testkit.with_title_output(
        Output {
          ..title_output(),
          value: assets.add(
            testkit.title_value(name()),
            fixtures.title_policy,
            name(),
            1,
          ),
        },
      )
  let second_name = issue_tx()
    |> testkit.with_mint(
        assets.add(minted(name(), 1), fixtures.title_policy, "second", 1),
      )
    |> testkit.with_outputs(
        [
          title_output(),
          fixtures.key_output(
            fixtures.carrier,
            assets.from_lovelace(2_000_000)
              |> assets.add(fixtures.title_policy, "second", 1),
          ),
        ],
      )
  and {
    !issue(two_of_one_name),
    !issue(second_name),
  }
}

/// Quantity 2: one unit in a valid title output, the other in the carrier's wallet.
test issue_second_token_to_wallet_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_mint(minted(name(), 2))
      |> testkit.with_outputs(
          [
            title_output(),
            fixtures.key_output(
              fixtures.carrier,
              assets.from_lovelace(2_000_000)
                |> assets.add(fixtures.title_policy, name(), 1),
            ),
          ],
        ),
  )
}

/// Quantity 2: two valid title outputs with one unit each.
test issue_two_title_outputs_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_mint(minted(name(), 2))
      |> testkit.with_outputs([title_output(), title_output()]),
  )
}

/// The mint field says 1 while a valid title output and a wallet output hold one unit each. No
/// balanced transaction looks like this, because the name cannot exist before its seed is spent;
/// the test pins "exactly one output holds the token" on its own, apart from the quantity rule.
test issue_token_in_two_outputs_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_outputs(
          [
            title_output(),
            fixtures.key_output(
              fixtures.carrier,
              assets.from_lovelace(2_000_000)
                |> assets.add(fixtures.title_policy, name(), 1),
            ),
          ],
        ),
  )
}

/// A second asset name beside the title token, inside the title output.
test issue_second_name_in_title_output_fails() {
  !issue(
    issue_tx()
      |> testkit.with_mint(
          assets.add(minted(name(), 1), fixtures.title_policy, "second", 1),
        )
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            value: assets.add(
              testkit.title_value(name()),
              fixtures.title_policy,
              "second",
              1,
            ),
          },
        ),
  )
}

/// The token is named after an out-ref other than the redeemer's seed.
test issue_wrong_asset_name_fails() fail {
  let other = title_rules.title_asset_name(fixtures.out_ref(9))
  issue(
    issue_tx()
      |> testkit.with_mint(minted(other, 1))
      |> testkit.with_title_output(
          testkit.title_output(other, fixtures.title_active),
        ),
  )
}

/// The right name sits in the title output, but the mint field holds another name: the token in
/// the output would have to come from an input.
test issue_mint_field_has_other_name_fails() {
  let other = title_rules.title_asset_name(fixtures.out_ref(9))
  !issue(issue_tx() |> testkit.with_mint(minted(other, 1)))
}

/// The mint field says 2 while the outputs hold one unit. No balanced transaction looks like
/// this; the test pins the quantity rule on its own, apart from the output rules.
test issue_mint_field_quantity_two_fails() {
  !issue(issue_tx() |> testkit.with_mint(minted(name(), 2)))
}

/// Nothing is minted under the policy.
test issue_nothing_minted_fails() {
  !issue(issue_tx() |> testkit.with_mint(assets.zero))
}

/// The minted token appears in no output.
test issue_token_in_no_output_fails() fail {
  issue(issue_tx() |> testkit.with_outputs([testkit.change_output()]))
}

/// The seed named by the redeemer is not among the inputs.
test issue_seed_not_spent_fails() {
  !issue(
    issue_tx()
      |> testkit.with_inputs([testkit.wallet_input(fixtures.out_ref(5))]),
  )
}

/// The seed is only a reference input: it is not spent, so the name is not unique.
test issue_seed_only_referenced_fails() {
  !issue(
    issue_tx()
      |> testkit.with_inputs([testkit.wallet_input(fixtures.out_ref(5))])
      |> testkit.with_reference_inputs(
          [fixtures.registry_input(), testkit.wallet_input(fixtures.seed)],
        ),
  )
}

/// The same transaction ID with another output index is another seed.
test issue_seed_other_index_spent_fails() {
  !issue(
    issue_tx()
      |> testkit.with_inputs(
          [
            testkit.wallet_input(
              OutputReference { ..fixtures.seed, output_index: 1 },
            ),
          ],
        ),
  )
}

test issue_junk_token_in_output_fails() {
  !issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            value: assets.add(
              testkit.title_value(name()),
              fixtures.junk_policy,
              "junk",
              1,
            ),
          },
        ),
  )
}

// --- mint Issue: the datum ---------------------------------------------------

test issue_datum_hash_not_inline_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_title_output(
          Output { ..title_output(), datum: DatumHash(fixtures.terms_hash) },
        ),
  )
}

test issue_no_datum_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_title_output(Output { ..title_output(), datum: NoDatum }),
  )
}

/// An inline datum that is not a `TitleDatum`.
test issue_datum_of_other_type_fails() fail {
  issue(
    issue_tx()
      |> testkit.with_title_output(
          Output {
            ..title_output(),
            datum: InlineDatum(fixtures.registry_datum),
          },
        ),
  )
}

test issue_version_not_1_fails() {
  and {
    !issue_with_datum(TitleDatum { ..fixtures.title_active, version: 2 }),
    !issue_with_datum(TitleDatum { ..fixtures.title_active, version: 0 }),
  }
}

/// A title cannot be born pledged or listed.
test issue_status_not_active_fails() {
  and {
    !issue_with_datum(fixtures.title_pledged),
    !issue_with_datum(fixtures.title_listed_swap_unpledged),
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        status: Pledged { pledge: fixtures.pledge },
      },
    ),
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        status: Listed {
          pledge: Some(fixtures.pledge),
          terms: fixtures.bank_confirmed_terms,
        },
      },
    ),
  }
}

/// 31 bytes, 33 bytes and empty.
test issue_short_bl_commitment_fails() {
  and {
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        bl_commitment: #"b1000000000000000000000000000000000000000000000000000000000001",
      },
    ),
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        bl_commitment: #"b10000000000000000000000000000000000000000000000000000000000000001",
      },
    ),
    !issue_with_datum(TitleDatum { ..fixtures.title_active, bl_commitment: "" }),
  }
}

/// 31 bytes, 33 bytes and empty.
test issue_short_doc_commitment_fails() {
  and {
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        doc_commitment: #"d0000000000000000000000000000000000000000000000000000000000002",
      },
    ),
    !issue_with_datum(
      TitleDatum {
        ..fixtures.title_active,
        doc_commitment: #"d00000000000000000000000000000000000000000000000000000000000000002",
      },
    ),
    !issue_with_datum(
      TitleDatum { ..fixtures.title_active, doc_commitment: "" },
    ),
  }
}

// --- mint Retire -------------------------------------------------------------

test retire_ok() {
  retire(retire_tx())
}

/// Every quantity is -1: two titles may be retired together. The spend handler decides whether
/// each of them may be surrendered (#22).
test retire_two_titles_ok() {
  retire(
    retire_tx()
      |> testkit.with_mint(
          assets.add(minted(name(), -1), fixtures.title_policy, "second", -1),
        ),
  )
}

test retire_quantity_minus_two_fails() {
  !retire(retire_tx() |> testkit.with_mint(minted(name(), -2)))
}

/// `Retire` cannot mint: this is how `Issue` and `Retire` never mix.
test retire_positive_quantity_fails() {
  and {
    !retire(retire_tx() |> testkit.with_mint(minted(name(), 1))),
    !retire(retire_tx() |> testkit.with_mint(minted(name(), 2))),
  }
}

/// A valid Issue transaction sent with the `Retire` redeemer: none of the Issue rules would run.
test retire_redeemer_on_issue_fails() {
  !retire(issue_tx())
}

/// One burn and one mint under the policy.
test retire_burn_beside_mint_fails() {
  and {
    !retire(
      retire_tx()
        |> testkit.with_mint(
            assets.add(minted(name(), -1), fixtures.title_policy, "second", 1),
          ),
    ),
    !retire(
      retire_tx()
        |> testkit.with_mint(
            assets.add(minted(name(), -1), fixtures.title_policy, "second", -2),
          ),
    ),
  }
}

test retire_nothing_under_policy_fails() {
  and {
    !retire(retire_tx() |> testkit.with_mint(assets.zero)),
    !retire(
      retire_tx()
        |> testkit.with_mint(
            assets.from_asset(fixtures.junk_policy, "junk", -1),
          ),
    ),
  }
}

/// A valid Retire transaction, with the registry referenced, sent with the `Issue` redeemer.
test issue_redeemer_on_retire_fails() fail {
  issue(
    retire_tx() |> testkit.with_reference_inputs([fixtures.registry_input()]),
  )
}

// --- Test kit ----------------------------------------------------------------

/// The fee sponsor is a key of its own, so "the stranger did not sign" means what it says.
test testkit_fee_sponsor_is_a_separate_key() {
  let known = [
    fixtures.carrier,
    fixtures.exporter,
    fixtures.importer,
    fixtures.lender,
    fixtures.bank_c,
    fixtures.admin_1,
    fixtures.admin_2,
    fixtures.admin_3,
    fixtures.stranger,
    fixtures.stake_key,
  ]
  and {
    bytearray.length(testkit.fee_sponsor) == 28,
    !list.has(known, testkit.fee_sponsor),
  }
}
