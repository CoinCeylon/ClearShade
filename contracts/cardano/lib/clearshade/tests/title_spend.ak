//// Tests for the spend rules of `clearshade/title_rules` (DESIGN §5.4 "Spend redeemers" and
//// "Invariants checked on every spend except `Surrender`"): the six invariants, and `Transfer`,
//// `Pledge`, `ReleasePledge` and `Enforce`. Names are stable: issue #21 and DESIGN §5.7 list them.
//// Every scenario is a `testkit` baseline with one thing changed.
////
//// A test marked `fail` covers a rule that halts the script (an `expect`); the others cover a
//// rule that makes the handler return False.

use aiken/collection/list
use aiken/interval.{Finite, Interval, IntervalBound, NegativeInfinity}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Transaction,
}
use clearshade/fixtures
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, List, ReleasePledge, Surrender,
  TitleAction, Transfer,
}
use clearshade/testkit.{Scenario}
use clearshade/types.{Active, Listed, Pledged, TitleDatum}

// --- Builders ----------------------------------------------------------------

fn run(s: Scenario) -> Bool {
  testkit.run_spend(s)
}

/// The four baselines of this issue.
fn baselines() -> List<Scenario> {
  [
    testkit.transfer(),
    testkit.pledge(),
    testkit.release_pledge(),
    testkit.enforce(),
  ]
}

/// No scenario in the list is accepted.
fn none_pass(scenarios: List<Scenario>) -> Bool {
  list.all(scenarios, fn(s) { !run(s) })
}

/// The datum of the scenario's title output.
fn output_datum(s: Scenario) -> TitleDatum {
  expect InlineDatum(raw) = testkit.title_output_of(s).datum
  expect datum: TitleDatum = raw
  datum
}

/// Changes the datum of the scenario's title output.
fn map_output_datum(
  s: Scenario,
  change: fn(TitleDatum) -> TitleDatum,
) -> Scenario {
  testkit.with_output_datum(s, change(output_datum(s)))
}

/// A Transfer of an Active or other title to the importer, signed by the holder.
fn transfer_to_importer(from: TitleDatum, to: TitleDatum) -> Scenario {
  testkit.spend_scenario(from, Transfer { new_holder: fixtures.importer }, to)
}

/// A Pledge of the Active fixture title with `pledge`, written to the output exactly.
fn pledge_with(pledge: types.Pledge) -> Scenario {
  testkit.spend_scenario(
    fixtures.title_active,
    redeemers.Pledge { pledge },
    TitleDatum { ..fixtures.title_active, status: Pledged { pledge } },
  )
}

/// The baseline Pledge whose output carries `pledge` instead of the redeemer's.
fn pledge_writing(pledge: types.Pledge) -> Scenario {
  testkit.with_output_datum(
    testkit.pledge(),
    TitleDatum { ..fixtures.title_active, status: Pledged { pledge } },
  )
}

/// The baseline Enforce with another validity range.
fn enforce_within(range: transaction.ValidityRange) -> Scenario {
  testkit.map_tx(testkit.enforce(), testkit.with_validity_range(_, range))
}

/// A validity range with no lower bound that ends at `upper`.
fn until(upper: Int) -> transaction.ValidityRange {
  Interval {
    lower_bound: IntervalBound {
      bound_type: NegativeInfinity,
      is_inclusive: True,
    },
    upper_bound: IntervalBound { bound_type: Finite(upper), is_inclusive: True },
  }
}

/// The title script as payment credential, with a staking part.
fn staked_title_address() -> Address {
  Address {
    payment_credential: Script(fixtures.title_policy),
    stake_credential: Some(Inline(VerificationKey(fixtures.stake_key))),
  }
}

/// Another real title: the token "second" with 3 ADA at the title address.
fn second_title_input() -> Input {
  Input {
    output_reference: fixtures.out_ref(12),
    output: testkit.title_output("second", fixtures.title_active),
  }
}

fn add_input(s: Scenario, input: Input) -> Scenario {
  testkit.map_tx(
    s,
    fn(tx) { Transaction { ..tx, inputs: list.concat(tx.inputs, [input]) } },
  )
}

fn add_output(s: Scenario, output: Output) -> Scenario {
  testkit.map_tx(
    s,
    fn(tx) { Transaction { ..tx, outputs: list.concat(tx.outputs, [output]) } },
  )
}

