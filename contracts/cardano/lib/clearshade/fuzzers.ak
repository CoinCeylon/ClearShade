//// Generators for the property tests of the `title` validator (#61), on `aiken/fuzz` v3.
////
//// A property takes a `Case`: the datum of the title being spent, the redeemer, the datum the
//// continuing output carries, who signs, the validity range, and what is done to the output's
//// address and value. `scenario` turns a case into a `testkit.Scenario`, so every sample has the
//// shape of a real transaction: the title input and a funded wallet input, the registry as a
//// reference input, the `Buy` payments the listing asks for, and the burn for `Surrender`. A
//// case is small, so a counterexample prints as a few readable lines.
////
//// There are two families of generators. The valid ones (`valid_case` and its parts) follow the
//// state machine of DESIGN §5.4 and give only transactions the validator must accept. The wild
//// ones (`pledge`, `sale_terms`, `title_status`, `title_action`, `validity_range`, ...) give
//// anything: zero and negative amounts, times one millisecond either side of a boundary, hashes
//// of the wrong length, open validity ranges. Keys always come from a pool of five, so that
//// collisions such as lender = holder or buyer = holder happen often.
////
//// Every value is made up, like the fixtures: no key here has a private key.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/fuzz
use aiken/interval.{
  Finite, Interval, IntervalBound, NegativeInfinity, PositiveInfinity,
}
use aiken/primitive/bytearray
use cardano/assets
use cardano/transaction.{Output, Transaction, ValidityRange}
use clearshade/fixtures
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, List, ReleasePledge, Surrender,
  TitleAction, Transfer,
}
use clearshade/testkit.{Scenario}
use clearshade/types.{
  Active, AtomicSwap, BankConfirmed, Listed, Pledged, SaleTerms, Settlement,
  TitleDatum, TitleStatus,
}

// --- Cases -------------------------------------------------------------------

/// What a sample does to the address and value of the continuing output.
pub type OutputMutation {
  /// Same address, same value.
  Untouched
  /// More ADA than the input held: allowed.
  AdaPlus { lovelace: Int }
  /// One lovelace less than the input held.
  AdaMinusOne
  /// The title script as payment credential, with a staking part added.
  StakingPart
  /// A token of another policy beside the title token.
  JunkToken
}

/// One sample spend of the title UTxO.
pub type Case {
  /// The datum of the title UTxO being spent.
  input: TitleDatum,
  redeemer: TitleAction,
  /// The datum of the continuing output. `Surrender` has no such output and ignores it.
  output: TitleDatum,
  signers: List<VerificationKeyHash>,
  validity: ValidityRange,
  mutation: OutputMutation,
}

/// The `Buy` payments the listing in `input` asks for, tagged with the title's out-ref: the
/// lender's share when there is a pledge and a positive `lender_amount`, and the holder's share
/// when anything is left. Nothing for any other status.
fn payments(input: TitleDatum) -> List<Output> {
  when input.status is {
    Listed { pledge, terms } ->
      when terms.settlement is {
        AtomicSwap { price, lender_amount } -> {
          let to_lender = when pledge is {
            Some(p) ->
              if lender_amount > 0 {
                [
                  testkit.payment_output(
                    p.lender,
                    lender_amount,
                    testkit.title_ref(),
                  ),
                ]
              } else {
                []
              }
            None -> []
          }
          let to_holder = if price - lender_amount > 0 {
            [
              testkit.payment_output(
                input.holder,
                price - lender_amount,
                testkit.title_ref(),
              ),
            ]
          } else {
            []
          }
          list.concat(to_lender, to_holder)
        }
        BankConfirmed { .. } -> []
      }
    _ -> []
  }
}

fn mutate(out: Output, mutation: OutputMutation) -> Output {
  when mutation is {
    Untouched -> out
    AdaPlus { lovelace } ->
      Output {
        ..out,
        value: assets.merge(out.value, assets.from_lovelace(lovelace)),
      }
    AdaMinusOne ->
      Output {
        ..out,
        value: assets.add(
          out.value,
          assets.ada_policy_id,
          assets.ada_asset_name,
          -1,
        ),
      }
    StakingPart -> Output { ..out, address: testkit.staked_title_address() }
    JunkToken ->
      Output {
        ..out,
        value: assets.add(out.value, fixtures.junk_policy, "junk", 1),
      }
  }
}

