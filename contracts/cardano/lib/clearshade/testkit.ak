//// Test kit for the `title` validator: baseline valid transactions, and modifiers that change one
//// thing, so that each negative test differs from a valid transaction in exactly one way.
//// Every value comes from `clearshade/fixtures`; the title policy is `fixtures.title_policy`.
////
//// A `Scenario` is everything the spend handler receives; `run` applies the spend rules to it and
//// `run_mint` applies the mint rules to a transaction. There is one baseline per redeemer and per
//// mint, with and without a pledge where that applies, and each has its own `baseline_*_ok` test
//// at the end of this module, so a negative test can only fail because of its one change.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{AssetName}
use cardano/transaction.{
  DatumHash, InlineDatum, Input, Output, OutputReference, Transaction,
  ValidityRange,
}
use clearshade/fixtures
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, Issue, List, ReleasePledge,
  Retire, Surrender, TitleAction, TitleMint, Transfer,
}
use clearshade/title_rules
use clearshade/types.{AtomicSwap, BankConfirmed, Listed, Pledged, TitleDatum}
use clearshade/utils

// --- Parts -------------------------------------------------------------------

/// The key that pays fees: made up, like every fixture. It is in no registry and no datum.
pub const fee_sponsor: VerificationKeyHash =
  #"fe000000000000000000000000000000000000000000000000000088"

/// ADA held by a title UTxO in the baselines.
pub const title_lovelace: Int = 3_000_000

/// The title script's enterprise address.
pub fn title_address() -> Address {
  utils.enterprise_script_address(fixtures.title_policy)
}

/// One unit of the title token `name`.
pub fn title_token(name: AssetName) -> assets.Assets {
  assets.from_asset(fixtures.title_policy, name, 1)
}

/// 3 ADA plus one title token `name`.
pub fn title_value(name: AssetName) -> assets.Assets {
  assets.merge(assets.from_lovelace(title_lovelace), title_token(name))
}

/// A title output: the token `name` and 3 ADA at the enterprise address, with `datum` inline.
pub fn title_output(name: AssetName, datum: TitleDatum) -> Output {
  Output {
    address: title_address(),
    value: title_value(name),
    datum: InlineDatum(datum),
    reference_script: None,
  }
}

/// The fee sponsor's wallet UTxO at `ref`, holding 10 ADA.
pub fn wallet_input(ref: OutputReference) -> Input {
  Input {
    output_reference: ref,
    output: fixtures.key_output(fee_sponsor, assets.from_lovelace(10_000_000)),
  }
}

/// The fee sponsor's change.
pub fn change_output() -> Output {
  fixtures.key_output(fee_sponsor, assets.from_lovelace(6_800_000))
}

/// The out-ref of the title UTxO that the Retire and spend baselines spend.
pub fn title_ref() -> OutputReference {
  fixtures.out_ref(10)
}

/// The out-ref of the fee sponsor's UTxO in the Retire and spend baselines.
pub fn wallet_ref() -> OutputReference {
  fixtures.out_ref(11)
}

/// The title UTxO of the spend baselines: `fixtures.title_name` and 3 ADA at `title_ref()`.
pub fn title_input(datum: TitleDatum) -> Input {
  Input {
    output_reference: title_ref(),
    output: title_output(fixtures.title_name, datum),
  }
}

/// How long a baseline transaction stays valid: 10 minutes, in POSIX ms.
pub const validity_ms: Int = 600_000

/// The title script as payment credential, with a staking part.
pub fn staked_title_address() -> Address {
  Address {
    payment_credential: Script(fixtures.title_policy),
    stake_credential: Some(Inline(VerificationKey(fixtures.stake_key))),
  }
}

/// Another real title: the token "second" with 3 ADA at the title address, Active.
pub fn second_title_input() -> Input {
  Input {
    output_reference: fixtures.out_ref(12),
    output: title_output("second", fixtures.title_active),
  }
}

/// `amount` base units of tUSD-D under the fixture deposit policy.
pub fn tusd(amount: Int) -> assets.Assets {
  assets.from_asset(fixtures.deposit_policy, utils.deposit_asset_name, amount)
}