/// Replaces the title UTxO being spent, keeping its out-ref.
fn with_own_output(s: Scenario, output: Output) -> Scenario {
  testkit.map_tx(
    s,
    fn(tx) {
      Transaction {
        ..tx,
        inputs: list.map(
          tx.inputs,
          fn(i) {
            if i.output_reference == s.own_ref {
              Input { ..i, output }
            } else {
              i
            }
          },
        ),
      }
    },
  )
}

// --- Breaches of the invariants, each applied to a valid scenario -----------

/// Invariant 1: a second real title is spent in the same transaction.
fn with_second_title(s: Scenario) -> Scenario {
  add_input(s, second_title_input())
}

/// Invariant 2: the continuing output keeps the script but gains a staking part.
fn at_staked_address(s: Scenario) -> Scenario {
  testkit.map_title_output(
    s,
    fn(out) { Output { ..out, address: staked_title_address() } },
  )
}

/// Invariant 3: the continuing output holds one lovelace less than the input.
fn drained(s: Scenario) -> Scenario {
  testkit.map_title_output(
    s,
    fn(out) {
      Output {
        ..out,
        value: assets.add(
          out.value,
          assets.ada_policy_id,
          assets.ada_asset_name,
          -1,
        ),
      }
    },
  )
}

/// Invariant 5: another token is minted under the title policy, into a wallet.
fn minting(s: Scenario) -> Scenario {
  s
    |> testkit.map_tx(testkit.with_mint(_, testkit.title_token("minted")))
    |> add_output(
        fixtures.key_output(
          fixtures.stranger,
          assets.merge(
            assets.from_lovelace(2_000_000),
            testkit.title_token("minted"),
          ),
        ),
      )
}

/// Invariant 6: the continuing output carries a datum hash instead of an inline datum.
fn with_datum_hash(s: Scenario) -> Scenario {
  testkit.map_title_output(
    s,
    fn(out) { Output { ..out, datum: DatumHash(fixtures.terms_hash) } },
  )
}

// --- Baselines ---------------------------------------------------------------

test baselines_ok() {
  list.all(baselines(), run)
}

/// Every baseline is signed by the fee sponsor and has a finite validity range.
test baselines_are_sponsored_and_time_bounded() {
  list.all(
    baselines(),
    fn(s) {
      and {
        list.has(s.tx.extra_signatories, testkit.fee_sponsor),
        when
          (
            s.tx.validity_range.lower_bound.bound_type,
            s.tx.validity_range.upper_bound.bound_type,
          )
        is {
          (Finite(lower), Finite(upper)) -> upper - lower == testkit.validity_ms
          _ -> False
        },
      }
    },
  )
}

// --- Transfer ----------------------------------------------------------------

test transfer_ok() {
  run(testkit.transfer())
}

/// The new holder may be any key, the lender's or the carrier's included.
test transfer_to_any_other_key_ok() {
  let to = fn(key) {
    run(
      testkit.spend_scenario(
        fixtures.title_active,
        Transfer { new_holder: key },
        TitleDatum { ..fixtures.title_active, holder: key },
      ),
    )
  }
  and {
    to(fixtures.lender),
    to(fixtures.carrier),
    to(fixtures.stranger),
  }
}

/// Nobody signs; only the fee sponsor; the new holder; the carrier and a lender.
test transfer_without_holder_fails() {
  let signed = testkit.signed_by_only(testkit.transfer(), _)
  none_pass(
    [
      signed([]),
      signed([testkit.fee_sponsor]),
      signed([fixtures.importer, testkit.fee_sponsor]),
      signed([fixtures.carrier, fixtures.lender, testkit.fee_sponsor]),
    ],
  )
}

test transfer_to_same_holder_fails() {
  !run(
    testkit.spend_scenario(
      fixtures.title_active,
      Transfer { new_holder: fixtures.exporter },
      fixtures.title_active,
    ),
  )
}

/// A Listed title, with or without a pledge: the listing is neither kept nor dropped.
test transfer_from_listed_fails() {
  let unpledged = fixtures.title_listed_swap_unpledged
  let pledged = fixtures.title_listed_bank_confirmed
  let active = TitleDatum { ..fixtures.title_active, holder: fixtures.importer }
  none_pass(
    [
      transfer_to_importer(
        unpledged,
        TitleDatum { ..unpledged, holder: fixtures.importer },
      ),
      transfer_to_importer(unpledged, active),
      transfer_to_importer(
        pledged,
        TitleDatum { ..pledged, holder: fixtures.importer },
      ),
      transfer_to_importer(pledged, active),
    ],
  )
}