/// The transaction a case describes, as the spend handler sees it.
pub fn scenario(c: Case) -> Scenario {
  let surrendering = c.redeemer == Surrender
  let buying = c.redeemer == Buy
  let outputs = if surrendering {
    [testkit.change_output()]
  } else {
    let paid = if buying {
      payments(c.input)
    } else {
      []
    }
    [
      mutate(testkit.title_output(fixtures.title_name, c.output), c.mutation),
      ..list.concat(paid, [testkit.change_output()])
    ]
  }
  let mint = if surrendering {
    assets.from_asset(fixtures.title_policy, fixtures.title_name, -1)
  } else {
    assets.zero
  }
  Scenario {
    datum: c.input,
    redeemer: c.redeemer,
    own_ref: testkit.title_ref(),
    tx: Transaction {
      ..transaction.placeholder,
      inputs: [testkit.title_input(c.input), testkit.buyer_wallet_input()],
      reference_inputs: [fixtures.registry_input()],
      outputs,
      mint,
      extra_signatories: c.signers,
      validity_range: c.validity,
    },
  }
}

// --- Keys and hashes ---------------------------------------------------------

/// The five keys every holder, lender and buyer is drawn from.
pub const key_pool: List<VerificationKeyHash> =
  [
    fixtures.exporter,
    fixtures.importer,
    fixtures.lender,
    fixtures.bank_c,
    fixtures.stranger,
  ]

/// The keys that are banks in the fixture registry.
pub const registry_banks: List<VerificationKeyHash> =
  [fixtures.lender, fixtures.bank_c]

/// Every key that could be asked to sign: the pool, the fixture carrier and the fee sponsor.
pub const everybody: List<VerificationKeyHash> =
  [
    fixtures.exporter,
    fixtures.importer,
    fixtures.lender,
    fixtures.bank_c,
    fixtures.stranger,
    fixtures.carrier,
    testkit.fee_sponsor,
  ]

/// A key from the pool.
pub fn key() -> Fuzzer<VerificationKeyHash> {
  fuzz.one_of(key_pool)
}

/// A key from the pool other than `not`.
pub fn key_other_than(not: VerificationKeyHash) -> Fuzzer<VerificationKeyHash> {
  fuzz.one_of(list.filter(key_pool, fn(k) { k != not }))
}

/// A carrier: the fixture carrier or a key from the pool.
pub fn carrier() -> Fuzzer<VerificationKeyHash> {
  fuzz.one_of([fixtures.carrier, ..key_pool])
}

/// 32 random bytes.
pub fn hash32() -> Fuzzer<ByteArray> {
  fuzz.bytearray_fixed(32)
}

