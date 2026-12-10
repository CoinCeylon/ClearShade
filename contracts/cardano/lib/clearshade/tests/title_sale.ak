//// Tests for the listing and settlement rules of `clearshade/title_rules` (DESIGN §5.4 "Spend
//// redeemers"): `List`, `CancelListing`, `Buy` (Mode B), `ConfirmRelease` (Mode A) and
//// `Surrender`. Names are stable: issue #22 and DESIGN §5.7 list them.
//// Every scenario is a `testkit` baseline with one thing changed.
////
//// A test marked `fail` covers a rule that halts the script (an `expect`); the others cover a
//// rule that makes the handler return False.

use aiken/collection/list
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use aiken/primitive/bytearray
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{
  DatumHash, InlineDatum, Input, NoDatum, Output, Transaction, ValidityRange,
}
use clearshade/fixtures
use clearshade/redeemers.{
  CancelListing, ConfirmRelease, List, Surrender, Transfer,
}
use clearshade/testkit.{Scenario}
use clearshade/types.{
  AtomicSwap, BankConfirmed, Listed, Pledged, RegistryDatum, SaleTerms,
  TitleDatum,
}
use clearshade/utils

// --- Builders ----------------------------------------------------------------

fn run(s: Scenario) -> Bool {
  testkit.run_spend(s)
}

/// No scenario in the list is accepted.
fn none_pass(scenarios: List<Scenario>) -> Bool {
  list.all(scenarios, fn(s) { !run(s) })
}

/// Every scenario in the list is accepted.
fn all_pass(scenarios: List<Scenario>) -> Bool {
  list.all(scenarios, run)
}

/// The scenario with another validity range.
fn within(s: Scenario, range: ValidityRange) -> Scenario {
  testkit.map_tx(s, testkit.with_validity_range(_, range))
}

/// The scenario with another redeemer and nothing else changed.
fn with_redeemer(s: Scenario, redeemer: redeemers.TitleAction) -> Scenario {
  Scenario { ..s, redeemer }
}

/// From `fixtures.now` to `upper`, with the upper bound inclusive or not.
fn ending(upper: Int, inclusive: Bool) -> ValidityRange {
  fixtures.range(fixtures.now, True, upper, inclusive)
}

/// From `lower` with no upper bound.
fn open_ended(lower: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(lower), is_inclusive: True },
    upper_bound: IntervalBound {
      bound_type: PositiveInfinity,
      is_inclusive: True,
    },
  }
}

/// No lower bound, up to `upper`.
fn until(upper: Int) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound {
      bound_type: NegativeInfinity,
      is_inclusive: True,
    },
    upper_bound: IntervalBound { bound_type: Finite(upper), is_inclusive: True },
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

/// Atomic-swap terms for the fixture buyer and expiry.
fn swap_terms(price: Int, lender_amount: Int) -> SaleTerms {
  SaleTerms {
    ..fixtures.atomic_swap_terms,
    settlement: AtomicSwap { price, lender_amount },
  }
}

/// Bank-confirmed terms for the fixture buyer and expiry.
fn bank_terms(buyer_bank: ByteArray, terms_hash: ByteArray) -> SaleTerms {
  SaleTerms {
    ..fixtures.bank_confirmed_terms,
    settlement: BankConfirmed { buyer_bank, terms_hash },
  }
}

/// The fixture title, pledged or not, listed with `terms`.
fn listed_with(pledged: Bool, terms: SaleTerms) -> TitleDatum {
  let from = testkit.unlisted(pledged)
  TitleDatum {
    ..from,
    status: Listed { pledge: testkit.pledge_of(from), terms },
  }
}

/// A List of the fixture title, pledged or not, with `terms`, written to the output exactly.
fn list_with(pledged: Bool, terms: SaleTerms) -> Scenario {
  testkit.spend_scenario(
    testkit.unlisted(pledged),
    List { terms },
    listed_with(pledged, terms),
  )
}

/// A registry copy without the auth NFT that lists `fixtures.stranger` as a bank.
fn fake_registry() -> Input {
  Input {
    ..fixtures.registry_copy_input(),
    output: Output {
      ..fixtures.registry_copy_input().output,
      datum: InlineDatum(
        RegistryDatum { ..fixtures.registry_datum, banks: [fixtures.stranger] },
      ),
    },
  }
}

/// The real registry after an update that removed Bank C.
fn registry_without_bank_c() -> Input {
  Input {
    ..fixtures.registry_input(),
    output: Output {
      ..fixtures.registry_input().output,
      datum: InlineDatum(
        RegistryDatum { ..fixtures.registry_datum, banks: [fixtures.lender] },
      ),
    },
  }
}

fn with_references(s: Scenario, references: List<Input>) -> Scenario {
  testkit.map_tx(s, testkit.with_reference_inputs(_, references))
}

/// Every key in the fixtures except the one named.
fn everybody_but(key: ByteArray) -> List<ByteArray> {
  list.filter(
    [
      fixtures.exporter,
      fixtures.importer,
      fixtures.lender,
      fixtures.carrier,
      fixtures.bank_c,
      fixtures.stranger,
      testkit.fee_sponsor,
    ],
    fn(k) { k != key },
  )
}

/// A Surrender of the fixture title with another datum.
fn surrender_of(datum: TitleDatum) -> Scenario {
  let s = testkit.surrender()
  testkit.with_own_output(
    Scenario { ..s, datum },
    testkit.title_input(datum).output,
  )
}

/// `quantity` of the title token `name` in a mint field.
fn title_mint(name: ByteArray, quantity: Int) -> assets.Assets {
  assets.from_asset(fixtures.title_policy, name, quantity)
}

// --- List: happy paths -------------------------------------------------------

test list_from_active_ok() {
  run(testkit.list_swap(False))
}

/// The pledge is carried into the listing; the lender signs too.
test list_from_pledged_ok() {
  let s = testkit.list_swap(True)
  and {
    run(s),
    output_datum(s).status == Listed {
      pledge: Some(fixtures.pledge),
      terms: fixtures.atomic_swap_terms,
    },
  }
}

test list_bank_confirmed_ok() {
  all_pass([testkit.list_bank(True), testkit.list_bank(False)])
}

