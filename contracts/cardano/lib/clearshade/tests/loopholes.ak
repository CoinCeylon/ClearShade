//// The named loophole tests of DESIGN §5.7: one test for every bypass the design reviews found.
////
//// The 22 names are in `contracts/cardano/named-tests.txt`. Each appears here and nowhere else;
//// CI checks that. The names are part of the design: DESIGN, `docs/CONTRACTS.md` and the README
//// refer to them, so they are never renamed. What each proves, the threat it answers, the rule
//// that was broken to check it and its cost are in `contracts/cardano/COVERAGE.md`.
////
//// Every test is a `testkit` baseline with one change. A test marked `fail` covers a rule that
//// halts the script. Such a test stops at the first halt, so where the design names two cases
//// that both halt, the name covers one and a companion test below it covers the other.

use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound, PositiveInfinity}
use cardano/address
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, Transaction}
use clearshade/fixtures
use clearshade/redeemers.{Issue, Transfer}
use clearshade/testkit.{Scenario}
use clearshade/title_rules
use clearshade/types.{Listed, RegistryDatum, SaleTerms, TitleDatum}
use clearshade/utils

// --- Builders ----------------------------------------------------------------

/// No scenario in the list is accepted.
fn none_pass(scenarios: List<Scenario>) -> Bool {
  list.all(scenarios, fn(s) { !testkit.run(s) })
}

/// The Issue baseline, judged with its own seed.
fn issue(self: Transaction) -> Bool {
  testkit.run_mint(self, Issue { seed: fixtures.seed })
}

/// The title output of the Issue baseline.
fn issued_output() -> Output {
  testkit.title_output(
    title_rules.title_asset_name(fixtures.seed),
    fixtures.title_active,
  )
}

