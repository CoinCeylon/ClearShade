//// Test kit for the `title` validator: baseline valid transactions, and modifiers that change one
//// thing, so that each negative test differs from a valid transaction in exactly one way.
//// Every value comes from `clearshade/fixtures`; the title policy is `fixtures.title_policy`.
////
//// #20: the Issue and Retire baselines. #21: `spend_scenario` and the Transfer, Pledge,
//// ReleasePledge and Enforce baselines. #22 adds the remaining spend baselines.

use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, ValidityRange,
}
use clearshade/fixtures
use clearshade/redeemers.{Enforce, ReleasePledge, TitleAction, Transfer}
use clearshade/title_rules
use clearshade/types.{Listed, Pledged, TitleDatum}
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

/// The keys DESIGN §5.4 requires for `redeemer` on a title with `datum`.
/// The #22 redeemers are added with their baselines.
pub fn required_signers(
  datum: TitleDatum,
  redeemer: TitleAction,
) -> List<VerificationKeyHash> {
  when redeemer is {
    Transfer { .. } -> [datum.holder]
    redeemers.Pledge { pledge } -> [datum.holder, pledge.lender]
    ReleasePledge | Enforce { .. } ->
      when pledge_of(datum) is {
        Some(pledge) -> [pledge.lender]
        None -> []
      }
    _ -> []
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

/// The spend rules on a scenario, with the fixture policies.
pub fn run_spend(s: Scenario) -> Bool {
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
pub fn signed_by_only(
  s: Scenario,
  signers: List<VerificationKeyHash>,
) -> Scenario {
  map_tx(s, with_signers(_, signers))
}

// --- Modifiers ---------------------------------------------------------------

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

pub fn with_signers(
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
