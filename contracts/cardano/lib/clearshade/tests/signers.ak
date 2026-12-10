//// The signer matrix of the `title` validator (DESIGN §5.4, "Must sign"): for every redeemer and
//// for the Issue mint, one positive test in which exactly the required keys sign, and one test
//// per required key in which that key is missing.
////
//// A missing key is tried twice: the baseline with only that key removed, and the baseline
//// signed by every other key in the fixtures, so no other signature can stand in for it.
////
//// The signer tests of the other validators are not repeated here: the registry `Update`
//// threshold tests are in `clearshade/tests/registry` (`update_two_of_three_ok`,
//// `update_one_of_three_fails`, `update_non_admin_signers_not_counted_fails`,
//// `update_uses_current_threshold_fails`) and the deposit mint tests in `clearshade/tests/deposit`
//// (`mint_by_registry_bank_ok`, `mint_unsigned_fails`, `mint_by_carrier_fails`,
//// `mint_by_admin_only_fails`).

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/transaction.{Transaction}
use clearshade/fixtures
use clearshade/redeemers.{Issue}
use clearshade/testkit.{Scenario}

// --- Builders ----------------------------------------------------------------

/// The scenario passes, and exactly `roles` sign beside the fee sponsor.
fn passes_signed_by(s: Scenario, roles: List<VerificationKeyHash>) -> Bool {
  and {
    s.tx.extra_signatories == list.concat(roles, [testkit.fee_sponsor]),
    testkit.run(s),
  }
}

/// The scenario is refused without `key`: with only that key removed, and with every other
/// key in the fixtures signing.
fn refused_without(s: Scenario, key: VerificationKeyHash) -> Bool {
  and {
    list.has(s.tx.extra_signatories, key),
    !testkit.run(testkit.without_signer(s, key)),
    !testkit.run(testkit.with_signers(s, testkit.everybody_but(key))),
  }
}

fn issue(self: Transaction) -> Bool {
  testkit.run_mint(self, Issue { seed: fixtures.seed })
}

/// A CancelListing with no signature at all, after the listing has expired.
fn cancel_after_expiry(pledged: Bool) -> Scenario {
  testkit.cancel(pledged)
    |> testkit.with_signers([])
    |> testkit.with_validity(testkit.range_after(fixtures.listing_expires_at))
}

// --- mint Issue: the carrier -------------------------------------------------

test issue_ok() {
  and {
    testkit.issue().extra_signatories == [fixtures.carrier, testkit.fee_sponsor],
    issue(testkit.issue()),
  }
}

test issue_without_carrier_fails() {
  and {
    !issue(testkit.issue() |> testkit.tx_signed_by([testkit.fee_sponsor])),
    !issue(
      testkit.issue()
        |> testkit.tx_signed_by(testkit.everybody_but(fixtures.carrier)),
    ),
  }
}

// --- Transfer: the holder ----------------------------------------------------

test transfer_ok() {
  passes_signed_by(testkit.transfer(), [fixtures.exporter])
}

test transfer_without_holder_fails() {
  refused_without(testkit.transfer(), fixtures.exporter)
}

// --- Pledge: the holder and the lender ---------------------------------------

test pledge_ok() {
  passes_signed_by(testkit.pledge(), [fixtures.exporter, fixtures.lender])
}

test pledge_without_holder_fails() {
  refused_without(testkit.pledge(), fixtures.exporter)
}

test pledge_without_lender_fails() {
  refused_without(testkit.pledge(), fixtures.lender)
}

// --- ReleasePledge: the lender -----------------------------------------------

test release_pledge_ok() {
  passes_signed_by(testkit.release_pledge(), [fixtures.lender])
}

test release_pledge_without_lender_fails() {
  refused_without(testkit.release_pledge(), fixtures.lender)
}

// --- Enforce: the lender alone -----------------------------------------------

/// The holder does not sign.
test enforce_ok() {
  passes_signed_by(testkit.enforce(), [fixtures.lender])
}

test enforce_without_lender_fails() {
  refused_without(testkit.enforce(), fixtures.lender)
}

// --- List, unpledged: the holder ---------------------------------------------

test list_unpledged_ok() {
  and {
    passes_signed_by(testkit.list_swap(False), [fixtures.exporter]),
    passes_signed_by(testkit.list_bank(False), [fixtures.exporter]),
  }
}

test list_unpledged_without_holder_fails() {
  and {
    refused_without(testkit.list_swap(False), fixtures.exporter),
    refused_without(testkit.list_bank(False), fixtures.exporter),
  }
}