/// An atomic-swap listing reads no registry.
test list_swap_without_registry_ok() {
  let s = testkit.list_swap(True)
  s.tx.reference_inputs == [] && run(s)
}

/// The lender may take the whole price, or agree to take nothing; the smallest price is 1.
test list_lender_amount_bounds_ok() {
  all_pass(
    [
      list_with(True, swap_terms(fixtures.price, fixtures.price)),
      list_with(True, swap_terms(fixtures.price, 0)),
      list_with(False, swap_terms(1, 0)),
      list_with(True, swap_terms(1, 1)),
    ],
  )
}

/// The range may end one millisecond before `expires_at`, inclusive, or at it, exclusive.
test list_up_to_expiry_ok() {
  all_pass(
    [
      within(testkit.list_swap(False), ending(expiry - 1, True)),
      within(testkit.list_swap(False), ending(expiry, False)),
    ],
  )
}

// --- List: signers -----------------------------------------------------------

/// Nobody; the fee sponsor; the buyer; the lender without the holder; a bank without the holder.
test list_without_holder_fails() {
  none_pass(
    [
      testkit.signed_by_only(testkit.list_swap(False), []),
      testkit.signed_by_only(testkit.list_swap(False), [testkit.fee_sponsor]),
      testkit.signed_by_only(
        testkit.list_swap(False),
        [fixtures.importer, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.list_swap(True),
        [fixtures.lender, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.list_bank(False),
        [fixtures.bank_c, testkit.fee_sponsor],
      ),
    ],
  )
}

/// The holder alone lists a pledged title, for a swap and for a bank-confirmed release.
test list_pledged_without_lender_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.list_swap(True),
        [fixtures.exporter, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.list_bank(True),
        [fixtures.exporter, fixtures.bank_c, testkit.fee_sponsor],
      ),
    ],
  )
}

// --- List: terms -------------------------------------------------------------

test list_to_holder_fails() {
  none_pass(
    [
      list_with(
        False,
        SaleTerms {
          ..fixtures.atomic_swap_terms_unpledged,
          buyer: fixtures.exporter,
        },
      ),
      list_with(
        True,
        SaleTerms { ..fixtures.atomic_swap_terms, buyer: fixtures.exporter },
      ),
    ],
  )
}

/// No upper bound; no bounds at all.
test list_without_upper_bound_fails() {
  none_pass(
    [
      within(testkit.list_swap(False), open_ended(fixtures.now)),
      within(testkit.list_swap(False), interval.everything),
    ],
  )
}

/// The range ends exactly at `expires_at`; just after it; it lies wholly after it.
test list_after_expiry_fails() {
  none_pass(
    [
      within(testkit.list_swap(False), ending(expiry, True)),
      within(testkit.list_swap(False), ending(expiry + 1, False)),
      within(testkit.list_swap(False), testkit.range_after(expiry)),
      within(testkit.list_bank(True), ending(expiry, True)),
    ],
  )
}

test list_zero_price_fails() {
  none_pass(
    [
      list_with(False, swap_terms(0, 0)),
      list_with(True, swap_terms(0, 0)),
      list_with(False, swap_terms(-1, 0)),
    ],
  )
}

test list_negative_lender_amount_fails() {
  none_pass(
    [
      list_with(True, swap_terms(fixtures.price, -1)),
      list_with(False, swap_terms(fixtures.price, -1)),
    ],
  )
}

test list_lender_amount_above_price_fails() {
  !run(list_with(True, swap_terms(fixtures.price, fixtures.price + 1)))
}

/// Without a pledge there is no lender to pay.
test list_unpledged_with_lender_amount_fails() {
  none_pass(
    [
      list_with(False, swap_terms(fixtures.price, 1)),
      list_with(False, swap_terms(fixtures.price, fixtures.lender_amount)),
    ],
  )
}

/// T3. The listing leaves the pledge out.
test list_drops_pledge_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.list_swap(True),
        TitleDatum {
          ..fixtures.title_pledged,
          status: Listed { pledge: None, terms: fixtures.atomic_swap_terms },
        },
      ),
      testkit.with_output_datum(
        testkit.list_bank(True),
        testkit.listed_bank(False),
      ),
    ],
  )
}

/// The listing carries a pledge that differs from the title's in one field.
test list_changes_pledge_fails() {
  let listing_pledge = fn(pledge) {
    testkit.with_output_datum(
      testkit.list_swap(True),
      TitleDatum {
        ..fixtures.title_pledged,
        status: Listed {
          pledge: Some(pledge),
          terms: fixtures.atomic_swap_terms,
        },
      },
    )
  }
  none_pass(
    [
      listing_pledge(
        types.Pledge { ..fixtures.pledge, lender: fixtures.stranger },
      ),
      listing_pledge(
        types.Pledge {
          ..fixtures.pledge,
          enforceable_after: fixtures.enforceable_after + 1,
        },
      ),
      listing_pledge(
        types.Pledge {
          ..fixtures.pledge,
          claim_commitment: fixtures.terms_hash,
        },
      ),
    ],
  )
}

/// An unpledged title cannot gain a pledge by being listed.
test list_adds_pledge_fails() {
  !run(
    testkit.with_output_datum(
      testkit.list_swap(False),
      TitleDatum {
        ..fixtures.title_active,
        status: Listed {
          pledge: Some(fixtures.pledge),
          terms: fixtures.atomic_swap_terms_unpledged,
        },
      },
    ),
  )
}

/// The buyer's bank is a stranger, a registry carrier, a registry admin.
test list_bank_not_in_registry_fails() {
  let with_bank = fn(bank) {
    list_with(False, bank_terms(bank, fixtures.terms_hash))
      |> testkit.with_registry
  }
  none_pass(
    [
      with_bank(fixtures.stranger),
      with_bank(fixtures.carrier),
      with_bank(fixtures.admin_1),
    ],
  )
}

test list_bank_without_registry_fails() fail {
  run(with_references(testkit.list_bank(False), []))
}

/// The buyer's bank is a bank only in a registry copy that does not hold the auth NFT.
test list_bank_only_in_registry_copy_fails() fail {
  run(
    list_with(False, bank_terms(fixtures.stranger, fixtures.terms_hash))
      |> with_references([fake_registry()]),
  )
}

