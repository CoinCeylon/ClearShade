//// Test kit for the `title` validator: baseline valid transactions, and modifiers that change one
//// thing, so that each negative test differs from a valid transaction in exactly one way.
//// Every value comes from `clearshade/fixtures`; the title policy is `fixtures.title_policy`.
////
//// First version (#20): the Issue and Retire baselines. #21 and #22 add the spend baselines.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use clearshade/fixtures
use clearshade/title_rules
use clearshade/types.{TitleDatum}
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
      Input {
        output_reference: fixtures.out_ref(10),
        output: title_output(name, datum),
      },
      wallet_input(fixtures.out_ref(11)),
    ],
    outputs: [change_output()],
    mint: assets.from_asset(fixtures.title_policy, name, -1),
    extra_signatories: [datum.holder, datum.carrier, fee_sponsor],
  }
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