// --- List, pledged: the holder and the lender --------------------------------

test list_pledged_ok() {
  and {
    passes_signed_by(
      testkit.list_swap(True),
      [fixtures.exporter, fixtures.lender],
    ),
    passes_signed_by(
      testkit.list_bank(True),
      [fixtures.exporter, fixtures.lender],
    ),
  }
}

test list_pledged_without_holder_fails() {
  and {
    refused_without(testkit.list_swap(True), fixtures.exporter),
    refused_without(testkit.list_bank(True), fixtures.exporter),
  }
}

test list_pledged_without_lender_fails() {
  and {
    refused_without(testkit.list_swap(True), fixtures.lender),
    refused_without(testkit.list_bank(True), fixtures.lender),
  }
}

// --- CancelListing: the holder, or the lender, or nobody after expiry --------

test cancel_listing_by_holder_ok() {
  and {
    passes_signed_by(testkit.cancel(True), [fixtures.exporter]),
    passes_signed_by(testkit.cancel(False), [fixtures.exporter]),
  }
}

/// The lender's signature alone, before expiry.
test cancel_listing_by_lender_ok() {
  testkit.run(testkit.with_signers(testkit.cancel(True), [fixtures.lender]))
}

/// No signature at all, once the listing has expired.
test cancel_listing_after_expiry_ok() {
  and {
    cancel_after_expiry(True).tx.extra_signatories == [],
    testkit.run(cancel_after_expiry(True)),
    testkit.run(cancel_after_expiry(False)),
  }
}

/// Before expiry, with every key signing except the holder and the lender. Without a pledge
/// the lender's key is nobody's, so there only the holder is left out.
test cancel_listing_without_holder_lender_or_expiry_fails() {
  let others = list.filter(
    testkit.everybody_but(fixtures.exporter),
    fn(k) { k != fixtures.lender },
  )
  and {
    !testkit.run(testkit.with_signers(testkit.cancel(True), others)),
    !testkit.run(testkit.with_signers(testkit.cancel(True), [])),
    !testkit.run(
      testkit.with_signers(
        testkit.cancel(False),
        testkit.everybody_but(fixtures.exporter),
      ),
    ),
    !testkit.run(testkit.with_signers(testkit.cancel(False), [])),
  }
}

// --- Buy: the buyer ----------------------------------------------------------

/// Only the buyer signs: the buyer's own wallet pays the fee, so there is no fee sponsor.
test buy_ok() {
  let signed_by_buyer_alone = fn(s: Scenario) {
    s.tx.extra_signatories == [fixtures.importer] && testkit.run(s)
  }
  and {
    signed_by_buyer_alone(testkit.buy(True)),
    signed_by_buyer_alone(testkit.buy(False)),
  }
}

test buy_without_buyer_fails() {
  and {
    refused_without(testkit.buy(True), fixtures.importer),
    refused_without(testkit.buy(False), fixtures.importer),
  }
}

// --- ConfirmRelease, unpledged: the buyer's bank and the holder --------------

/// The buyer does not sign.
test confirm_release_unpledged_ok() {
  passes_signed_by(
    testkit.confirm_release(False),
    [fixtures.bank_c, fixtures.exporter],
  )
}

test confirm_release_unpledged_without_buyer_bank_fails() {
  refused_without(testkit.confirm_release(False), fixtures.bank_c)
}

test confirm_release_unpledged_without_holder_fails() {
  refused_without(testkit.confirm_release(False), fixtures.exporter)
}

// --- ConfirmRelease, pledged: the buyer's bank, the holder and the lender ----

test confirm_release_pledged_ok() {
  passes_signed_by(
    testkit.confirm_release(True),
    [fixtures.bank_c, fixtures.exporter, fixtures.lender],
  )
}

test confirm_release_pledged_without_buyer_bank_fails() {
  refused_without(testkit.confirm_release(True), fixtures.bank_c)
}

test confirm_release_pledged_without_holder_fails() {
  refused_without(testkit.confirm_release(True), fixtures.exporter)
}

test confirm_release_pledged_without_lender_fails() {
  refused_without(testkit.confirm_release(True), fixtures.lender)
}

// --- Surrender: the holder and the carrier -----------------------------------

test surrender_ok() {
  passes_signed_by(testkit.surrender(), [fixtures.exporter, fixtures.carrier])
}

test surrender_without_holder_fails() {
  refused_without(testkit.surrender(), fixtures.exporter)
}

test surrender_without_carrier_fails() {
  refused_without(testkit.surrender(), fixtures.carrier)
}