/// With the real registry beside the copy, the copy counts for nothing.
test list_bank_in_copy_beside_real_registry_fails() {
  !run(
    list_with(False, bank_terms(fixtures.stranger, fixtures.terms_hash))
      |> with_references([fake_registry(), fixtures.registry_input()]),
  )
}

/// 31 bytes, 33 bytes and empty.
test list_short_terms_hash_fails() {
  let with_hash = fn(hash) {
    list_with(True, bank_terms(fixtures.bank_c, hash))
      |> testkit.with_registry
  }
  none_pass(
    [
      with_hash(bytearray.take(fixtures.terms_hash, 31)),
      with_hash(bytearray.concat(fixtures.terms_hash, #"00")),
      with_hash(""),
    ],
  )
}

test list_from_listed_fails() fail {
  run(
    testkit.spend_scenario(
      testkit.listed_swap(False),
      List { terms: fixtures.atomic_swap_terms_unpledged },
      testkit.listed_swap(False),
    ),
  )
}

/// A pledged listing cannot be re-listed either, even with the lender's signature.
test list_from_listed_pledged_fails() fail {
  run(
    testkit.spend_scenario(
      testkit.listed_swap(True),
      List { terms: swap_terms(fixtures.price, 0) },
      listed_with(True, swap_terms(fixtures.price, 0)),
    )
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

// --- List: the output --------------------------------------------------------

/// The output's terms differ from the redeemer's in one field at a time.
test list_output_terms_differ_from_redeemer_fails() {
  let writing = fn(terms) {
    testkit.with_output_datum(testkit.list_swap(True), listed_with(True, terms))
  }
  none_pass(
    [
      writing(
        SaleTerms { ..fixtures.atomic_swap_terms, buyer: fixtures.stranger },
      ),
      writing(
        SaleTerms { ..fixtures.atomic_swap_terms, expires_at: expiry + 1 },
      ),
      writing(swap_terms(fixtures.price - 1, fixtures.lender_amount)),
      writing(swap_terms(fixtures.price, fixtures.lender_amount - 1)),
      writing(fixtures.bank_confirmed_terms),
    ],
  )
}

test list_changes_holder_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.list_swap(False),
        TitleDatum { ..testkit.listed_swap(False), holder: fixtures.importer },
      ),
      testkit.with_output_datum(
        testkit.list_swap(True),
        TitleDatum { ..testkit.listed_swap(True), holder: fixtures.lender },
      ),
    ],
  )
}

/// The output stays as it was instead of becoming Listed.
test list_output_not_listed_fails() {
  none_pass(
    [
      testkit.with_output_datum(testkit.list_swap(False), fixtures.title_active),
      testkit.with_output_datum(testkit.list_swap(True), fixtures.title_pledged),
      testkit.with_output_datum(testkit.list_swap(True), fixtures.title_active),
    ],
  )
}

// --- CancelListing: who may cancel -------------------------------------------

/// The holder cancels a swap listing, pledged or not, and a bank-confirmed listing.
test cancel_by_holder_ok() {
  all_pass(
    [
      testkit.cancel(True),
      testkit.cancel(False),
      testkit.spend_scenario(
        testkit.listed_bank(True),
        CancelListing,
        fixtures.title_pledged,
      ),
      testkit.spend_scenario(
        testkit.listed_bank(False),
        CancelListing,
        fixtures.title_active,
      ),
    ],
  )
}

/// T3. A listing with a pledge returns to Pledged with the same pledge.
test cancel_restores_pledge() {
  let s = testkit.cancel(True)
  and {
    s.datum.status == Listed {
      pledge: Some(fixtures.pledge),
      terms: fixtures.atomic_swap_terms,
    },
    output_datum(s) == fixtures.title_pledged,
    run(s),
  }
}

/// T22. Only the lender signs, before expiry.
test lender_cancels_listing() {
  let s = testkit.signed_by_only(testkit.cancel(True), [fixtures.lender])
  and {
    utils.valid_before(s.tx.validity_range, expiry),
    run(s),
  }
}

/// Nobody signs, and the range starts after `expires_at`: stale listings can be cleared.
test anyone_cancels_after_expiry() {
  let late = fn(pledged, signers) {
    testkit.cancel(pledged)
      |> testkit.signed_by_only(signers)
      |> within(testkit.range_after(expiry))
  }
  all_pass(
    [
      late(True, []),
      late(False, []),
      late(True, [fixtures.stranger, testkit.fee_sponsor]),
    ],
  )
}

/// Neither the holder nor the lender signs, and the listing has not expired: the range is the
/// baseline's; it starts exactly at `expires_at`; it starts before and ends after.
test stranger_cancels_before_expiry_fails() {
  let by_stranger = fn(pledged) {
    testkit.signed_by_only(
      testkit.cancel(pledged),
      [fixtures.stranger, testkit.fee_sponsor],
    )
  }
  none_pass(
    [
      by_stranger(True),
      by_stranger(False),
      within(
        by_stranger(True),
        fixtures.range(expiry, True, expiry + testkit.validity_ms, True),
      ),
      within(
        by_stranger(True),
        fixtures.range(fixtures.now, True, expiry + testkit.validity_ms, True),
      ),
    ],
  )
}

/// An exclusive lower bound at `expires_at` starts after it.
test cancel_after_exclusive_expiry_bound_ok() {
  run(
    testkit.cancel(True)
      |> testkit.signed_by_only([])
      |> within(
          fixtures.range(expiry, False, expiry + testkit.validity_ms, True),
        ),
  )
}

/// Nobody signs and the range has no lower bound, though it ends after `expires_at`.
test cancel_without_lower_bound_fails() {
  none_pass(
    [
      testkit.cancel(True)
        |> testkit.signed_by_only([])
        |> within(until(expiry + testkit.validity_ms)),
      testkit.cancel(True)
        |> testkit.signed_by_only([])
        |> within(interval.everything),
    ],
  )
}

/// Before expiry the buyer cannot cancel, nor can a registry bank that is not the lender.
test cancel_by_buyer_or_other_bank_fails() {
  none_pass(
    [
      testkit.signed_by_only(testkit.cancel(True), [fixtures.importer]),
      testkit.signed_by_only(testkit.cancel(True), [fixtures.bank_c]),
      testkit.signed_by_only(testkit.cancel(True), [fixtures.carrier]),
    ],
  )
}