/// A `Buy` payment: `amount` tUSD-D and 2 ADA at the enterprise address of `key`, with `tag`
/// (the out-ref of the title being bought) as its inline datum.
pub fn payment_output(
  key: VerificationKeyHash,
  amount: Int,
  tag: OutputReference,
) -> Output {
  Output {
    address: address.from_verification_key(key),
    value: assets.merge(assets.from_lovelace(2_000_000), tusd(amount)),
    datum: InlineDatum(tag),
    reference_script: None,
  }
}

/// The buyer's wallet UTxO in the Buy baselines: 10 ADA and the whole fixture price in tUSD-D.
pub fn buyer_wallet_input() -> Input {
  Input {
    output_reference: wallet_ref(),
    output: fixtures.key_output(
      fixtures.importer,
      assets.merge(assets.from_lovelace(10_000_000), tusd(fixtures.price)),
    ),
  }
}

/// The buyer's ADA change in the Buy baselines.
pub fn buyer_change_output() -> Output {
  fixtures.key_output(fixtures.importer, assets.from_lovelace(2_800_000))
}

/// The fixture title listed for a Mode B atomic swap: pledged with `lender_amount` 30,000 tUSD-D
/// of the 48,500 price, or unpledged with `lender_amount` 0.
pub fn listed_swap(pledged: Bool) -> TitleDatum {
  if pledged {
    fixtures.title_listed_swap_pledged
  } else {
    fixtures.title_listed_swap_unpledged
  }
}

/// The fixture title listed for a Mode A bank-confirmed release, pledged or not.
pub fn listed_bank(pledged: Bool) -> TitleDatum {
  if pledged {
    fixtures.title_listed_bank_confirmed
  } else {
    TitleDatum {
      ..fixtures.title_active,
      status: Listed { pledge: None, terms: fixtures.bank_confirmed_terms },
    }
  }
}

/// The fixture title before a listing: Pledged or Active.
pub fn unlisted(pledged: Bool) -> TitleDatum {
  if pledged {
    fixtures.title_pledged
  } else {
    fixtures.title_active
  }
}

/// The fixture title after a sale: Active, held by the buyer.
pub fn sold() -> TitleDatum {
  TitleDatum { ..fixtures.title_active, holder: fixtures.importer }
}

// --- Baselines ---------------------------------------------------------------

/// A valid Issue: spends `seed`, references the registry, mints the title named after `seed`
/// into the title script with `datum`, signed by `fixtures.carrier` and the fee sponsor.
pub fn issue_tx(seed: OutputReference, datum: TitleDatum) -> Transaction {
  let name = title_rules.title_asset_name(seed)
  Transaction {
    ..transaction.placeholder,
    inputs: [wallet_input(seed)],
    reference_inputs: [fixtures.registry_input()],
    outputs: [title_output(name, datum), change_output()],
    mint: title_token(name),
    extra_signatories: [fixtures.carrier, fee_sponsor],
  }
}

/// A valid Retire as the mint handler sees it: spends the title UTxO minted with `seed` and
/// burns its token. Holder and carrier sign, as `Surrender` asks (#22).
pub fn retire_tx(seed: OutputReference, datum: TitleDatum) -> Transaction {
  let name = title_rules.title_asset_name(seed)
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: title_ref(), output: title_output(name, datum) },
      wallet_input(wallet_ref()),
    ],
    outputs: [change_output()],
    mint: assets.from_asset(fixtures.title_policy, name, -1),
    extra_signatories: [datum.holder, datum.carrier, fee_sponsor],
  }
}

/// The baseline valid Issue: `issue_tx` with the fixture seed and the Active fixture title.
pub fn issue() -> Transaction {
  issue_tx(fixtures.seed, fixtures.title_active)
}

/// The baseline valid Retire: `retire_tx` with the fixture seed and the Active fixture title.
pub fn retire() -> Transaction {
  retire_tx(fixtures.seed, fixtures.title_active)
}