/// 32 random bytes two times in three; otherwise 31 bytes, 33 bytes or nothing.
pub fn loose_hash() -> Fuzzer<ByteArray> {
  let bytes <- fuzz.and_then(hash32())
  fuzz.one_of(
    [
      bytes,
      bytes,
      bytes,
      bytes,
      bytearray.take(bytes, 31),
      bytearray.concat(bytes, #"00"),
      "",
    ],
  )
}

// --- Amounts and times -------------------------------------------------------

/// A price or amount, the awkward ones included: negative, zero, one, the fixture amounts.
pub fn amount() -> Fuzzer<Int> {
  fuzz.either(
    fuzz.one_of([-1, 0, 1, fixtures.lender_amount, fixtures.price]),
    fuzz.int_between(-1_000, 100_000_000_000),
  )
}

/// A time at `t`, one millisecond or ten minutes either side of it, far from it, or absurd.
pub fn time_near(t: Int) -> Fuzzer<Int> {
  fuzz.either(
    fuzz.one_of(
      [
        t - 1,
        t,
        t + 1,
        t - testkit.validity_ms,
        t + testkit.validity_ms,
        t - testkit.validity_ms - 1,
        t + testkit.validity_ms + 1,
        0,
        -1,
      ],
    ),
    fuzz.int_between(t - 1_000_000_000, t + 1_000_000_000),
  )
}

/// When a sample transaction starts: up to about 17 minutes after `fixtures.now`.
pub fn start() -> Fuzzer<Int> {
  let offset <- fuzz.map(fuzz.int_between(0, 1_000_000))
  fixtures.now + offset
}

/// The usual range of a sample transaction: 10 minutes from `t0`, both ends finite and inclusive.
pub fn window(t0: Int) -> ValidityRange {
  fixtures.range(t0, True, t0 + testkit.validity_ms, True)
}

/// Any validity range around `fixtures.now`: each bound finite or infinite, inclusive or not.
pub fn validity_range() -> Fuzzer<ValidityRange> {
  let lower <- fuzz.and_then(time_near(fixtures.now))
  let upper <- fuzz.and_then(time_near(fixtures.now + testkit.validity_ms))
  let lower_finite <- fuzz.and_then(fuzz.int_between(0, 3))
  let upper_finite <- fuzz.and_then(fuzz.int_between(0, 3))
  let lower_inclusive <- fuzz.and_then(fuzz.bool())
  let upper_inclusive <- fuzz.map(fuzz.bool())
  Interval {
    lower_bound: IntervalBound {
      bound_type: if lower_finite == 0 {
        NegativeInfinity
      } else {
        Finite(lower)
      },
      is_inclusive: lower_inclusive,
    },
    upper_bound: IntervalBound {
      bound_type: if upper_finite == 0 {
        PositiveInfinity
      } else {
        Finite(upper)
      },
      is_inclusive: upper_inclusive,
    },
  }
}

// --- Wild datums and redeemers -----------------------------------------------

/// Any pledge: the lender may be anybody, the hashes may have the wrong length, and the
/// enforcement time may be past, now or absurd.
pub fn pledge() -> Fuzzer<types.Pledge> {
  let lender <- fuzz.and_then(key())
  let claim_commitment <- fuzz.and_then(loose_hash())
  let report_hash <- fuzz.and_then(loose_hash())
  let enforceable_after <- fuzz.map(time_near(fixtures.now))
  types.Pledge { lender, claim_commitment, report_hash, enforceable_after }
}

/// Any settlement: any amounts for an atomic swap; any key and any hash for a bank-confirmed one.
pub fn settlement() -> Fuzzer<Settlement> {
  let price <- fuzz.and_then(amount())
  let lender_amount <- fuzz.and_then(amount())
  let buyer_bank <- fuzz.and_then(key())
  let terms_hash <- fuzz.and_then(loose_hash())
  fuzz.one_of(
    [
      AtomicSwap { price, lender_amount },
      BankConfirmed { buyer_bank, terms_hash },
    ],
  )
}

/// Any sale terms: any buyer, any expiry around `fixtures.now`, any settlement.
pub fn sale_terms() -> Fuzzer<SaleTerms> {
  let buyer <- fuzz.and_then(key())
  let expires_at <- fuzz.and_then(time_near(fixtures.now + testkit.validity_ms))
  let settlement <- fuzz.map(settlement())
  SaleTerms { buyer, expires_at, settlement }
}

/// Any status: Active, Pledged, or Listed with or without a pledge.
pub fn title_status() -> Fuzzer<TitleStatus> {
  let pledge <- fuzz.and_then(pledge())
  let terms <- fuzz.and_then(sale_terms())
  fuzz.one_of(
    [
      Active,
      Pledged { pledge },
      Listed { pledge: None, terms },
      Listed { pledge: Some(pledge), terms },
    ],
  )
}

/// An Active title with version 1, a random holder and carrier and random 32-byte commitments.
pub fn active_title() -> Fuzzer<TitleDatum> {
  let holder <- fuzz.and_then(key())
  let carrier <- fuzz.and_then(carrier())
  let bl_commitment <- fuzz.and_then(hash32())
  let doc_commitment <- fuzz.map(hash32())
  TitleDatum {
    version: 1,
    carrier,
    bl_commitment,
    doc_commitment,
    holder,
    status: Active,
  }
}

/// Any title datum: a random title in any status.
pub fn title_datum() -> Fuzzer<TitleDatum> {
  let title <- fuzz.and_then(active_title())
  let status <- fuzz.map(title_status())
  TitleDatum { ..title, status }
}

/// Any spend redeemer except `Surrender`, with any parameters.
pub fn spend_action() -> Fuzzer<TitleAction> {
  let new_holder <- fuzz.and_then(key())
  let pledge <- fuzz.and_then(pledge())
  let terms <- fuzz.and_then(sale_terms())
  let payment_ref <- fuzz.and_then(loose_hash())
  fuzz.one_of(
    [
      Transfer { new_holder },
      redeemers.Pledge { pledge },
      ReleasePledge,
      Enforce { new_holder },
      List { terms },
      CancelListing,
      Buy,
      ConfirmRelease { payment_ref },
    ],
  )
}

/// Any spend redeemer, `Surrender` included.
pub fn title_action() -> Fuzzer<TitleAction> {
  let action <- fuzz.and_then(spend_action())
  fuzz.one_of(
    [action, action, action, action, action, action, action, action, Surrender],
  )
}

/// Any set of signers drawn from `everybody`, the empty set included.
pub fn signers() -> Fuzzer<List<VerificationKeyHash>> {
  fuzz.sublist(everybody)
}

/// Any treatment of the continuing output: left alone, more ADA, one lovelace less, a staking
/// part, a junk token.
pub fn output_mutation() -> Fuzzer<OutputMutation> {
  let lovelace <- fuzz.and_then(fuzz.int_between(1, 5_000_000))
  fuzz.one_of(
    [Untouched, AdaPlus { lovelace }, AdaMinusOne, StakingPart, JunkToken],
  )
}

/// A treatment of the continuing output that the invariants refuse.
pub fn bad_output_mutation() -> Fuzzer<OutputMutation> {
  fuzz.one_of([AdaMinusOne, StakingPart, JunkToken])
}

/// A treatment of the continuing output that the invariants allow.
pub fn harmless_output_mutation() -> Fuzzer<OutputMutation> {
  let lovelace <- fuzz.and_then(fuzz.int_between(1, 5_000_000))
  fuzz.one_of(
    [Untouched, Untouched, AdaPlus { lovelace: 1 }, AdaPlus { lovelace }],
  )
}

/// Any spend except `Surrender`, with nothing made to fit: a title in any status, any redeemer,
/// any holder and status in the output, any validity range, any treatment of the output.
/// Everybody signs.
pub fn wild_spend_case() -> Fuzzer<Case> {
  let input <- fuzz.and_then(title_datum())
  let redeemer <- fuzz.and_then(spend_action())
  let holder <- fuzz.and_then(key())
  let status <- fuzz.and_then(title_status())
  let validity <- fuzz.and_then(validity_range())
  let mutation <- fuzz.map(output_mutation())
  Case {
    input,
    redeemer,
    output: TitleDatum { ..input, holder, status },
    signers: everybody,
    validity,
    mutation,
  }
}

/// Any spend at all, `Surrender` included, with nothing made to fit.
pub fn wild_case() -> Fuzzer<Case> {
  let base <- fuzz.and_then(wild_spend_case())
  let redeemer <- fuzz.and_then(title_action())
  let signed_by <- fuzz.map(signers())
  Case { ..base, redeemer, signers: signed_by }
}

// --- Valid parts -------------------------------------------------------------

/// A pledge the rules accept on a title held by `holder`: the lender is another key and both
/// hashes are 32 bytes. `enforceable_after` gives the time.
pub fn valid_pledge(
  holder: VerificationKeyHash,
  enforceable_after: Fuzzer<Int>,
) -> Fuzzer<types.Pledge> {
  let lender <- fuzz.and_then(key_other_than(holder))
  let claim_commitment <- fuzz.and_then(hash32())
  let report_hash <- fuzz.and_then(hash32())
  let enforceable_after <- fuzz.map(enforceable_after)
  types.Pledge { lender, claim_commitment, report_hash, enforceable_after }
}

/// A settlement the rules accept: a positive price with `0 <= lender_amount <= price` (0 when
/// not pledged), or a bank of the fixture registry with a 32-byte hash. The boundaries
/// `lender_amount = 0`, `lender_amount = price` and `price = 1` come up often.
pub fn valid_settlement(pledged: Bool) -> Fuzzer<Settlement> {
  let price <- fuzz.and_then(
    fuzz.either(
      fuzz.one_of([1, 2, fixtures.price]),
      fuzz.int_between(1, 100_000_000_000),
    ),
  )
  let some_amount <- fuzz.and_then(fuzz.int_between(0, price))
  let lender_amount <- fuzz.and_then(
    if pledged {
      fuzz.one_of([0, price, some_amount, some_amount])
    } else {
      fuzz.constant(0)
    },
  )
  let buyer_bank <- fuzz.and_then(fuzz.one_of(registry_banks))
  let terms_hash <- fuzz.and_then(hash32())
  fuzz.one_of(
    [
      AtomicSwap { price, lender_amount },
      BankConfirmed { buyer_bank, terms_hash },
    ],
  )
}

/// Sale terms the rules accept for a title held by `holder`: the buyer is another key.
pub fn valid_terms(
  holder: VerificationKeyHash,
  pledged: Bool,
  expires_at: Int,
) -> Fuzzer<SaleTerms> {
  let buyer <- fuzz.and_then(key_other_than(holder))
  let settlement <- fuzz.map(valid_settlement(pledged))
  SaleTerms { buyer, expires_at, settlement }
}

/// An expiry that the window starting at `t0` ends before: 1 ms, 2 ms, a minute or a day
/// after the window's last instant.
fn live_expiry(t0: Int) -> Fuzzer<Int> {
  let gap <- fuzz.map(fuzz.one_of([1, 2, 60_000, 86_400_000]))
  t0 + testkit.validity_ms + gap
}

/// An expiry that the window starting at `t0` starts after: 1 ms, 2 ms, a minute or a day
/// before the window's first instant.
fn past_expiry(t0: Int) -> Fuzzer<Int> {
  let gap <- fuzz.map(fuzz.one_of([1, 2, 60_000, 86_400_000]))
  t0 - gap
}

/// The title with the pledge, when there is one.
fn with_pledge(title: TitleDatum, pledge: Option<types.Pledge>) -> TitleDatum {
  when pledge is {
    Some(p) -> TitleDatum { ..title, status: Pledged { pledge: p } }
    None -> TitleDatum { ..title, status: Active }
  }
}

/// A pledge the rules accept, half of the time.
fn maybe_valid_pledge(
  holder: VerificationKeyHash,
  t0: Int,
) -> Fuzzer<Option<types.Pledge>> {
  fuzz.option(valid_pledge(holder, time_near(t0)))
}

/// The lender's key, when there is a pledge.
fn lender_of(pledge: Option<types.Pledge>) -> List<VerificationKeyHash> {
  when pledge is {
    Some(p) -> [p.lender]
    None -> []
  }
}

// --- Valid cases: one per redeemer -------------------------------------------

/// Active, the holder signs, another key becomes the holder.
pub fn valid_transfer() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let new_holder <- fuzz.and_then(key_other_than(title.holder))
  let t0 <- fuzz.and_then(start())
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: title,
    redeemer: Transfer { new_holder },
    output: TitleDatum { ..title, holder: new_holder },
    signers: [title.holder, testkit.fee_sponsor],
    validity: window(t0),
    mutation,
  }
}