/// Without a pledge there is no lender: the key that lends elsewhere counts for nothing.
test cancel_unpledged_by_lender_key_fails() {
  !run(testkit.signed_by_only(testkit.cancel(False), [fixtures.lender]))
}

// --- CancelListing: the output -----------------------------------------------

/// T3. The pledge is dropped: by the holder, by the lender, and by anyone after expiry.
test cancel_drops_pledge_fails() {
  let dropped = testkit.with_output_datum(
    testkit.cancel(True),
    fixtures.title_active,
  )
  none_pass(
    [
      dropped,
      testkit.signed_by_only(dropped, [fixtures.lender]),
      testkit.signed_by_only(dropped, everybody_but(fixtures.stranger)),
      dropped
        |> testkit.signed_by_only([])
        |> within(testkit.range_after(expiry)),
    ],
  )
}

/// The pledge comes back with one field changed.
test cancel_changes_pledge_fails() {
  let restoring = fn(pledge) {
    testkit.with_output_datum(
      testkit.cancel(True),
      TitleDatum { ..fixtures.title_active, status: Pledged { pledge } },
    )
  }
  none_pass(
    [
      restoring(types.Pledge { ..fixtures.pledge, lender: fixtures.stranger }),
      restoring(
        types.Pledge {
          ..fixtures.pledge,
          enforceable_after: fixtures.enforceable_after + 604_800_000,
        },
      ),
      restoring(
        types.Pledge { ..fixtures.pledge, report_hash: fixtures.terms_hash },
      ),
    ],
  )
}

/// The holder changes: by the holder, by the lender, and by a stranger after expiry.
test cancel_changes_holder_fails() {
  let to_importer = testkit.with_output_datum(
    testkit.cancel(False),
    TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
  )
  let to_lender = testkit.with_output_datum(
    testkit.cancel(True),
    TitleDatum { ..fixtures.title_pledged, holder: fixtures.lender },
  )
  let to_stranger = testkit.with_output_datum(
    testkit.cancel(True),
    TitleDatum { ..fixtures.title_pledged, holder: fixtures.stranger },
  )
    |> testkit.signed_by_only([fixtures.stranger])
    |> within(testkit.range_after(expiry))
  none_pass(
    [
      to_importer,
      to_lender,
      testkit.signed_by_only(to_lender, [fixtures.lender]),
      to_stranger,
    ],
  )
}

/// An unpledged listing cannot come back Pledged.
test cancel_adds_pledge_fails() {
  !run(
    testkit.with_output_datum(testkit.cancel(False), fixtures.title_pledged)
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

test cancel_output_still_listed_fails() {
  none_pass(
    [
      testkit.with_output_datum(testkit.cancel(True), testkit.listed_swap(True)),
      testkit.with_output_datum(
        testkit.cancel(False),
        testkit.listed_swap(False),
      ),
    ],
  )
}

test cancel_on_active_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_active,
      CancelListing,
      fixtures.title_active,
    ),
  )
}

test cancel_on_pledged_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_pledged,
      CancelListing,
      fixtures.title_pledged,
    )
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

// --- Buy: happy paths --------------------------------------------------------

/// The lender is paid `lender_amount` and the holder the rest; the pledge is cleared.
test buy_ok_pledged() {
  let s = testkit.buy(True)
  and {
    run(s),
    output_datum(s) == testkit.sold(),
  }
}

/// Only the buyer signs: the buyer's wallet pays the fee (DESIGN §5.5).
test buy_signed_by_buyer_alone_ok() {
  let s = testkit.buy(True)
  s.tx.extra_signatories == [fixtures.importer] && run(s)
}