/// T2. A Pledged title: the output is tried Active with the new holder, and Pledged with the
/// new holder. Neither passes, with the holder's signature or with everybody's.
test transfer_cannot_clear_pledge() {
  let pledged = fixtures.title_pledged
  let cleared = transfer_to_importer(
    pledged,
    TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
  )
  let kept = transfer_to_importer(
    pledged,
    TitleDatum { ..pledged, holder: fixtures.importer },
  )
  let everybody = [
    fixtures.exporter,
    fixtures.lender,
    fixtures.importer,
    fixtures.carrier,
    testkit.fee_sponsor,
  ]
  none_pass(
    [
      cleared,
      kept,
      testkit.signed_by_only(cleared, everybody),
      testkit.signed_by_only(kept, everybody),
    ],
  )
}

/// The output names a holder other than the redeemer's, or keeps the old one.
test transfer_output_holder_differs_from_redeemer_fails() {
  none_pass(
    [
      transfer_to_importer(
        fixtures.title_active,
        TitleDatum { ..fixtures.title_active, holder: fixtures.stranger },
      ),
      transfer_to_importer(fixtures.title_active, fixtures.title_active),
    ],
  )
}

/// A transfer cannot slip in a pledge or a listing.
test transfer_cannot_change_status() {
  none_pass(
    [
      transfer_to_importer(
        fixtures.title_active,
        TitleDatum { ..fixtures.title_pledged, holder: fixtures.importer },
      ),
      transfer_to_importer(
        fixtures.title_active,
        TitleDatum {
          ..fixtures.title_listed_swap_unpledged,
          holder: fixtures.importer,
        },
      ),
    ],
  )
}

// --- Pledge ------------------------------------------------------------------

test pledge_ok() {
  run(testkit.pledge())
}

/// The validator does not compare `enforceable_after` with the clock (#31 and #16 do).
test pledge_any_enforceable_after_ok() {
  and {
    run(pledge_with(types.Pledge { ..fixtures.pledge, enforceable_after: 0 })),
    run(
      pledge_with(
        types.Pledge { ..fixtures.pledge, enforceable_after: fixtures.now - 1 },
      ),
    ),
  }
}

test pledge_without_holder_fails() {
  !run(
    testkit.signed_by_only(
      testkit.pledge(),
      [fixtures.lender, testkit.fee_sponsor],
    ),
  )
}

/// The holder alone; the holder with a registry bank key that is not the pledge's lender.
test pledge_without_lender_fails() {
  let signed = testkit.signed_by_only(testkit.pledge(), _)
  none_pass(
    [
      signed([fixtures.exporter, testkit.fee_sponsor]),
      signed([fixtures.exporter, fixtures.bank_c, testkit.fee_sponsor]),
    ],
  )
}

test pledge_unsigned_fails() {
  !run(testkit.signed_by_only(testkit.pledge(), []))
}

test pledge_lender_is_holder_fails() {
  !run(
    pledge_with(types.Pledge { ..fixtures.pledge, lender: fixtures.exporter }),
  )
}

/// 31 bytes, 33 bytes and empty.
test pledge_short_claim_commitment_fails() {
  let with_commitment = fn(bytes) {
    pledge_with(types.Pledge { ..fixtures.pledge, claim_commitment: bytes })
  }
  none_pass(
    [
      with_commitment(
        #"c1000000000000000000000000000000000000000000000000000000000003",
      ),
      with_commitment(
        #"c10000000000000000000000000000000000000000000000000000000000000003",
      ),
      with_commitment(""),
    ],
  )
}

/// 31 bytes, 33 bytes and empty.
test pledge_short_report_hash_fails() {
  let with_hash = fn(bytes) {
    pledge_with(types.Pledge { ..fixtures.pledge, report_hash: bytes })
  }
  none_pass(
    [
      with_hash(
        #"4e000000000000000000000000000000000000000000000000000000000004",
      ),
      with_hash(
        #"4e0000000000000000000000000000000000000000000000000000000000000004",
      ),
      with_hash(""),
    ],
  )
}

/// The output's pledge differs from the redeemer's in one field at a time.
test pledge_output_differs_from_redeemer_fails() {
  none_pass(
    [
      pledge_writing(
        types.Pledge { ..fixtures.pledge, lender: fixtures.stranger },
      ),
      pledge_writing(
        types.Pledge {
          ..fixtures.pledge,
          claim_commitment: fixtures.terms_hash,
        },
      ),
      pledge_writing(
        types.Pledge { ..fixtures.pledge, report_hash: fixtures.terms_hash },
      ),
      pledge_writing(
        types.Pledge {
          ..fixtures.pledge,
          enforceable_after: fixtures.enforceable_after + 1,
        },
      ),
      pledge_writing(
        types.Pledge {
          ..fixtures.pledge,
          enforceable_after: fixtures.enforceable_after - 1,
        },
      ),
    ],
  )
}