/// The mint rules on a transaction, with the fixture policies.
pub fn run_mint(self: Transaction, redeemer: TitleMint) -> Bool {
  title_rules.mint(
    fixtures.registry_policy,
    redeemer,
    fixtures.title_policy,
    self,
  )
}

// --- Spend scenarios ---------------------------------------------------------

/// Everything the spend handler receives for one title UTxO.
pub type Scenario {
  /// The datum of the title UTxO being spent.
  datum: TitleDatum,
  redeemer: TitleAction,
  /// The out-ref of the title UTxO being spent.
  own_ref: OutputReference,
  tx: Transaction,
}

/// The pledge a datum carries, if any.
pub fn pledge_of(datum: TitleDatum) -> Option<types.Pledge> {
  when datum.status is {
    Pledged { pledge } -> Some(pledge)
    Listed { pledge, .. } -> pledge
    _ -> None
  }
}

/// The lender's key, when the datum carries a pledge.
pub fn lender_keys(datum: TitleDatum) -> List<VerificationKeyHash> {
  when pledge_of(datum) is {
    Some(pledge) -> [pledge.lender]
    None -> []
  }
}

/// The keys DESIGN §5.4 requires for `redeemer` on a title with `datum`. For `CancelListing`,
/// which any one of several parties may send, this is the holder.
pub fn required_signers(
  datum: TitleDatum,
  redeemer: TitleAction,
) -> List<VerificationKeyHash> {
  when redeemer is {
    Transfer { .. } -> [datum.holder]
    redeemers.Pledge { pledge } -> [datum.holder, pledge.lender]
    ReleasePledge | Enforce { .. } -> lender_keys(datum)
    List { .. } -> [datum.holder, ..lender_keys(datum)]
    CancelListing -> [datum.holder]
    Buy ->
      when datum.status is {
        Listed { terms, .. } -> [terms.buyer]
        _ -> []
      }
    ConfirmRelease { .. } ->
      when datum.status is {
        Listed { terms, .. } ->
          when terms.settlement is {
            BankConfirmed { buyer_bank, .. } ->
              [buyer_bank, datum.holder, ..lender_keys(datum)]
            AtomicSwap { .. } -> [datum.holder, ..lender_keys(datum)]
          }
        _ -> [datum.holder]
      }
    Surrender -> [datum.holder, datum.carrier]
  }
}

/// A finite validity range of 10 minutes. It starts at `fixtures.now`, except for `Enforce`
/// on a pledged title, where it starts exactly at the pledge's `enforceable_after`.
pub fn baseline_range(datum: TitleDatum, redeemer: TitleAction) -> ValidityRange {
  let start = when (redeemer, pledge_of(datum)) is {
    (Enforce { .. }, Some(pledge)) -> pledge.enforceable_after
    _ -> fixtures.now
  }
  fixtures.range(start, True, start + validity_ms, True)
}

/// Spends the title UTxO at `title_ref()` holding `input_datum` with `redeemer`, and continues
/// it at the same address with the same token, the same 3 ADA and `output_datum`. The required
/// keys and the fee sponsor sign, and the validity range is finite. The title output comes first.
pub fn spend_scenario(
  input_datum: TitleDatum,
  redeemer: TitleAction,
  output_datum: TitleDatum,
) -> Scenario {
  Scenario {
    datum: input_datum,
    redeemer,
    own_ref: title_ref(),
    tx: Transaction {
      ..transaction.placeholder,
      inputs: [title_input(input_datum), wallet_input(wallet_ref())],
      outputs: [
        title_output(fixtures.title_name, output_datum),
        change_output(),
      ],
      extra_signatories: list.concat(
        required_signers(input_datum, redeemer),
        [fee_sponsor],
      ),
      validity_range: baseline_range(input_datum, redeemer),
    },
  }
}

/// A valid Transfer: the exporter hands an Active title to the importer.
pub fn transfer() -> Scenario {
  spend_scenario(
    fixtures.title_active,
    Transfer { new_holder: fixtures.importer },
    TitleDatum { ..fixtures.title_active, holder: fixtures.importer },
  )
}