/// Without a pledge the whole price goes to the holder and no output pays a lender.
test buy_unpledged_pays_holder_only() {
  let s = testkit.buy(False)
  and {
    run(s),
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

/// The lender takes the whole price: no output to the holder is needed.
test buy_lender_amount_equals_price() {
  let s = testkit.buy_paying(
    listed_with(True, swap_terms(fixtures.price, fixtures.price)),
    [testkit.lender_payment(fixtures.price)],
  )
  and {
    run(s),
    !list.any(s.tx.outputs, utils.pays_to_key(_, fixtures.exporter)),
  }
}

/// The lender agreed to `lender_amount` 0 when the title was listed: the holder is paid the
/// price and the pledge is cleared without an output to the lender.
test buy_pledged_with_zero_lender_amount_ok() {
  run(
    testkit.buy_paying(
      listed_with(True, swap_terms(fixtures.price, 0)),
      [testkit.holder_payment(fixtures.price)],
    ),
  )
}

/// More than the minimum is accepted, and the order of the payment outputs does not matter.
test buy_overpaying_or_reordered_ok() {
  all_pass(
    [
      testkit.buy_paying(
        testkit.listed_swap(True),
        [
          testkit.lender_payment(fixtures.lender_amount + 1),
          testkit.holder_payment(fixtures.price - fixtures.lender_amount + 1),
        ],
      ),
      testkit.buy_paying(
        testkit.listed_swap(True),
        list.reverse(testkit.buy_payments(True)),
      ),
    ],
  )
}

/// Payment outputs are matched by payment credential: a staking part does not matter.
test buy_payment_at_staked_key_address_ok() {
  run(
    testkit.buy_paying(
      testkit.listed_swap(False),
      [
        Output {
          ..fixtures.staked_key_output(
            fixtures.exporter,
            testkit.holder_payment(fixtures.price).value,
          ),
          datum: InlineDatum(testkit.title_ref()),
        },
      ],
    ),
  )
}

/// The range may end one millisecond before `expires_at`, inclusive, or at it, exclusive.
test buy_up_to_expiry_ok() {
  all_pass(
    [
      within(testkit.buy(True), ending(expiry - 1, True)),
      within(testkit.buy(True), ending(expiry, False)),
    ],
  )
}

// --- Buy: signer and time ----------------------------------------------------

/// Nobody; everybody but the buyer.
test buy_without_buyer_fails() {
  none_pass(
    [
      testkit.signed_by_only(testkit.buy(True), []),
      testkit.signed_by_only(
        testkit.buy(True),
        everybody_but(fixtures.importer),
      ),
      testkit.signed_by_only(
        testkit.buy(False),
        everybody_but(fixtures.importer),
      ),
    ],
  )
}

/// The range ends exactly at `expires_at`, or lies after it.
test buy_after_expiry_fails() {
  none_pass(
    [
      within(testkit.buy(True), ending(expiry, True)),
      within(testkit.buy(True), ending(expiry + 1, False)),
      within(testkit.buy(True), testkit.range_after(expiry)),
      within(testkit.buy(False), ending(expiry, True)),
    ],
  )
}

/// No upper bound; no bounds at all.
test buy_without_upper_bound_fails() {
  none_pass(
    [
      within(testkit.buy(True), open_ended(fixtures.now)),
      within(testkit.buy(True), interval.everything),
      within(testkit.buy(False), open_ended(fixtures.now)),
    ],
  )
}

// --- Buy: payments -----------------------------------------------------------

/// T22. The lender's output holds one base unit less than `lender_amount`.
test underpay_lender_fails() {
  !run(
    testkit.buy_paying(
      testkit.listed_swap(True),
      [
        testkit.lender_payment(fixtures.lender_amount - 1),
        testkit.holder_payment(fixtures.price - fixtures.lender_amount),
      ],
    ),
  )
}

/// The holder's output holds one base unit less than its share, pledged and unpledged.
test underpay_holder_fails() {
  none_pass(
    [
      testkit.buy_paying(
        testkit.listed_swap(True),
        [
          testkit.lender_payment(fixtures.lender_amount),
          testkit.holder_payment(fixtures.price - fixtures.lender_amount - 1),
        ],
      ),
      testkit.buy_paying(
        testkit.listed_swap(False),
        [testkit.holder_payment(fixtures.price - 1)],
      ),
    ],
  )
}

/// The lender is left out, though the holder receives the whole price.
test buy_without_lender_payment_fails() {
  none_pass(
    [
      testkit.buy_paying(
        testkit.listed_swap(True),
        [testkit.holder_payment(fixtures.price - fixtures.lender_amount)],
      ),
      testkit.buy_paying(
        testkit.listed_swap(True),
        [testkit.holder_payment(fixtures.price)],
      ),
    ],
  )
}

/// The holder is left out, though the lender receives the whole price; nobody is paid.
test buy_without_holder_payment_fails() {
  none_pass(
    [
      testkit.buy_paying(
        testkit.listed_swap(True),
        [testkit.lender_payment(fixtures.lender_amount)],
      ),
      testkit.buy_paying(
        testkit.listed_swap(True),
        [testkit.lender_payment(fixtures.price)],
      ),
      testkit.buy_paying(testkit.listed_swap(False), []),
    ],
  )
}

/// Each party receives the other's share: the lender ends up short.
test buy_payments_swapped_fails() {
  !run(
    testkit.buy_paying(
      testkit.listed_swap(True),
      [
        testkit.lender_payment(fixtures.price - fixtures.lender_amount),
        testkit.holder_payment(fixtures.lender_amount),
      ],
    ),
  )
}

/// A share split over two outputs is not one output holding the minimum.
test buy_payment_split_across_outputs_fails() {
  !run(
    testkit.buy_paying(
      testkit.listed_swap(False),
      [testkit.holder_payment(fixtures.price - 1), testkit.holder_payment(1)],
    ),
  )
}

/// A payment output carries no datum, or a datum hash, or inline data that is not the out-ref.
test buy_payment_without_out_ref_datum_fails() {
  let lender_with = fn(datum) {
    testkit.buy_paying(
      testkit.listed_swap(True),
      [
        Output { ..testkit.lender_payment(fixtures.lender_amount), datum },
        testkit.holder_payment(fixtures.price - fixtures.lender_amount),
      ],
    )
  }
  let holder_with = fn(datum) {
    testkit.buy_paying(
      testkit.listed_swap(False),
      [Output { ..testkit.holder_payment(fixtures.price), datum }],
    )
  }
  none_pass(
    [
      lender_with(NoDatum),
      lender_with(DatumHash(fixtures.terms_hash)),
      lender_with(InlineDatum(fixtures.payment_ref)),
      holder_with(NoDatum),
      holder_with(DatumHash(fixtures.terms_hash)),
      holder_with(InlineDatum(fixtures.title_name)),
    ],
  )
}

/// T5. A payment is tagged with another title's out-ref, the buyer's own input, or the same
/// transaction ID with another index.
test buy_payment_with_other_out_ref_fails() {
  let holder_tagged = fn(tag) {
    testkit.buy_paying(
      testkit.listed_swap(False),
      [testkit.payment_output(fixtures.exporter, fixtures.price, tag)],
    )
  }
  let lender_tagged = fn(tag) {
    testkit.buy_paying(
      testkit.listed_swap(True),
      [
        testkit.payment_output(fixtures.lender, fixtures.lender_amount, tag),
        testkit.holder_payment(fixtures.price - fixtures.lender_amount),
      ],
    )
  }
  none_pass(
    [
      holder_tagged(testkit.second_title_input().output_reference),
      holder_tagged(testkit.wallet_ref()),
      holder_tagged(fixtures.out_ref(0)),
      lender_tagged(testkit.second_title_input().output_reference),
      lender_tagged(fixtures.seed),
    ],
  )
}

/// The right amount in a token that is not tUSD-D: another policy with the same name, the
/// deposit policy with another name, and plain ADA.
test buy_paid_in_other_token_fails() {
  let paying = fn(value) {
    testkit.buy_paying(
      testkit.listed_swap(False),
      [Output { ..testkit.holder_payment(fixtures.price), value }],
    )
  }
  none_pass(
    [
      paying(
        assets.from_lovelace(2_000_000)
          |> assets.add(
              fixtures.junk_policy,
              utils.deposit_asset_name,
              fixtures.price,
            ),
      ),
      paying(
        assets.from_lovelace(2_000_000)
          |> assets.add(fixtures.deposit_policy, "tUSD-X", fixtures.price),
      ),
      paying(assets.from_lovelace(fixtures.price)),
    ],
  )
}

/// A share goes to a key that is not owed it: the lender's to a stranger, the holder's back
/// to the buyer.
test buy_payment_to_other_key_fails() {
  none_pass(
    [
      testkit.buy_paying(
        testkit.listed_swap(True),
        [
          testkit.payment_output(
            fixtures.stranger,
            fixtures.lender_amount,
            testkit.title_ref(),
          ),
          testkit.holder_payment(fixtures.price - fixtures.lender_amount),
        ],
      ),
      testkit.buy_paying(
        testkit.listed_swap(False),
        [
          testkit.payment_output(
            fixtures.importer,
            fixtures.price,
            testkit.title_ref(),
          ),
        ],
      ),
    ],
  )
}

/// The payment goes to a script whose hash has the same bytes as the holder's key.
test buy_payment_to_script_fails() {
  !run(
    testkit.buy_paying(
      testkit.listed_swap(False),
      [
        Output {
          ..testkit.holder_payment(fixtures.price),
          address: Address {
            payment_credential: Script(fixtures.exporter),
            stake_credential: None,
          },
        },
      ],
    ),
  )
}

// --- Buy: the listing and the output -----------------------------------------

/// A bank-confirmed listing cannot be bought on-chain.
test buy_bank_confirmed_listing_fails() fail {
  run(
    testkit.buy_paying(
      testkit.listed_bank(False),
      [testkit.holder_payment(fixtures.price)],
    ),
  )
}

test buy_on_active_fails() fail {
  run(
    testkit.buy_paying(
      fixtures.title_active,
      [testkit.holder_payment(fixtures.price)],
    )
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

test buy_on_pledged_fails() fail {
  run(
    testkit.buy_paying(fixtures.title_pledged, testkit.buy_payments(True))
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

/// The output names a holder other than the listing's buyer, or keeps the seller.
test buy_wrong_new_holder_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.buy(True),
        TitleDatum { ..fixtures.title_active, holder: fixtures.stranger },
      ),
      testkit.with_output_datum(testkit.buy(True), fixtures.title_active),
      testkit.with_output_datum(
        testkit.buy(False),
        TitleDatum { ..fixtures.title_active, holder: fixtures.lender },
      ),
    ],
  )
}

/// The output keeps the pledge or the listing under the new holder.
test buy_output_not_active_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.buy(True),
        TitleDatum { ..fixtures.title_pledged, holder: fixtures.importer },
      ),
      testkit.with_output_datum(
        testkit.buy(True),
        TitleDatum { ..testkit.listed_swap(True), holder: fixtures.importer },
      ),
    ],
  )
}