/// The output stays Active, or becomes Listed with the pledge.
test pledge_output_not_pledged_fails() {
  none_pass(
    [
      testkit.with_output_datum(testkit.pledge(), fixtures.title_active),
      testkit.with_output_datum(
        testkit.pledge(),
        fixtures.title_listed_swap_pledged,
      ),
    ],
  )
}

test pledge_changes_holder_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.pledge(),
        TitleDatum { ..fixtures.title_pledged, holder: fixtures.lender },
      ),
      testkit.with_output_datum(
        testkit.pledge(),
        TitleDatum { ..fixtures.title_pledged, holder: fixtures.importer },
      ),
    ],
  )
}

/// A second lender pledges a Pledged title: with the holder, and with the first lender too.
test pledge_already_pledged_fails() {
  let second = types.Pledge {
    ..fixtures.pledge,
    lender: fixtures.bank_c,
    claim_commitment: fixtures.terms_hash,
  }
  let again = testkit.spend_scenario(
    fixtures.title_pledged,
    redeemers.Pledge { pledge: second },
    TitleDatum { ..fixtures.title_active, status: Pledged { pledge: second } },
  )
  none_pass(
    [
      again,
      testkit.signed_by_only(
        again,
        [
          fixtures.exporter,
          fixtures.bank_c,
          fixtures.lender,
          testkit.fee_sponsor,
        ],
      ),
      // The same pledge once more.
      testkit.spend_scenario(
        fixtures.title_pledged,
        redeemers.Pledge { pledge: fixtures.pledge },
        fixtures.title_pledged,
      ),
    ],
  )
}

test pledge_from_listed_fails() {
  !run(
    testkit.spend_scenario(
      fixtures.title_listed_swap_unpledged,
      redeemers.Pledge { pledge: fixtures.pledge },
      fixtures.title_pledged,
    ),
  )
}

// --- ReleasePledge -----------------------------------------------------------

test release_pledge_ok() {
  run(testkit.release_pledge())
}

/// Nobody; the holder; the carrier and a registry bank.
test release_pledge_without_lender_fails() {
  let signed = testkit.signed_by_only(testkit.release_pledge(), _)
  none_pass(
    [
      signed([]),
      signed([fixtures.exporter, testkit.fee_sponsor]),
      signed([fixtures.carrier, fixtures.bank_c, testkit.fee_sponsor]),
    ],
  )
}

test release_pledge_changes_holder_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.release_pledge(),
        TitleDatum { ..fixtures.title_active, holder: fixtures.lender },
      ),
      testkit.with_output_datum(
        testkit.release_pledge(),
        TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
      ),
    ],
  )
}

/// The output keeps the pledge, or becomes Listed.
test release_pledge_output_not_active_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.release_pledge(),
        fixtures.title_pledged,
      ),
      testkit.with_output_datum(
        testkit.release_pledge(),
        fixtures.title_listed_swap_unpledged,
      ),
    ],
  )
}

test release_pledge_on_active_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_active,
      ReleasePledge,
      fixtures.title_active,
    )
      |> testkit.signed_by_only(
          [fixtures.lender, fixtures.exporter, testkit.fee_sponsor],
        ),
  )
}

/// A Listed title with a pledge: the listing must be cancelled first.
test release_pledge_on_listed_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_listed_swap_pledged,
      ReleasePledge,
      fixtures.title_active,
    ),
  )
}

// --- Enforce -----------------------------------------------------------------

test enforce_ok() {
  run(testkit.enforce())
}

/// The baseline starts exactly at `enforceable_after` and only the lender signs beside the fee
/// sponsor: the holder's signature is not needed.
test enforce_baseline_is_at_maturity_by_lender_alone() {
  let s = testkit.enforce()
  and {
    s.tx.extra_signatories == [fixtures.lender, testkit.fee_sponsor],
    s.tx.validity_range.lower_bound.bound_type == Finite(
      fixtures.enforceable_after,
    ),
  }
}

test enforce_long_after_maturity_ok() {
  let start = fixtures.enforceable_after + 86_400_000
  run(
    enforce_within(
      fixtures.range(start, True, start + testkit.validity_ms, True),
    ),
  )
}