/// Active, the holder and the lender sign, the title becomes Pledged with exactly this pledge.
pub fn valid_pledging() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(valid_pledge(title.holder, time_near(t0)))
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: title,
    redeemer: redeemers.Pledge { pledge },
    output: TitleDatum { ..title, status: Pledged { pledge } },
    signers: [title.holder, pledge.lender, testkit.fee_sponsor],
    validity: window(t0),
    mutation,
  }
}

/// Pledged, the lender signs, the title becomes Active.
pub fn valid_release() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(valid_pledge(title.holder, time_near(t0)))
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: TitleDatum { ..title, status: Pledged { pledge } },
    redeemer: ReleasePledge,
    output: title,
    signers: [pledge.lender, testkit.fee_sponsor],
    validity: window(t0),
    mutation,
  }
}

/// Pledged, the lender alone signs, and the range starts at `enforceable_after` or 1 ms, a
/// second or a week after it. The new holder is any key, the current holder included.
pub fn valid_enforce() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let since <- fuzz.and_then(fuzz.one_of([0, 1, 1_000, 604_800_000]))
  let pledge <- fuzz.and_then(
    valid_pledge(title.holder, fuzz.constant(t0 - since)),
  )
  let new_holder <- fuzz.and_then(key())
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: TitleDatum { ..title, status: Pledged { pledge } },
    redeemer: Enforce { new_holder },
    output: TitleDatum { ..title, holder: new_holder },
    signers: [pledge.lender, testkit.fee_sponsor],
    validity: window(t0),
    mutation,
  }
}