/// A valid Pledge: the exporter and the lender's one-time key pledge an Active title.
pub fn pledge() -> Scenario {
  spend_scenario(
    fixtures.title_active,
    redeemers.Pledge { pledge: fixtures.pledge },
    fixtures.title_pledged,
  )
}

/// A valid ReleasePledge: the lender releases the pledge, the holder stays.
pub fn release_pledge() -> Scenario {
  spend_scenario(fixtures.title_pledged, ReleasePledge, fixtures.title_active)
}

/// The key the lender moves an enforced title to in the baseline.
pub const enforce_holder: VerificationKeyHash = fixtures.bank_c

/// A valid Enforce: at `enforceable_after` the lender alone moves the title to a key it chooses.
pub fn enforce() -> Scenario {
  spend_scenario(
    fixtures.title_pledged,
    Enforce { new_holder: enforce_holder },
    TitleDatum { ..fixtures.title_active, holder: enforce_holder },
  )
}

/// The same scenario with the registry as a reference input.
pub fn with_registry(s: Scenario) -> Scenario {
  map_tx(s, with_reference_inputs(_, [fixtures.registry_input()]))
}

/// A valid List for a Mode B atomic swap, from Pledged (the lender signs too) or from Active.
pub fn list_swap(pledged: Bool) -> Scenario {
  let terms = if pledged {
    fixtures.atomic_swap_terms
  } else {
    fixtures.atomic_swap_terms_unpledged
  }
  spend_scenario(unlisted(pledged), List { terms }, listed_swap(pledged))
}

/// A valid List for a Mode A bank-confirmed release, with the registry referenced.
pub fn list_bank(pledged: Bool) -> Scenario {
  spend_scenario(
    unlisted(pledged),
    List { terms: fixtures.bank_confirmed_terms },
    listed_bank(pledged),
  )
    |> with_registry
}

/// A valid CancelListing of the atomic-swap listing, by the holder, before expiry.
pub fn cancel(pledged: Bool) -> Scenario {
  spend_scenario(listed_swap(pledged), CancelListing, unlisted(pledged))
}

/// The lender's payment in the Buy baselines, tagged with the title's out-ref.
pub fn lender_payment(amount: Int) -> Output {
  payment_output(fixtures.lender, amount, title_ref())
}

/// The holder's payment in the Buy baselines, tagged with the title's out-ref.
pub fn holder_payment(amount: Int) -> Output {
  payment_output(fixtures.exporter, amount, title_ref())
}

/// Exactly the payments the fixture listing asks for: 30,000 tUSD-D to the lender and 18,500
/// to the holder when pledged; the whole 48,500 to the holder when not.
pub fn buy_payments(pledged: Bool) -> List<Output> {
  if pledged {
    [
      lender_payment(fixtures.lender_amount),
      holder_payment(fixtures.price - fixtures.lender_amount),
    ]
  } else {
    [holder_payment(fixtures.price)]
  }
}

/// A Buy of `listed` that makes exactly `payments`. The buyer's own wallet funds it and pays
/// the fee, so only the buyer signs. Outputs: the title, the payments, the buyer's change.
pub fn buy_paying(listed: TitleDatum, payments: List<Output>) -> Scenario {
  let s = spend_scenario(listed, Buy, sold())
  Scenario {
    ..s,
    tx: Transaction {
      ..s.tx,
      inputs: [title_input(listed), buyer_wallet_input()],
      outputs: [
        title_output(fixtures.title_name, sold()),
        ..list.concat(payments, [buyer_change_output()])
      ],
      extra_signatories: required_signers(listed, Buy),
    },
  }
}

/// A valid Buy of the atomic-swap listing.
pub fn buy(pledged: Bool) -> Scenario {
  buy_paying(listed_swap(pledged), buy_payments(pledged))
}