/// The lender may hand the title back to the holder.
test enforce_to_current_holder_ok() {
  run(
    testkit.spend_scenario(
      fixtures.title_pledged,
      Enforce { new_holder: fixtures.exporter },
      fixtures.title_active,
    ),
  )
}

/// T22. The range starts one millisecond early; it starts now and ends after maturity.
test enforce_before_maturity_fails() {
  let maturity = fixtures.enforceable_after
  none_pass(
    [
      enforce_within(
        fixtures.range(maturity - 1, True, maturity + testkit.validity_ms, True),
      ),
      enforce_within(
        fixtures.range(fixtures.now, True, maturity + testkit.validity_ms, True),
      ),
    ],
  )
}

/// The helper reads the bound as given: an exclusive bound one millisecond early is refused,
/// so builders set the lower bound at or after `enforceable_after`.
test enforce_exclusive_bound_before_maturity_fails() {
  let maturity = fixtures.enforceable_after
  !run(
    enforce_within(
      fixtures.range(maturity - 1, False, maturity + testkit.validity_ms, True),
    ),
  )
}

/// No lower bound with an upper bound after maturity; no bounds at all.
test enforce_without_lower_bound_fails() {
  none_pass(
    [
      enforce_within(until(fixtures.enforceable_after + testkit.validity_ms)),
      enforce_within(interval.everything),
    ],
  )
}

test enforce_without_lender_fails() {
  let signed = testkit.signed_by_only(testkit.enforce(), _)
  none_pass(
    [
      signed([]),
      signed([testkit.fee_sponsor]),
      signed([fixtures.carrier, fixtures.bank_c, testkit.fee_sponsor]),
    ],
  )
}

/// T22. The holder signs instead of the lender; so does the key that would receive the title.
test enforce_by_holder_fails() {
  let signed = testkit.signed_by_only(testkit.enforce(), _)
  none_pass(
    [
      signed([fixtures.exporter, testkit.fee_sponsor]),
      signed([fixtures.exporter, testkit.enforce_holder, testkit.fee_sponsor]),
    ],
  )
}

/// The holder's signature beside the lender's does not waive the maturity.
test enforce_with_holder_before_maturity_fails() {
  let maturity = fixtures.enforceable_after
  !run(
    enforce_within(
      fixtures.range(maturity - 1, True, maturity + testkit.validity_ms, True),
    )
      |> testkit.signed_by_only(
          [fixtures.lender, fixtures.exporter, testkit.fee_sponsor],
        ),
  )
}

/// The output names a holder other than the redeemer's, or keeps the old one.
test enforce_output_holder_differs_from_redeemer_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.enforce(),
        TitleDatum { ..fixtures.title_active, holder: fixtures.stranger },
      ),
      testkit.with_output_datum(testkit.enforce(), fixtures.title_active),
    ],
  )
}

/// The output keeps the pledge with the new holder.
test enforce_output_still_pledged_fails() {
  !run(
    testkit.with_output_datum(
      testkit.enforce(),
      TitleDatum { ..fixtures.title_pledged, holder: testkit.enforce_holder },
    ),
  )
}

test enforce_on_active_fails() fail {
  let start = fixtures.enforceable_after
  run(
    testkit.spend_scenario(
      fixtures.title_active,
      Enforce { new_holder: testkit.enforce_holder },
      TitleDatum { ..fixtures.title_active, holder: testkit.enforce_holder },
    )
      |> testkit.signed_by_only(
          [fixtures.lender, fixtures.exporter, testkit.fee_sponsor],
        )
      |> testkit.map_tx(
          testkit.with_validity_range(_, fixtures.range(
            start,
            True,
            start + testkit.validity_ms,
            True,
          )),
        ),
  )
}

/// A Listed title with a pledge: the lender cancels the listing first (§7.2).
test enforce_on_listed_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_listed_swap_pledged,
      Enforce { new_holder: testkit.enforce_holder },
      TitleDatum { ..fixtures.title_active, holder: testkit.enforce_holder },
    ),
  )
}

// --- Invariant 1: one title per transaction ----------------------------------

/// T5. Two real titles are spent, and one continues.
test second_title_input_fails() fail {
  run(with_second_title(testkit.transfer()))
}

/// Two real titles are spent, and both continue.
test second_title_input_and_output_fails() fail {
  run(
    with_second_title(testkit.transfer())
      |> add_output(testkit.title_output("second", fixtures.title_active)),
  )
}