/// Active or Pledged, the holder signs (and the lender if pledged), the range ends before the
/// expiry, and the title becomes Listed with the pledge carried over.
pub fn valid_list() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(maybe_valid_pledge(title.holder, t0))
  let expires_at <- fuzz.and_then(live_expiry(t0))
  let terms <- fuzz.and_then(
    valid_terms(title.holder, pledge != None, expires_at),
  )
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: with_pledge(title, pledge),
    redeemer: List { terms },
    output: TitleDatum { ..title, status: Listed { pledge, terms } },
    signers: [
      title.holder,
      ..list.concat(lender_of(pledge), [testkit.fee_sponsor])
    ],
    validity: window(t0),
    mutation,
  }
}

/// Listed, cancelled by the holder (before or after expiry), by the lender when there is a
/// pledge, or by nobody at all once the range starts after the expiry. The title returns to
/// Active, or to Pledged with the same pledge.
pub fn valid_cancel() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(maybe_valid_pledge(title.holder, t0))
  let live <- fuzz.and_then(live_expiry(t0))
  let past <- fuzz.and_then(past_expiry(t0))
  let by <- fuzz.and_then(fuzz.int_between(0, 3))
  // 0: the holder, live. 1: the holder, expired. 2: the lender (the holder if unpledged), live.
  // 3: nobody, expired.
  let expires_at = if by == 1 || by == 3 {
    past
  } else {
    live
  }
  let who = if by == 3 {
    []
  } else if by == 2 && pledge != None {
    lender_of(pledge)
  } else {
    [title.holder]
  }
  let terms <- fuzz.and_then(
    valid_terms(title.holder, pledge != None, expires_at),
  )
  let mutation <- fuzz.map(harmless_output_mutation())
  Case {
    input: TitleDatum { ..title, status: Listed { pledge, terms } },
    redeemer: CancelListing,
    output: with_pledge(title, pledge),
    signers: who,
    validity: window(t0),
    mutation,
  }
}