/// A valid ConfirmRelease of the bank-confirmed listing, with the registry referenced: the
/// buyer's bank, the holder and (when pledged) the lender sign.
pub fn confirm_release(pledged: Bool) -> Scenario {
  spend_scenario(
    listed_bank(pledged),
    ConfirmRelease { payment_ref: fixtures.payment_ref },
    sold(),
  )
    |> with_registry
}

/// A valid Surrender: the Active title is spent with no continuing output and its token is
/// burned; the holder and the carrier sign.
pub fn surrender() -> Scenario {
  let datum = fixtures.title_active
  Scenario {
    datum,
    redeemer: Surrender,
    own_ref: title_ref(),
    tx: Transaction {
      ..transaction.placeholder,
      inputs: [title_input(datum), wallet_input(wallet_ref())],
      outputs: [change_output()],
      mint: assets.from_asset(fixtures.title_policy, fixtures.title_name, -1),
      extra_signatories: list.concat(
        required_signers(datum, Surrender),
        [fee_sponsor],
      ),
      validity_range: baseline_range(datum, Surrender),
    },
  }
}

/// A finite range of 10 minutes that starts one millisecond after `time`.
pub fn range_after(time: Int) -> ValidityRange {
  fixtures.range(time + 1, True, time + 1 + validity_ms, True)
}

/// The spend rules on a scenario, with the fixture policies.
pub fn run(s: Scenario) -> Bool {
  title_rules.spend(
    fixtures.registry_policy,
    fixtures.deposit_policy,
    s.datum,
    s.redeemer,
    s.own_ref,
    s.tx,
  )
}

/// Changes the scenario's transaction.
pub fn map_tx(s: Scenario, change: fn(Transaction) -> Transaction) -> Scenario {
  Scenario { ..s, tx: change(s.tx) }
}

/// The title output of a baseline scenario: its first output.
pub fn title_output_of(s: Scenario) -> Output {
  expect [out, ..] = s.tx.outputs
  out
}

/// Changes the title output of a baseline scenario and keeps the other outputs.
pub fn map_title_output(s: Scenario, change: fn(Output) -> Output) -> Scenario {
  map_tx(s, with_title_output(_, change(title_output_of(s))))
}

/// Replaces the datum of the title output with `datum`, inline.
pub fn with_output_datum(s: Scenario, datum: TitleDatum) -> Scenario {
  map_title_output(s, fn(out) { Output { ..out, datum: InlineDatum(datum) } })
}

/// Replaces the signers.
pub fn with_signers(s: Scenario, signers: List<VerificationKeyHash>) -> Scenario {
  map_tx(s, tx_signed_by(_, signers))
}

/// Removes one key from the signers.
pub fn without_signer(s: Scenario, key: VerificationKeyHash) -> Scenario {
  map_tx(
    s,
    fn(tx) {
      Transaction {
        ..tx,
        extra_signatories: list.filter(tx.extra_signatories, fn(k) { k != key }),
      }
    },
  )
}

/// Replaces the validity range.
pub fn with_validity(s: Scenario, validity_range: ValidityRange) -> Scenario {
  map_tx(s, with_validity_range(_, validity_range))
}

/// Changes the outputs.
pub fn map_outputs(
  s: Scenario,
  change: fn(List<Output>) -> List<Output>,
) -> Scenario {
  map_tx(s, fn(tx) { Transaction { ..tx, outputs: change(tx.outputs) } })
}

/// Every key in the fixtures and the fee sponsor, except `key`.
pub fn everybody_but(key: VerificationKeyHash) -> List<VerificationKeyHash> {
  list.filter(
    [
      fixtures.exporter,
      fixtures.importer,
      fixtures.lender,
      fixtures.carrier,
      fixtures.bank_c,
      fixtures.stranger,
      fee_sponsor,
    ],
    fn(k) { k != key },
  )
}

/// Adds an input.
pub fn add_input(s: Scenario, input: Input) -> Scenario {
  map_tx(
    s,
    fn(tx) { Transaction { ..tx, inputs: list.concat(tx.inputs, [input]) } },
  )
}

/// Adds an output after the others.
pub fn add_output(s: Scenario, output: Output) -> Scenario {
  map_tx(
    s,
    fn(tx) { Transaction { ..tx, outputs: list.concat(tx.outputs, [output]) } },
  )
}