/// T6. The second input has the title script as payment credential and a staking part.
test second_title_input_with_stake_part_fails() fail {
  run(
    add_input(
      testkit.transfer(),
      Input {
        ..second_title_input(),
        output: Output {
          ..second_title_input().output,
          address: staked_title_address(),
        },
      },
    ),
  )
}

/// The second input is a forged UTxO at the title address: no token, a made-up datum.
test second_input_without_token_fails() fail {
  run(
    add_input(
      testkit.transfer(),
      Input {
        ..second_title_input(),
        output: Output {
          ..second_title_input().output,
          value: assets.from_lovelace(testkit.title_lovelace),
        },
      },
    ),
  )
}

/// A forged UTxO at the title address, with a valid datum and no token, cannot be spent.
test input_without_title_token_fails() fail {
  let ada_only = assets.from_lovelace(testkit.title_lovelace)
  let s = testkit.transfer()
  run(
    s
      |> with_own_output(
          Output { ..testkit.title_input(s.datum).output, value: ada_only },
        )
      |> testkit.map_title_output(fn(out) { Output { ..out, value: ada_only } }),
  )
}

/// The input holds a token of another policy instead of the title token.
test input_with_other_policy_token_fails() fail {
  let junk = assets.from_lovelace(testkit.title_lovelace)
    |> assets.add(fixtures.junk_policy, fixtures.title_name, 1)
  let s = testkit.transfer()
  run(
    s
      |> with_own_output(
          Output { ..testkit.title_input(s.datum).output, value: junk },
        )
      |> testkit.map_title_output(fn(out) { Output { ..out, value: junk } }),
  )
}

/// The input holds two names under the title policy. The mint rules never produce this; the
/// test pins "exactly one token" on its own.
test input_with_two_title_names_fails() fail {
  let s = testkit.transfer()
  run(
    s
      |> with_own_output(
          Output {
            ..testkit.title_input(s.datum).output,
            value: assets.merge(
              testkit.title_value(fixtures.title_name),
              testkit.title_token("second"),
            ),
          },
        )
      |> add_output(
          fixtures.key_output(
            fixtures.exporter,
            assets.merge(
              assets.from_lovelace(2_000_000),
              testkit.title_token("second"),
            ),
          ),
        ),
  )
}

/// The input holds two units of the title token; one continues, one leaves.
test input_with_two_units_fails() fail {
  let s = testkit.transfer()
  run(
    s
      |> with_own_output(
          Output {
            ..testkit.title_input(s.datum).output,
            value: assets.merge(
              testkit.title_value(fixtures.title_name),
              testkit.title_token(fixtures.title_name),
            ),
          },
        )
      |> add_output(
          fixtures.key_output(
            fixtures.exporter,
            assets.merge(
              assets.from_lovelace(2_000_000),
              testkit.title_token(fixtures.title_name),
            ),
          ),
        ),
  )
}

/// The out-ref the handler is given is not among the inputs.
test own_ref_not_among_inputs_fails() fail {
  run(Scenario { ..testkit.transfer(), own_ref: fixtures.out_ref(99) })
}

// --- Invariant 2: same place, same token -------------------------------------

/// The title leaves the script for the new holder's wallet, datum and all.
test no_continuing_output_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) {
        Output {
          ..out,
          address: address.from_verification_key(fixtures.importer),
        }
      },
    ),
  )
}

/// The title output is dropped altogether (the token would have to be burned).
test title_output_missing_fails() fail {
  run(
    testkit.map_tx(
      testkit.transfer(),
      testkit.with_outputs(_, [testkit.change_output()]),
    ),
  )
}

/// A second output goes to the title script: ADA and a made-up datum, no token.
test two_continuing_outputs_fails() fail {
  run(
    add_output(
      testkit.transfer(),
      Output {
        ..testkit.title_output_of(testkit.transfer()),
        value: assets.from_lovelace(testkit.title_lovelace),
      },
    ),
  )
}

/// The second output has the title script as payment credential and a staking part.
test second_output_with_stake_part_fails() fail {
  run(
    add_output(
      testkit.transfer(),
      Output {
        ..testkit.title_output_of(testkit.transfer()),
        address: staked_title_address(),
        value: assets.from_lovelace(testkit.title_lovelace),
      },
    ),
  )
}

/// T6. The continuing output keeps the script but gains a staking part.
test output_at_staked_address_fails() fail {
  run(at_staked_address(testkit.transfer()))
}

/// The title goes to another script.
test output_at_other_script_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) {
        Output { ..out, address: address.from_script(fixtures.registry_policy) }
      },
    ),
  )
}

