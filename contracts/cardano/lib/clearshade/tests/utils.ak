//// Tests for `clearshade/utils`. Every value comes from `clearshade/fixtures`.

use aiken/collection/list
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use aiken/primitive/bytearray
use cardano/address
use cardano/assets
use cardano/transaction.{Transaction}
use clearshade/fixtures
use clearshade/utils

// --- find_registry -----------------------------------------------------------

test find_registry_returns_nft_datum() {
  utils.find_registry(
    [fixtures.registry_copy_input(), fixtures.registry_input()],
    fixtures.registry_policy,
  ) == fixtures.registry_datum
}

test find_registry_ignores_copy_without_nft() fail {
  utils.find_registry(
    [fixtures.registry_copy_input()],
    fixtures.registry_policy,
  ) == fixtures.registry_datum
}

test find_registry_fails_without_reference() fail {
  utils.find_registry([], fixtures.registry_policy) == fixtures.registry_datum
}

test find_registry_fails_with_two_nft_inputs() fail {
  utils.find_registry(
    [fixtures.registry_input(), fixtures.registry_input()],
    fixtures.registry_policy,
  ) == fixtures.registry_datum
}

// --- signed_by ---------------------------------------------------------------

test signed_by_accepts_signer() {
  utils.signed_by(
    Transaction {
      ..transaction.placeholder,
      extra_signatories: [fixtures.admin_1, fixtures.exporter],
    },
    fixtures.exporter,
  )
}

test signed_by_rejects_non_signer() {
  !utils.signed_by(
    Transaction {
      ..transaction.placeholder,
      extra_signatories: [fixtures.admin_1],
    },
    fixtures.exporter,
  )
}

// --- validity ranges ---------------------------------------------------------

test valid_before_inclusive_bound() {
  let deadline = fixtures.listing_expires_at
  and {
    utils.valid_before(
      fixtures.range(fixtures.now, True, deadline - 1, True),
      deadline,
    ),
    !utils.valid_before(
      fixtures.range(fixtures.now, True, deadline, True),
      deadline,
    ),
  }
}

test valid_before_exclusive_bound() {
  let deadline = fixtures.listing_expires_at
  and {
    utils.valid_before(
      fixtures.range(fixtures.now, True, deadline, False),
      deadline,
    ),
    !utils.valid_before(
      fixtures.range(fixtures.now, True, deadline + 1, False),
      deadline,
    ),
  }
}

test valid_before_rejects_positive_infinity() {
  !utils.valid_before(
    Interval {
      lower_bound: IntervalBound {
        bound_type: Finite(fixtures.now),
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: PositiveInfinity,
        is_inclusive: True,
      },
    },
    fixtures.listing_expires_at,
  )
}

test valid_from_at_exact_time() {
  let t = fixtures.enforceable_after
  and {
    utils.valid_from(fixtures.range(t, True, t + 1000, True), t),
    !utils.valid_from(fixtures.range(t - 1, True, t + 1000, True), t),
  }
}

test valid_from_rejects_negative_infinity() {
  !utils.valid_from(
    Interval {
      lower_bound: IntervalBound {
        bound_type: NegativeInfinity,
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: Finite(fixtures.enforceable_after + 1000),
        is_inclusive: True,
      },
    },
    fixtures.enforceable_after,
  )
}

test starts_after_is_strict() {
  let t = fixtures.enforceable_after
  and {
    !utils.starts_after(fixtures.range(t, True, t + 1000, True), t),
    utils.starts_after(fixtures.range(t + 1, True, t + 1000, True), t),
    utils.starts_after(fixtures.range(t, False, t + 1000, True), t),
    !utils.starts_after(fixtures.range(t - 1, False, t + 1000, True), t),
  }
}

test starts_after_rejects_negative_infinity() {
  !utils.starts_after(
    Interval {
      lower_bound: IntervalBound {
        bound_type: NegativeInfinity,
        is_inclusive: True,
      },
      upper_bound: IntervalBound {
        bound_type: PositiveInfinity,
        is_inclusive: True,
      },
    },
    fixtures.enforceable_after,
  )
}

// --- values ------------------------------------------------------------------

test ada_plus_token_ok() {
  utils.is_ada_plus_token(
    assets.from_lovelace(2_000_000)
      |> assets.add(fixtures.title_policy, fixtures.title_name, 1),
    fixtures.title_policy,
    fixtures.title_name,
  )
}

test ada_plus_token_rejects_junk_token() {
  !utils.is_ada_plus_token(
    assets.from_lovelace(2_000_000)
      |> assets.add(fixtures.title_policy, fixtures.title_name, 1)
      |> assets.add(fixtures.junk_policy, "junk", 1),
    fixtures.title_policy,
    fixtures.title_name,
  )
}

test ada_plus_token_rejects_quantity_two() {
  !utils.is_ada_plus_token(
    assets.from_lovelace(2_000_000)
      |> assets.add(fixtures.title_policy, fixtures.title_name, 2),
    fixtures.title_policy,
    fixtures.title_name,
  )
}

test ada_plus_token_rejects_ada_only() {
  !utils.is_ada_plus_token(
    assets.from_lovelace(2_000_000),
    fixtures.title_policy,
    fixtures.title_name,
  )
}

// --- addresses ---------------------------------------------------------------

test enterprise_address_has_no_stake_part() {
  let a = utils.enterprise_script_address(fixtures.title_policy)
  and {
    a.stake_credential == None,
    a == address.from_script(fixtures.title_policy),
  }
}

test pays_to_key_ignores_stake_part() {
  let v = assets.from_lovelace(1_000_000)
  and {
    utils.pays_to_key(
      fixtures.key_output(fixtures.exporter, v),
      fixtures.exporter,
    ),
    utils.pays_to_key(
      fixtures.staked_key_output(fixtures.exporter, v),
      fixtures.exporter,
    ),
    !utils.pays_to_key(
      fixtures.key_output(fixtures.stranger, v),
      fixtures.exporter,
    ),
  }
}

test has_script_credential_checks_payment_part() {
  let title_out = fixtures.registry_input().output
  and {
    utils.has_script_credential(title_out, fixtures.registry_policy),
    !utils.has_script_credential(title_out, fixtures.title_policy),
    !utils.has_script_credential(
      fixtures.key_output(fixtures.exporter, assets.from_lovelace(1_000_000)),
      fixtures.registry_policy,
    ),
  }
}

// --- bytes and lists ---------------------------------------------------------

test is_hash32_accepts_32_bytes() {
  utils.is_hash32(fixtures.claim_commitment)
}

test is_hash32_rejects_key_hash() {
  !utils.is_hash32(fixtures.exporter)
}

test all_unique_accepts_distinct() {
  utils.all_unique(fixtures.registry_datum.admins)
}

test all_unique_detects_duplicate() {
  !utils.all_unique([fixtures.admin_1, fixtures.admin_2, fixtures.admin_1])
}

// --- fixtures are well formed ------------------------------------------------

test fixture_key_hashes_are_28_bytes() {
  list.all(
    [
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
      fixtures.registry_policy,
      fixtures.deposit_policy,
      fixtures.title_policy,
      fixtures.junk_policy,
    ],
    fn(k) { bytearray.length(k) == 28 },
  )
}

test fixture_hashes_are_32_bytes_and_distinct() {
  let hashes = [
    fixtures.bl_commitment,
    fixtures.doc_commitment,
    fixtures.claim_commitment,
    fixtures.report_hash,
    fixtures.terms_hash,
    fixtures.payment_ref,
    fixtures.title_name,
  ]
  list.all(hashes, utils.is_hash32) && utils.all_unique(hashes)
}