/// Replaces the title UTxO being spent, keeping its out-ref.
pub fn with_own_output(s: Scenario, output: Output) -> Scenario {
  map_tx(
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
pub fn with_second_title(s: Scenario) -> Scenario {
  add_input(s, second_title_input())
}

/// Invariant 2: the continuing output keeps the script but gains a staking part.
pub fn at_staked_address(s: Scenario) -> Scenario {
  map_title_output(
    s,
    fn(out) { Output { ..out, address: staked_title_address() } },
  )
}

/// Invariant 3: the continuing output holds one lovelace less than the input.
pub fn drained(s: Scenario) -> Scenario {
  map_title_output(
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
pub fn minting(s: Scenario) -> Scenario {
  s
    |> map_tx(with_mint(_, title_token("minted")))
    |> add_output(
        fixtures.key_output(
          fixtures.stranger,
          assets.merge(assets.from_lovelace(2_000_000), title_token("minted")),
        ),
      )
}

/// Invariant 6: the continuing output carries a datum hash instead of an inline datum.
pub fn with_datum_hash(s: Scenario) -> Scenario {
  map_title_output(
    s,
    fn(out) { Output { ..out, datum: DatumHash(fixtures.terms_hash) } },
  )
}

// --- Transaction modifiers (for the mint baselines, and inside `map_tx`) -----

pub fn with_inputs(self: Transaction, inputs: List<Input>) -> Transaction {
  Transaction { ..self, inputs }
}

pub fn with_reference_inputs(
  self: Transaction,
  reference_inputs: List<Input>,
) -> Transaction {
  Transaction { ..self, reference_inputs }
}

pub fn with_outputs(self: Transaction, outputs: List<Output>) -> Transaction {
  Transaction { ..self, outputs }
}

pub fn with_mint(self: Transaction, mint: assets.Assets) -> Transaction {
  Transaction { ..self, mint }
}

pub fn tx_signed_by(
  self: Transaction,
  signers: List<VerificationKeyHash>,
) -> Transaction {
  Transaction { ..self, extra_signatories: signers }
}

/// Replaces the first output (the title output in every baseline) and keeps the rest.
pub fn with_title_output(self: Transaction, output: Output) -> Transaction {
  expect [_, ..rest] = self.outputs
  Transaction { ..self, outputs: [output, ..rest] }
}

pub fn with_validity_range(
  self: Transaction,
  validity_range: ValidityRange,
) -> Transaction {
  Transaction { ..self, validity_range }
}

// --- Every baseline passes ---------------------------------------------------
// The cost of each of these is the cost of a happy path (contracts/cardano/COVERAGE.md).

test baseline_issue_ok() {
  run_mint(issue(), Issue { seed: fixtures.seed })
}

test baseline_retire_ok() {
  run_mint(retire(), Retire)
}

test baseline_transfer_ok() {
  run(transfer())
}

test baseline_pledge_ok() {
  run(pledge())
}

test baseline_release_pledge_ok() {
  run(release_pledge())
}

test baseline_enforce_ok() {
  run(enforce())
}

test baseline_list_swap_pledged_ok() {
  run(list_swap(True))
}

test baseline_list_swap_unpledged_ok() {
  run(list_swap(False))
}

test baseline_list_bank_pledged_ok() {
  run(list_bank(True))
}

test baseline_list_bank_unpledged_ok() {
  run(list_bank(False))
}

test baseline_cancel_pledged_ok() {
  run(cancel(True))
}

test baseline_cancel_unpledged_ok() {
  run(cancel(False))
}

test baseline_buy_pledged_ok() {
  run(buy(True))
}

test baseline_buy_unpledged_ok() {
  run(buy(False))
}

test baseline_confirm_release_pledged_ok() {
  run(confirm_release(True))
}

test baseline_confirm_release_unpledged_ok() {
  run(confirm_release(False))
}

test baseline_surrender_ok() {
  run(surrender())
}