/// An Issue whose datum names `fixtures.stranger` as the carrier, signed by the stranger.
fn issue_by_stranger() -> Transaction {
  testkit.issue_tx(
    fixtures.seed,
    TitleDatum { ..fixtures.title_active, carrier: fixtures.stranger },
  )
    |> testkit.tx_signed_by([fixtures.stranger, testkit.fee_sponsor])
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

/// When the fixture listings expire.
const expiry: Int = fixtures.listing_expires_at

/// The datum of the scenario's title output.
fn output_datum(s: Scenario) -> TitleDatum {
  expect InlineDatum(raw) = testkit.title_output_of(s).datum
  expect datum: TitleDatum = raw
  datum
}

// --- T1, T6: the mint-time invariant -----------------------------------------

/// T1. The Issue output goes to the carrier's key address, where no lock would apply.
test mint_into_wallet_fails() {
  !issue(
    testkit.issue()
      |> testkit.with_title_output(
          Output {
            ..issued_output(),
            address: address.from_verification_key(fixtures.carrier),
          },
        ),
  )
}

/// T6. The Issue output keeps the title script as payment credential but has a staking part.
test mint_to_staked_address_fails() {
  !issue(
    testkit.issue()
      |> testkit.with_title_output(
          Output { ..issued_output(), address: testkit.staked_title_address() },
        ),
  )
}

// --- T2: a pledge cannot be cleared ------------------------------------------

/// T2. A Pledged title is spent with `Transfer`: the output is tried Active with the new
/// holder, and Pledged with the new holder, with the holder's signature and with everybody's.
test transfer_cannot_clear_pledge() {
  let redeemer = Transfer { new_holder: fixtures.importer }
  let cleared = testkit.spend_scenario(
    fixtures.title_pledged,
    redeemer,
    testkit.sold(),
  )
  let kept = testkit.spend_scenario(
    fixtures.title_pledged,
    redeemer,
    TitleDatum { ..fixtures.title_pledged, holder: fixtures.importer },
  )
  let everybody = testkit.everybody_but(fixtures.stranger)
  none_pass(
    [
      cleared,
      kept,
      testkit.with_signers(cleared, everybody),
      testkit.with_signers(kept, everybody),
    ],
  )
}

/// T2. `Surrender` on a Pledged title: the holder and the carrier sign and the token is burned;
/// the same with the lender's signature too.
test surrender_while_pledged_fails() {
  let s = testkit.surrender()
  let pledged = testkit.with_own_output(
    Scenario { ..s, datum: fixtures.title_pledged },
    testkit.title_input(fixtures.title_pledged).output,
  )
  none_pass(
    [
      pledged,
      testkit.with_signers(pledged, testkit.everybody_but(fixtures.stranger)),
    ],
  )
}

// --- T3: list, then cancel ---------------------------------------------------

/// T3. A listing with a pledge is cancelled: the title returns to Pledged with the same pledge.
test cancel_restores_pledge() {
  let s = testkit.cancel(True)
  and {
    s.datum.status == Listed {
      pledge: Some(fixtures.pledge),
      terms: fixtures.atomic_swap_terms,
    },
    output_datum(s) == fixtures.title_pledged,
    testkit.run(s),
  }
}

// --- T4: the registry --------------------------------------------------------

/// T4. The Issue is signed by a key that is a carrier only in a registry copy without the auth
/// NFT. The real registry is referenced too, before the copy and after it: the copy counts for
/// nothing.
test fake_registry_ignored() {
  and {
    !issue(
      issue_by_stranger()
        |> testkit.with_reference_inputs(
            [fake_registry(), fixtures.registry_input()],
          ),
    ),
    !issue(
      issue_by_stranger()
        |> testkit.with_reference_inputs(
            [fixtures.registry_input(), fake_registry()],
          ),
    ),
  }
}

/// Companion of `fake_registry_ignored`: the copy is the only reference input, so the lookup
/// finds no registry and halts.
test fake_registry_alone_fails() fail {
  issue(issue_by_stranger() |> testkit.with_reference_inputs([fake_registry()]))
}

// --- T5: one payment, two titles ---------------------------------------------

/// T5. Two Listed titles with the same holder and price are bought in one transaction with one
/// payment to the holder. Judged from the title the payment is tagged for: its payment is
/// there, so it is the rule "one title per transaction" that refuses it.
test one_payment_two_titles_fails() fail {
  testkit.run(
    testkit.buy(False)
      |> testkit.add_input(
          Input {
            ..testkit.second_title_input(),
            output: testkit.title_output("second", testkit.listed_swap(False)),
          },
        )
      |> testkit.add_output(testkit.title_output("second", testkit.sold())),
  )
}

/// Companion of `one_payment_two_titles_fails`, for the other title: the only payment to the
/// holder carries another title's out-ref, so it does not count for this one.
test one_payment_tagged_for_another_title_fails() {
  !testkit.run(
    testkit.buy_paying(
      testkit.listed_swap(False),
      [
        testkit.payment_output(
          fixtures.exporter,
          fixtures.price,
          testkit.second_title_input().output_reference,
        ),
      ],
    ),
  )
}

/// T5, T6. A second title input sits at the script credential with a staking part: inputs are
/// counted by payment credential, so it is still a second title.
test two_titles_different_stake_parts_fails() fail {
  testkit.run(
    testkit.add_input(
      testkit.transfer(),
      Input {
        ..testkit.second_title_input(),
        output: Output {
          ..testkit.second_title_input().output,
          address: testkit.staked_title_address(),
        },
      },
    ),
  )
}

// --- T6: forged UTxOs, junk tokens, redirection ------------------------------

/// T6. An input at the title address with a valid datum but no title token cannot be spent.
test spend_forged_utxo_fails() fail {
  let ada_only = assets.from_lovelace(testkit.title_lovelace)
  let s = testkit.transfer()
  testkit.run(
    s
      |> testkit.with_own_output(
          Output { ..testkit.title_input(s.datum).output, value: ada_only },
        )
      |> testkit.map_title_output(fn(out) { Output { ..out, value: ada_only } }),
  )
}

/// T6. The continuing output carries an extra token.
test junk_token_in_output_fails() fail {
  testkit.run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) {
        Output {
          ..out,
          value: assets.add(out.value, fixtures.junk_policy, "junk", 1),
        }
      },
    ),
  )
}

/// T6. The continuing output stays at the title script but gains a staking part. (The other
/// redirection, to a wallet, is `no_continuing_output_fails` in `clearshade/tests/title_spend`.)
test redirect_to_other_address_fails() fail {
  testkit.run(testkit.at_staked_address(testkit.transfer()))
}

// --- Buy ---------------------------------------------------------------------

/// The validity range ends exactly at `expires_at`, just after it, or lies wholly after it.
test buy_after_expiry_fails() {
  let ending = fn(upper, inclusive) {
    fixtures.range(fixtures.now, True, upper, inclusive)
  }
  none_pass(
    [
      testkit.with_validity(testkit.buy(True), ending(expiry, True)),
      testkit.with_validity(testkit.buy(True), ending(expiry + 1, False)),
      testkit.with_validity(testkit.buy(True), testkit.range_after(expiry)),
      testkit.with_validity(testkit.buy(False), ending(expiry, True)),
    ],
  )
}