// --- ConfirmRelease ----------------------------------------------------------

test confirm_release_pledged_ok() {
  let s = testkit.confirm_release(True)
  and {
    run(s),
    output_datum(s) == testkit.sold(),
  }
}

test confirm_release_unpledged_ok() {
  run(testkit.confirm_release(False))
}

/// The buyer does not sign: the buyer's bank confirms the payment.
test confirm_release_without_buyer_signature_ok() {
  let s = testkit.confirm_release(True)
  and {
    !list.has(s.tx.extra_signatories, fixtures.importer),
    run(s),
  }
}

/// T13. The buyer's bank and the lender sign, the holder does not; the buyer signs instead.
test confirm_release_without_holder_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.confirm_release(True),
        [fixtures.bank_c, fixtures.lender, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.confirm_release(True),
        everybody_but(fixtures.exporter),
      ),
      testkit.signed_by_only(
        testkit.confirm_release(False),
        [fixtures.bank_c, testkit.fee_sponsor],
      ),
    ],
  )
}

/// The holder and the lender sign without the buyer's bank; everybody but that bank signs
/// (the lender's key is a registry bank too, and the buyer is not a bank).
test confirm_release_without_buyer_bank_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.confirm_release(True),
        [fixtures.exporter, fixtures.lender, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.confirm_release(True),
        everybody_but(fixtures.bank_c),
      ),
      testkit.signed_by_only(
        testkit.confirm_release(False),
        [fixtures.exporter, testkit.fee_sponsor],
      ),
    ],
  )
}

test confirm_release_without_lender_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.confirm_release(True),
        [fixtures.bank_c, fixtures.exporter, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.confirm_release(True),
        everybody_but(fixtures.lender),
      ),
    ],
  )
}

/// The buyer's bank was a registry bank when the title was listed and has since been removed.
test confirm_release_bank_removed_from_registry_fails() {
  none_pass(
    [
      with_references(
        testkit.confirm_release(True),
        [registry_without_bank_c()],
      ),
      with_references(
        testkit.confirm_release(False),
        [registry_without_bank_c()],
      ),
    ],
  )
}

test confirm_release_without_registry_fails() fail {
  run(with_references(testkit.confirm_release(True), []))
}

/// Only a registry copy without the auth NFT is referenced.
test confirm_release_registry_copy_only_fails() fail {
  run(
    with_references(
      testkit.confirm_release(True),
      [fixtures.registry_copy_input()],
    ),
  )
}

/// The range ends exactly at `expires_at`, or lies after it.
test confirm_release_after_expiry_fails() {
  none_pass(
    [
      within(testkit.confirm_release(True), ending(expiry, True)),
      within(testkit.confirm_release(True), testkit.range_after(expiry)),
      within(testkit.confirm_release(False), ending(expiry, True)),
    ],
  )
}

test confirm_release_without_upper_bound_fails() {
  none_pass(
    [
      within(testkit.confirm_release(True), open_ended(fixtures.now)),
      within(testkit.confirm_release(True), interval.everything),
    ],
  )
}