/// A forged UTxO that sits at a staked title address would have to continue at exactly that
/// address: here it moves to the enterprise address.
test staked_input_to_enterprise_address_fails() fail {
  let s = testkit.transfer()
  run(
    with_own_output(
      s,
      Output {
        ..testkit.title_input(s.datum).output,
        address: staked_title_address(),
      },
    ),
  )
}

/// The same input continuing at its own staked address passes: the rule is "the input's
/// address", staking part included.
test staked_input_continues_at_same_address_ok() {
  let s = testkit.transfer()
  run(
    with_own_output(
      s,
      Output {
        ..testkit.title_input(s.datum).output,
        address: staked_title_address(),
      },
    )
      |> at_staked_address,
  )
}

/// T6. A junk token rides along in the continuing output.
test output_with_junk_token_fails() fail {
  run(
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

/// The continuing output holds another name under the title policy.
test output_with_other_title_token_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) { Output { ..out, value: testkit.title_value("second") } },
    ),
  )
}

/// The continuing output holds only ADA; the token goes to a wallet.
test output_without_token_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) {
        Output { ..out, value: assets.from_lovelace(testkit.title_lovelace) }
      },
    )
      |> add_output(
          fixtures.key_output(
            fixtures.importer,
            testkit.title_value(fixtures.title_name),
          ),
        ),
  )
}

// --- Invariant 3: ADA cannot be drained --------------------------------------

/// One lovelace less than the input.
test ada_drained_fails() fail {
  run(drained(testkit.transfer()))
}

test ada_increase_ok() {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) {
        Output {
          ..out,
          value: assets.merge(out.value, assets.from_lovelace(1)),
        }
      },
    ),
  )
}

// --- Invariant 4: only permitted fields change -------------------------------

test version_change_fails() {
  none_pass(
    list.map(
      baselines(),
      map_output_datum(_, fn(d) { TitleDatum { ..d, version: 2 } }),
    ),
  )
}

test carrier_change_fails() {
  none_pass(
    list.map(
      baselines(),
      map_output_datum(_, fn(d) {
        TitleDatum { ..d, carrier: fixtures.stranger }
      }),
    ),
  )
}

test bl_commitment_change_fails() {
  none_pass(
    list.map(
      baselines(),
      map_output_datum(_, fn(d) {
        TitleDatum { ..d, bl_commitment: fixtures.terms_hash }
      }),
    ),
  )
}

test doc_commitment_change_fails() {
  none_pass(
    list.map(
      baselines(),
      map_output_datum(_, fn(d) {
        TitleDatum { ..d, doc_commitment: fixtures.terms_hash }
      }),
    ),
  )
}

// --- Invariant 5: no stray minting -------------------------------------------

/// Another title token is minted beside the spend.
test mint_during_spend_fails() fail {
  run(minting(testkit.transfer()))
}

/// The mint field burns the title token while the output still holds it. No balanced
/// transaction looks like this; the test pins "nothing under the policy", burns included.
test burn_during_spend_fails() fail {
  run(
    testkit.map_tx(
      testkit.transfer(),
      testkit.with_mint(_, assets.from_asset(
        fixtures.title_policy,
        fixtures.title_name,
        -1,
      )),
    ),
  )
}

/// Minting under another policy beside the spend is not this validator's business.
test mint_other_policy_during_spend_ok() {
  run(
    testkit.map_tx(
      testkit.transfer(),
      testkit.with_mint(_, assets.from_asset(
        fixtures.deposit_policy,
        "tUSD-D",
        1_000,
      )),
    ),
  )
}

// --- Invariant 6: inline datum -----------------------------------------------

test output_datum_hash_fails() fail {
  run(with_datum_hash(testkit.transfer()))
}

test output_without_datum_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) { Output { ..out, datum: NoDatum } },
    ),
  )
}

/// An inline datum that is not a `TitleDatum`.
test output_datum_of_other_type_fails() fail {
  run(
    testkit.map_title_output(
      testkit.transfer(),
      fn(out) { Output { ..out, datum: InlineDatum(fixtures.registry_datum) } },
    ),
  )
}

// --- The invariants under Pledge, ReleasePledge and Enforce ------------------
// Invariant 4 is covered for all four redeemers above.

test pledge_second_title_input_fails() fail {
  run(with_second_title(testkit.pledge()))
}

test pledge_output_at_staked_address_fails() fail {
  run(at_staked_address(testkit.pledge()))
}