/// Listed for an atomic swap, the buyer alone signs, the range ends before the expiry, and the
/// payments the listing asks for are made (`scenario` adds them). The buyer becomes the holder.
pub fn valid_buy() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(maybe_valid_pledge(title.holder, t0))
  let expires_at <- fuzz.and_then(live_expiry(t0))
  let buyer <- fuzz.and_then(key_other_than(title.holder))
  let price <- fuzz.and_then(
    fuzz.either(
      fuzz.one_of([1, 2, fixtures.price]),
      fuzz.int_between(1, 100_000_000_000),
    ),
  )
  let some_amount <- fuzz.and_then(fuzz.int_between(0, price))
  let lender_amount <- fuzz.and_then(
    if pledge != None {
      fuzz.one_of([0, price, some_amount, some_amount])
    } else {
      fuzz.constant(0)
    },
  )
  let mutation <- fuzz.map(harmless_output_mutation())
  let terms = SaleTerms {
    buyer,
    expires_at,
    settlement: AtomicSwap { price, lender_amount },
  }
  Case {
    input: TitleDatum { ..title, status: Listed { pledge, terms } },
    redeemer: Buy,
    output: TitleDatum { ..title, holder: buyer },
    signers: [buyer],
    validity: window(t0),
    mutation,
  }
}

/// Listed for a bank-confirmed release, the buyer's bank and the holder sign (and the lender if
/// pledged), the range ends before the expiry. The buyer becomes the holder.
pub fn valid_confirm_release() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(maybe_valid_pledge(title.holder, t0))
  let expires_at <- fuzz.and_then(live_expiry(t0))
  let buyer <- fuzz.and_then(key_other_than(title.holder))
  let buyer_bank <- fuzz.and_then(fuzz.one_of(registry_banks))
  let terms_hash <- fuzz.and_then(hash32())
  let payment_ref <- fuzz.and_then(hash32())
  let mutation <- fuzz.map(harmless_output_mutation())
  let terms = SaleTerms {
    buyer,
    expires_at,
    settlement: BankConfirmed { buyer_bank, terms_hash },
  }
  Case {
    input: TitleDatum { ..title, status: Listed { pledge, terms } },
    redeemer: ConfirmRelease { payment_ref },
    output: TitleDatum { ..title, holder: buyer },
    signers: [
      buyer_bank,
      title.holder,
      ..list.concat(lender_of(pledge), [testkit.fee_sponsor])
    ],
    validity: window(t0),
    mutation,
  }
}

/// Active, the holder and the carrier sign, the token is burned (`scenario` adds the burn).
pub fn valid_surrender() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.map(start())
  Case {
    input: title,
    redeemer: Surrender,
    output: title,
    signers: [title.holder, title.carrier, testkit.fee_sponsor],
    validity: window(t0),
    mutation: Untouched,
  }
}

/// A valid spend with any redeemer except `Surrender`, each of the eight equally often.
pub fn valid_spend_case() -> Fuzzer<Case> {
  let kind <- fuzz.and_then(fuzz.int_between(0, 7))
  if kind == 0 {
    valid_transfer()
  } else if kind == 1 {
    valid_pledging()
  } else if kind == 2 {
    valid_release()
  } else if kind == 3 {
    valid_enforce()
  } else if kind == 4 {
    valid_list()
  } else if kind == 5 {
    valid_cancel()
  } else if kind == 6 {
    valid_buy()
  } else {
    valid_confirm_release()
  }
}

/// A valid spend with any of the nine redeemers, each equally often.
pub fn valid_case() -> Fuzzer<Case> {
  let kind <- fuzz.and_then(fuzz.int_between(0, 8))
  if kind == 8 {
    valid_surrender()
  } else {
    valid_spend_case()
  }
}

// --- Property A: an immutable field changes ----------------------------------

/// The four fields no spend may change.
pub fn immutables(
  d: TitleDatum,
) -> (Int, VerificationKeyHash, ByteArray, ByteArray) {
  (d.version, d.carrier, d.bl_commitment, d.doc_commitment)
}