/// 31 bytes, 33 bytes and empty.
test confirm_release_short_payment_ref_fails() {
  let with_ref = fn(payment_ref) {
    with_redeemer(testkit.confirm_release(True), ConfirmRelease { payment_ref })
  }
  none_pass(
    [
      with_ref(bytearray.take(fixtures.payment_ref, 31)),
      with_ref(bytearray.concat(fixtures.payment_ref, #"00")),
      with_ref(""),
    ],
  )
}

/// An atomic-swap listing cannot be released by signatures: it has to be paid for.
test confirm_release_on_atomic_swap_fails() fail {
  run(
    testkit.spend_scenario(
      testkit.listed_swap(True),
      ConfirmRelease { payment_ref: fixtures.payment_ref },
      testkit.sold(),
    )
      |> testkit.with_registry
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

test confirm_release_on_active_fails() fail {
  run(
    testkit.spend_scenario(
      fixtures.title_active,
      ConfirmRelease { payment_ref: fixtures.payment_ref },
      testkit.sold(),
    )
      |> testkit.with_registry
      |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
  )
}

/// The output names a holder other than the listing's buyer: a stranger, the seller, the bank.
test confirm_release_wrong_new_holder_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.confirm_release(True),
        TitleDatum { ..fixtures.title_active, holder: fixtures.stranger },
      ),
      testkit.with_output_datum(
        testkit.confirm_release(True),
        fixtures.title_active,
      ),
      testkit.with_output_datum(
        testkit.confirm_release(False),
        TitleDatum { ..fixtures.title_active, holder: fixtures.bank_c },
      ),
    ],
  )
}

/// The output keeps the pledge or the listing under the new holder.
test confirm_release_output_not_active_fails() {
  none_pass(
    [
      testkit.with_output_datum(
        testkit.confirm_release(True),
        TitleDatum { ..fixtures.title_pledged, holder: fixtures.importer },
      ),
      testkit.with_output_datum(
        testkit.confirm_release(True),
        TitleDatum { ..testkit.listed_bank(True), holder: fixtures.importer },
      ),
    ],
  )
}

// --- Surrender ---------------------------------------------------------------

/// The title leaves the contract: no output goes to the title script and the token is burned.
test surrender_ok() {
  let s = testkit.surrender()
  and {
    run(s),
    !list.any(
      s.tx.outputs,
      utils.has_script_credential(_, fixtures.title_policy),
    ),
    s.tx.mint == title_mint(fixtures.title_name, -1),
  }
}

/// A burn or mint under another policy beside the surrender is not this validator's business.
test surrender_beside_other_policy_burn_ok() {
  run(
    testkit.map_tx(
      testkit.surrender(),
      testkit.with_mint(_, assets.merge(
        title_mint(fixtures.title_name, -1),
        testkit.tusd(-1_000),
      )),
    ),
  )
}

/// T2. A pledged title cannot be destroyed: the holder and the carrier sign and the token is
/// burned; the same with the lender's signature too.
test surrender_while_pledged_fails() {
  none_pass(
    [
      surrender_of(fixtures.title_pledged),
      surrender_of(fixtures.title_pledged)
        |> testkit.signed_by_only(everybody_but(fixtures.stranger)),
    ],
  )
}

test surrender_while_listed_fails() {
  none_pass(
    [
      surrender_of(testkit.listed_swap(False)),
      surrender_of(testkit.listed_swap(True)),
      surrender_of(testkit.listed_bank(True)),
    ],
  )
}

test surrender_without_holder_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.surrender(),
        [fixtures.carrier, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.surrender(),
        everybody_but(fixtures.exporter),
      ),
    ],
  )
}

/// The holder alone; everybody but the carrier named in the datum.
test surrender_without_carrier_fails() {
  none_pass(
    [
      testkit.signed_by_only(
        testkit.surrender(),
        [fixtures.exporter, testkit.fee_sponsor],
      ),
      testkit.signed_by_only(
        testkit.surrender(),
        everybody_but(fixtures.carrier),
      ),
    ],
  )
}

/// Nothing is burned: the mint field is empty, and the token moves to the holder's wallet.
test surrender_without_burn_fails() {
  let unburned = testkit.map_tx(
    testkit.surrender(),
    testkit.with_mint(_, assets.zero),
  )
  none_pass(
    [
      unburned,
      testkit.add_output(
        unburned,
        fixtures.key_output(
          fixtures.exporter,
          testkit.title_value(fixtures.title_name),
        ),
      ),
    ],
  )
}

/// The mint burns a title token, but not this input's.
test surrender_burns_other_token_fails() {
  !run(
    testkit.map_tx(
      testkit.surrender(),
      testkit.with_mint(_, title_mint("second", -1)),
    ),
  )
}

/// Two titles are spent with `Surrender` and both tokens are burned: each input asks for a
/// mint field that holds only its own token, so neither spend passes.
test surrender_two_titles_fails() {
  let both = testkit.surrender()
    |> testkit.with_second_title
    |> testkit.map_tx(
        testkit.with_mint(_, assets.merge(
          title_mint(fixtures.title_name, -1),
          title_mint("second", -1),
        )),
      )
  none_pass(
    [
      both,
      Scenario {
        ..both,
        own_ref: testkit.second_title_input().output_reference,
      },
    ],
  )
}

/// The burn of this token rides with another burn or a mint under the title policy, though
/// only this title is spent.
test surrender_with_other_title_mint_fails() {
  let minting = fn(extra) {
    testkit.map_tx(
      testkit.surrender(),
      testkit.with_mint(_, assets.merge(
        title_mint(fixtures.title_name, -1),
        extra,
      )),
    )
  }
  none_pass(
    [minting(title_mint("second", -1)), minting(title_mint("minted", 1))],
  )
}

/// The quantity is not -1: two are burned, or one is minted.
test surrender_wrong_quantity_fails() {
  let quantity = fn(q) {
    testkit.map_tx(
      testkit.surrender(),
      testkit.with_mint(_, title_mint(fixtures.title_name, q)),
    )
  }
  none_pass([quantity(-2), quantity(1)])
}

/// A forged UTxO at the title address holds no title token, so it cannot be surrendered,
/// even beside a burn of a real token.
test surrender_forged_utxo_fails() fail {
  let s = testkit.surrender()
  run(
    testkit.with_own_output(
      s,
      Output {
        ..testkit.title_input(s.datum).output,
        value: assets.from_lovelace(testkit.title_lovelace),
      },
    ),
  )
}

/// The input holds two names under the title policy. The mint rules never produce this; the
/// test pins "exactly one token" on its own.
test surrender_input_with_two_tokens_fails() fail {
  let s = testkit.surrender()
  run(
    testkit.with_own_output(
      s,
      Output {
        ..testkit.title_input(s.datum).output,
        value: assets.merge(
          testkit.title_value(fixtures.title_name),
          testkit.title_token("second"),
        ),
      },
    ),
  )
}