test pledge_ada_drained_fails() fail {
  run(drained(testkit.pledge()))
}

test pledge_mint_during_spend_fails() fail {
  run(minting(testkit.pledge()))
}

test pledge_output_datum_hash_fails() fail {
  run(with_datum_hash(testkit.pledge()))
}

test release_pledge_second_title_input_fails() fail {
  run(with_second_title(testkit.release_pledge()))
}

test release_pledge_output_at_staked_address_fails() fail {
  run(at_staked_address(testkit.release_pledge()))
}

test release_pledge_ada_drained_fails() fail {
  run(drained(testkit.release_pledge()))
}

test release_pledge_mint_during_spend_fails() fail {
  run(minting(testkit.release_pledge()))
}

test release_pledge_output_datum_hash_fails() fail {
  run(with_datum_hash(testkit.release_pledge()))
}

test enforce_second_title_input_fails() fail {
  run(with_second_title(testkit.enforce()))
}

test enforce_output_at_staked_address_fails() fail {
  run(at_staked_address(testkit.enforce()))
}

test enforce_ada_drained_fails() fail {
  run(drained(testkit.enforce()))
}

test enforce_mint_during_spend_fails() fail {
  run(minting(testkit.enforce()))
}

test enforce_output_datum_hash_fails() fail {
  run(with_datum_hash(testkit.enforce()))
}

// --- Redeemers of #22: not built yet, every use halts ------------------------

/// A scenario for a redeemer that is not built: a title that continues unchanged, signed by
/// every key in the fixtures.
fn not_built(datum: TitleDatum, redeemer: TitleAction) -> Scenario {
  testkit.spend_scenario(datum, redeemer, datum)
    |> testkit.signed_by_only(
        [
          fixtures.exporter,
          fixtures.importer,
          fixtures.lender,
          fixtures.carrier,
          fixtures.bank_c,
          testkit.fee_sponsor,
        ],
      )
}

test list_halts_until_built() fail {
  run(
    testkit.with_output_datum(
      not_built(
        fixtures.title_active,
        List { terms: fixtures.atomic_swap_terms_unpledged },
      ),
      fixtures.title_listed_swap_unpledged,
    ),
  )
}

test cancel_listing_halts_until_built() fail {
  run(
    testkit.with_output_datum(
      not_built(fixtures.title_listed_swap_unpledged, CancelListing),
      fixtures.title_active,
    ),
  )
}

test buy_halts_until_built() fail {
  run(
    testkit.with_output_datum(
      not_built(fixtures.title_listed_swap_unpledged, Buy),
      TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
    ),
  )
}

test confirm_release_halts_until_built() fail {
  run(
    testkit.with_output_datum(
      not_built(
        fixtures.title_listed_bank_confirmed,
        ConfirmRelease { payment_ref: fixtures.payment_ref },
      ),
      TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
    ),
  )
}

/// Surrender spends the title with no continuing output and burns its token.
test surrender_halts_until_built() fail {
  let s = not_built(fixtures.title_active, Surrender)
  run(
    testkit.map_tx(
      s,
      fn(tx) {
        Transaction {
          ..tx,
          outputs: [testkit.change_output()],
          mint: assets.from_asset(
            fixtures.title_policy,
            fixtures.title_name,
            -1,
          ),
        }
      },
    ),
  )
}

/// Until #22, a pledged title has exactly two ways on: ReleasePledge and Enforce.
test pledged_title_stays_put_under_other_redeemers() {
  let pledged = fixtures.title_pledged
  let moved = TitleDatum { ..fixtures.title_active, holder: fixtures.importer }
  none_pass(
    [
      transfer_to_importer(pledged, moved),
      testkit.spend_scenario(
        pledged,
        redeemers.Pledge { pledge: fixtures.pledge },
        moved,
      ),
    ],
  )
}

// --- Datum shapes used above -------------------------------------------------

/// The fixtures these tests lean on have the statuses their names say.
test fixtures_have_expected_statuses() {
  and {
    fixtures.title_active.status == Active,
    fixtures.title_pledged.status == Pledged { pledge: fixtures.pledge },
    fixtures.title_listed_swap_pledged.status == Listed {
      pledge: Some(fixtures.pledge),
      terms: fixtures.atomic_swap_terms,
    },
    fixtures.title_listed_swap_unpledged.status == Listed {
      pledge: None,
      terms: fixtures.atomic_swap_terms_unpledged,
    },
    fixtures.title_active.holder == fixtures.exporter,
    fixtures.pledge.lender == fixtures.lender,
  }
}