/// The upper bound is `PositiveInfinity`; there are no bounds at all.
test buy_without_upper_bound_fails() {
  let open_ended = Interval {
    lower_bound: IntervalBound {
      bound_type: Finite(fixtures.now),
      is_inclusive: True,
    },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
  none_pass(
    [
      testkit.with_validity(testkit.buy(True), open_ended),
      testkit.with_validity(testkit.buy(True), interval.everything),
      testkit.with_validity(testkit.buy(False), open_ended),
    ],
  )
}

/// T22. The lender's output holds one base unit less than `lender_amount`.
test underpay_lender_fails() {
  !testkit.run(
    testkit.buy_paying(
      testkit.listed_swap(True),
      [
        testkit.lender_payment(fixtures.lender_amount - 1),
        testkit.holder_payment(fixtures.price - fixtures.lender_amount),
      ],
    ),
  )
}

/// Without a pledge the whole price goes to the holder, and no output pays a lender.
test buy_unpledged_pays_holder_only() {
  let s = testkit.buy(False)
  and {
    testkit.run(s),
    list.count(
      s.tx.outputs,
      fn(o) {
        assets.quantity_of(
          o.value,
          fixtures.deposit_policy,
          utils.deposit_asset_name,
        ) > 0
      },
    ) == 1,
    !list.any(s.tx.outputs, utils.pays_to_key(_, fixtures.lender)),
  }
}

/// `lender_amount` equals `price`: the lender is paid all of it and no output to the holder
/// is needed.
test buy_lender_amount_equals_price() {
  let terms = SaleTerms {
    ..fixtures.atomic_swap_terms,
    settlement: types.AtomicSwap {
      price: fixtures.price,
      lender_amount: fixtures.price,
    },
  }
  let s = testkit.buy_paying(
    TitleDatum {
      ..fixtures.title_pledged,
      status: Listed { pledge: Some(fixtures.pledge), terms },
    },
    [testkit.lender_payment(fixtures.price)],
  )
  and {
    testkit.run(s),
    !list.any(s.tx.outputs, utils.pays_to_key(_, fixtures.exporter)),
  }
}

// --- T13: Mode A release -----------------------------------------------------

/// T13. The buyer's bank and the lender sign `ConfirmRelease`, the holder does not; everybody
/// but the holder signs; the same without a pledge.
test confirm_release_without_holder_fails() {
  none_pass(
    [
      testkit.without_signer(testkit.confirm_release(True), fixtures.exporter),
      testkit.with_signers(
        testkit.confirm_release(True),
        testkit.everybody_but(fixtures.exporter),
      ),
      testkit.without_signer(testkit.confirm_release(False), fixtures.exporter),
    ],
  )
}

// --- T22: the lender on default ----------------------------------------------

/// T22. The validity range starts one millisecond before `enforceable_after`; it starts now
/// and ends after it.
test enforce_before_maturity_fails() {
  let maturity = fixtures.enforceable_after
  none_pass(
    [
      testkit.with_validity(
        testkit.enforce(),
        fixtures.range(maturity - 1, True, maturity + testkit.validity_ms, True),
      ),
      testkit.with_validity(
        testkit.enforce(),
        fixtures.range(fixtures.now, True, maturity + testkit.validity_ms, True),
      ),
    ],
  )
}

/// T22. The holder signs `Enforce` and the lender does not; so does the key that would
/// receive the title.
test enforce_by_holder_fails() {
  none_pass(
    [
      testkit.with_signers(
        testkit.enforce(),
        [fixtures.exporter, testkit.fee_sponsor],
      ),
      testkit.with_signers(
        testkit.enforce(),
        [fixtures.exporter, testkit.enforce_holder, testkit.fee_sponsor],
      ),
    ],
  )
}

/// T22. Only the lender signs `CancelListing`, before expiry.
test lender_cancels_listing() {
  let s = testkit.with_signers(testkit.cancel(True), [fixtures.lender])
  and {
    utils.valid_before(s.tx.validity_range, expiry),
    testkit.run(s),
  }
}

// --- CancelListing by a stranger ---------------------------------------------

/// Neither the holder nor the lender signs and the listing has not expired: the range is the
/// baseline's; it starts exactly at `expires_at`; it starts before and ends after.
test stranger_cancels_before_expiry_fails() {
  let by_stranger = fn(pledged) {
    testkit.with_signers(
      testkit.cancel(pledged),
      [fixtures.stranger, testkit.fee_sponsor],
    )
  }
  none_pass(
    [
      by_stranger(True),
      by_stranger(False),
      testkit.with_validity(
        by_stranger(True),
        fixtures.range(expiry, True, expiry + testkit.validity_ms, True),
      ),
      testkit.with_validity(
        by_stranger(True),
        fixtures.range(fixtures.now, True, expiry + testkit.validity_ms, True),
      ),
    ],
  )
}

/// Nobody signs and the validity range starts after `expires_at`: stale listings can be
/// cleared, pledged or not, and the pledge still comes back.
test anyone_cancels_after_expiry() {
  let late = fn(pledged, signers) {
    testkit.cancel(pledged)
      |> testkit.with_signers(signers)
      |> testkit.with_validity(testkit.range_after(expiry))
  }
  and {
    testkit.run(late(True, [])),
    testkit.run(late(False, [])),
    testkit.run(late(True, [fixtures.stranger, testkit.fee_sponsor])),
    output_datum(late(True, [])) == fixtures.title_pledged,
  }
}