test surrender_own_ref_not_among_inputs_fails() fail {
  run(Scenario { ..testkit.surrender(), own_ref: fixtures.out_ref(99) })
}

/// One title is surrendered while another is transferred in the same transaction: the
/// transfer sees two title inputs and a burn under the policy.
test transfer_beside_surrender_fails() fail {
  run(
    testkit.transfer()
      |> testkit.with_second_title
      |> testkit.map_tx(testkit.with_mint(_, title_mint("second", -1))),
  )
}

/// The same transaction seen from the surrendered title: its own rules pass, so it is the
/// other spend that refuses the transaction.
test surrender_beside_transfer_is_refused_by_the_transfer() {
  let tx = testkit.transfer()
    |> testkit.with_second_title
    |> testkit.map_tx(testkit.with_mint(_, title_mint("second", -1)))
    |> testkit.signed_by_only(
        [fixtures.exporter, fixtures.carrier, testkit.fee_sponsor],
      )
  and {
    run(
      Scenario {
        datum: fixtures.title_active,
        redeemer: Surrender,
        own_ref: testkit.second_title_input().output_reference,
        tx: tx.tx,
      },
    ),
    tx.redeemer == Transfer { new_holder: fixtures.importer },
  }
}

// --- The invariants under List, CancelListing, Buy and ConfirmRelease --------
// Invariant 4 is covered for every redeemer in `clearshade/tests/title_spend`.

test list_second_title_input_fails() fail {
  run(testkit.with_second_title(testkit.list_swap(True)))
}

test list_output_at_staked_address_fails() fail {
  run(testkit.at_staked_address(testkit.list_swap(True)))
}

test list_ada_drained_fails() fail {
  run(testkit.drained(testkit.list_swap(True)))
}

test list_mint_during_spend_fails() fail {
  run(testkit.minting(testkit.list_swap(True)))
}

test list_output_datum_hash_fails() fail {
  run(testkit.with_datum_hash(testkit.list_swap(True)))
}

test cancel_second_title_input_fails() fail {
  run(testkit.with_second_title(testkit.cancel(True)))
}

test cancel_output_at_staked_address_fails() fail {
  run(testkit.at_staked_address(testkit.cancel(True)))
}

test cancel_ada_drained_fails() fail {
  run(testkit.drained(testkit.cancel(True)))
}

test cancel_mint_during_spend_fails() fail {
  run(testkit.minting(testkit.cancel(True)))
}

test cancel_output_datum_hash_fails() fail {
  run(testkit.with_datum_hash(testkit.cancel(True)))
}

test buy_second_title_input_fails() fail {
  run(testkit.with_second_title(testkit.buy(True)))
}

test buy_output_at_staked_address_fails() fail {
  run(testkit.at_staked_address(testkit.buy(True)))
}

test buy_ada_drained_fails() fail {
  run(testkit.drained(testkit.buy(True)))
}

test buy_mint_during_spend_fails() fail {
  run(testkit.minting(testkit.buy(True)))
}

test buy_output_datum_hash_fails() fail {
  run(testkit.with_datum_hash(testkit.buy(True)))
}

/// The buyer takes the title to a wallet instead of leaving it in the contract.
test buy_title_to_wallet_fails() fail {
  run(
    testkit.map_title_output(
      testkit.buy(True),
      fn(out) {
        Output {
          ..out,
          address: address.from_verification_key(fixtures.importer),
        }
      },
    ),
  )
}

test confirm_release_second_title_input_fails() fail {
  run(testkit.with_second_title(testkit.confirm_release(True)))
}

test confirm_release_output_at_staked_address_fails() fail {
  run(testkit.at_staked_address(testkit.confirm_release(True)))
}

test confirm_release_ada_drained_fails() fail {
  run(testkit.drained(testkit.confirm_release(True)))
}

test confirm_release_mint_during_spend_fails() fail {
  run(testkit.minting(testkit.confirm_release(True)))
}

test confirm_release_output_datum_hash_fails() fail {
  run(testkit.with_datum_hash(testkit.confirm_release(True)))
}

// --- Baselines ---------------------------------------------------------------

/// Every sale baseline passes, so a negative test differs from a valid transaction.
test sale_baselines_ok() {
  all_pass(
    [
      testkit.list_swap(True),
      testkit.list_swap(False),
      testkit.list_bank(True),
      testkit.list_bank(False),
      testkit.cancel(True),
      testkit.cancel(False),
      testkit.buy(True),
      testkit.buy(False),
      testkit.confirm_release(True),
      testkit.confirm_release(False),
      testkit.surrender(),
    ],
  )
}

/// The fixture listings expire after the baseline validity range and the amounts add up.
test sale_fixtures_are_consistent() {
  and {
    fixtures.now + testkit.validity_ms < expiry,
    fixtures.lender_amount > 0,
    fixtures.lender_amount < fixtures.price,
    fixtures.atomic_swap_terms.buyer == fixtures.importer,
    fixtures.atomic_swap_terms.settlement == AtomicSwap {
      price: fixtures.price,
      lender_amount: fixtures.lender_amount,
    },
    fixtures.bank_confirmed_terms.settlement == BankConfirmed {
      buyer_bank: fixtures.bank_c,
      terms_hash: fixtures.terms_hash,
    },
    list.has(fixtures.registry_datum.banks, fixtures.bank_c),
    testkit.buyer_wallet_input().output.value == assets.merge(
      assets.from_lovelace(10_000_000),
      testkit.tusd(fixtures.price),
    ),
  }
}

/// A transaction-level check used above: the helper changes only the transaction's inputs.
test with_own_output_keeps_the_out_ref() {
  let s = surrender_of(fixtures.title_pledged)
  expect Some(own) = transaction.find_input(s.tx.inputs, s.own_ref)
  and {
    own.output.datum == InlineDatum(fixtures.title_pledged),
    s.datum == fixtures.title_pledged,
    list.length(s.tx.inputs) == 2,
    s.tx.outputs == testkit.surrender().tx.outputs,
    Transaction { ..s.tx, inputs: [] } == Transaction {
      ..testkit.surrender().tx,
      inputs: [],
    },
  }
}