/// A value for a commitment that differs from `old`: fresh 32 bytes, or `old` cut to 31 bytes
/// or grown to 33.
fn other_commitment(old: ByteArray) -> Fuzzer<ByteArray> {
  let fresh <- fuzz.and_then(hash32())
  let different = if fresh == old {
    bytearray.concat(bytearray.drop(old, 1), #"ff")
  } else {
    fresh
  }
  fuzz.one_of(
    [
      different,
      different,
      bytearray.take(old, 31),
      bytearray.concat(old, #"00"),
    ],
  )
}

/// `d` with one to four of `version`, `carrier`, `bl_commitment` and `doc_commitment` changed,
/// each to a value that differs from what `d` has.
pub fn changed_immutables(d: TitleDatum) -> Fuzzer<TitleDatum> {
  let mask <- fuzz.and_then(fuzz.int_between(1, 15))
  let version <- fuzz.and_then(
    fuzz.one_of([d.version + 1, d.version - 1, d.version + 255]),
  )
  let carrier <- fuzz.and_then(
    fuzz.one_of(
      list.filter([fixtures.carrier, ..key_pool], fn(k) { k != d.carrier }),
    ),
  )
  let bl_commitment <- fuzz.and_then(other_commitment(d.bl_commitment))
  let doc_commitment <- fuzz.map(other_commitment(d.doc_commitment))
  TitleDatum {
    ..d,
    version: if mask % 2 == 1 {
      version
    } else {
      d.version
    },
    carrier: if mask / 2 % 2 == 1 {
      carrier
    } else {
      d.carrier
    },
    bl_commitment: if mask / 4 % 2 == 1 {
      bl_commitment
    } else {
      d.bl_commitment
    },
    doc_commitment: if mask / 8 % 2 == 1 {
      doc_commitment
    } else {
      d.doc_commitment
    },
  }
}

/// A valid spend (not `Surrender`) whose continuing output changes at least one immutable
/// field, with everybody signing. The change is the only thing wrong with it: putting the four
/// fields back gives a transaction the validator accepts.
pub fn immutable_field_mutation_of_valid() -> Fuzzer<Case> {
  let base <- fuzz.and_then(valid_spend_case())
  let output <- fuzz.map(changed_immutables(base.output))
  // The signers a valid case needs are a subset of everybody, except that `Buy` and a cancel
  // after expiry need nobody else: extra signatures never hurt.
  Case { ..base, output, signers: everybody }
}

/// Property A. Any spend except `Surrender` whose continuing output changes at least one of
/// `version`, `carrier`, `bl_commitment` and `doc_commitment`, with everybody signing. Two
/// samples in three are otherwise valid; the third is a wild spend with the same change.
pub fn immutable_field_mutation() -> Fuzzer<Case> {
  let from_valid <- fuzz.and_then(fuzz.int_between(0, 2))
  if from_valid < 2 {
    immutable_field_mutation_of_valid()
  } else {
    let base <- fuzz.and_then(wild_spend_case())
    let output <- fuzz.map(
      changed_immutables(
        TitleDatum {
          ..base.input,
          holder: base.output.holder,
          status: base.output.status,
        },
      ),
    )
    Case { ..base, output }
  }
}

// --- Property B: a pledge escapes --------------------------------------------

/// A pledge that differs from `p` in one field: another lender, another enforcement time, or
/// another commitment or report hash.
pub fn other_pledge(p: types.Pledge) -> Fuzzer<types.Pledge> {
  let lender <- fuzz.and_then(key_other_than(p.lender))
  let shift <- fuzz.and_then(fuzz.one_of([-604_800_000, -1, 1, 604_800_000]))
  let claim_commitment <- fuzz.and_then(other_commitment(p.claim_commitment))
  let report_hash <- fuzz.and_then(other_commitment(p.report_hash))
  fuzz.one_of(
    [
      types.Pledge { ..p, lender },
      types.Pledge { ..p, enforceable_after: p.enforceable_after + shift },
      types.Pledge { ..p, claim_commitment },
      types.Pledge { ..p, report_hash },
    ],
  )
}

/// Property B. The title holds a pledge (Pledged, or Listed with a pledge); it is spent with
/// `Transfer`, `Pledge`, `List`, `CancelListing` or `Surrender`; and the output drops the
/// pledge (Active, or Listed without one) or replaces it with a different one. Everybody signs.
/// Everything else is made to fit the redeemer as well as it can: the new holder is the
/// redeemer's, a new pledge is the redeemer's, a listing uses the redeemer's terms and a live
/// expiry, and a cancel is tried before and after the listing expires. `List` that carries the
/// same pledge over is not generated: that is the allowed path.
pub fn pledge_escape() -> Fuzzer<Case> {
  let title <- fuzz.and_then(active_title())
  let t0 <- fuzz.and_then(start())
  let pledge <- fuzz.and_then(valid_pledge(title.holder, time_near(t0)))
  let replacement <- fuzz.and_then(other_pledge(pledge))
  let new_holder <- fuzz.and_then(key_other_than(title.holder))
  let live <- fuzz.and_then(live_expiry(t0))
  let past <- fuzz.and_then(past_expiry(t0))
  let expired <- fuzz.and_then(fuzz.bool())
  let listed_terms <- fuzz.and_then(
    valid_terms(
      title.holder,
      True,
      if expired {
        past
      } else {
        live
      },
    ),
  )
  let new_terms <- fuzz.and_then(valid_terms(title.holder, True, live))
  let unpledged_terms <- fuzz.and_then(valid_terms(title.holder, False, live))
  let listed <- fuzz.and_then(fuzz.bool())
  let attempt <- fuzz.map(fuzz.int_between(0, 11))
  let pledged_input = TitleDatum { ..title, status: Pledged { pledge } }
  let listed_input = TitleDatum {
    ..title,
    status: Listed { pledge: Some(pledge), terms: listed_terms },
  }
  let either_input = if listed {
    listed_input
  } else {
    pledged_input
  }
  let case = fn(input: TitleDatum, redeemer: TitleAction, output: TitleDatum) {
    Case {
      input,
      redeemer,
      output,
      signers: everybody,
      validity: window(t0),
      mutation: Untouched,
    }
  }
  let moved = TitleDatum { ..title, holder: new_holder }
  if attempt == 0 {
    // Transfer clears the pledge.
    case(either_input, Transfer { new_holder }, moved)
  } else if attempt == 1 {
    // Transfer swaps the pledge for another.
    case(
      either_input,
      Transfer { new_holder },
      TitleDatum { ..moved, status: Pledged { pledge: replacement } },
    )
  } else if attempt == 2 {
    // Transfer leaves a listing without the pledge.
    case(
      either_input,
      Transfer { new_holder },
      TitleDatum {
        ..moved,
        status: Listed { pledge: None, terms: listed_terms },
      },
    )
  } else if attempt == 3 {
    // A second Pledge replaces the first.
    case(
      either_input,
      redeemers.Pledge { pledge: replacement },
      TitleDatum { ..title, status: Pledged { pledge: replacement } },
    )
  } else if attempt == 4 {
    // List drops the pledge, with terms an unpledged title could have.
    case(
      either_input,
      List { terms: unpledged_terms },
      TitleDatum {
        ..title,
        status: Listed { pledge: None, terms: unpledged_terms },
      },
    )
  } else if attempt == 5 {
    // List drops the pledge and keeps terms that pay a lender.
    case(
      either_input,
      List { terms: new_terms },
      TitleDatum { ..title, status: Listed { pledge: None, terms: new_terms } },
    )
  } else if attempt == 6 {
    // List swaps the pledge for another.
    case(
      either_input,
      List { terms: new_terms },
      TitleDatum {
        ..title,
        status: Listed { pledge: Some(replacement), terms: new_terms },
      },
    )
  } else if attempt == 7 {
    // List ends Active.
    case(either_input, List { terms: unpledged_terms }, title)
  } else if attempt == 8 {
    // CancelListing drops the pledge, before or after the listing expires.
    case(listed_input, CancelListing, title)
  } else if attempt == 9 {
    // CancelListing brings back a different pledge.
    case(
      listed_input,
      CancelListing,
      TitleDatum { ..title, status: Pledged { pledge: replacement } },
    )
  } else if attempt == 10 {
    // CancelListing on a title that is only Pledged.
    case(pledged_input, CancelListing, title)
  } else {
    // Surrender burns a title that holds a pledge.
    case(either_input, Surrender, title)
  }
}

// --- Other must-reject families ----------------------------------------------

/// A valid spend (not `Surrender`) whose continuing output is tampered with: a staking part, a
/// junk token, or one lovelace less. Everybody signs.
pub fn output_tampering() -> Fuzzer<Case> {
  let base <- fuzz.and_then(valid_spend_case())
  let mutation <- fuzz.map(bad_output_mutation())
  Case { ..base, mutation, signers: everybody }
}

/// A valid spend from which exactly one required key is missing: every other required key
/// signs, and so does any set of the remaining keys. `CancelListing` is left out, because there
/// no single key is required: the holder, the lender or the expiry will do (the signer matrix
/// covers it).
pub fn missing_signer() -> Fuzzer<Case> {
  let kind <- fuzz.and_then(fuzz.int_between(0, 7))
  let base <- fuzz.and_then(
    if kind == 0 {
      valid_transfer()
    } else if kind == 1 {
      valid_pledging()
    } else if kind == 2 {
      valid_release()
    } else if kind == 3 {
      valid_enforce()
    } else if kind == 4 {
      valid_list()
    } else if kind == 5 {
      valid_buy()
    } else if kind == 6 {
      valid_confirm_release()
    } else {
      valid_surrender()
    },
  )
  let required = list.filter(base.signers, fn(k) { k != testkit.fee_sponsor })
  let missing <- fuzz.and_then(fuzz.one_of(required))
  let drawn <- fuzz.map(signers())
  Case {
    ..base,
    signers: list.filter(list.concat(required, drawn), fn(k) { k != missing }),
  }
}
