//// Rules of the `title` validator (DESIGN §5.4). The validator only calls these.
////
//// mint `Issue`: a registry carrier mints exactly one title, straight into the title script's
//// enterprise address (the mint-time invariant). `Retire` burns titles; the spend handler makes
//// sure a burned title is spent with `Surrender`.
////
//// spend: six invariants hold on every spend except `Surrender`, then each redeemer names the
//// one datum it accepts on the continuing output. `Transfer`, `Pledge`, `ReleasePledge` and
//// `Enforce` are here; `List`, `CancelListing`, `Buy`, `ConfirmRelease` and `Surrender` land in #22.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, OutputReference, Transaction}
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, Issue, List, ReleasePledge,
  Retire, Surrender, TitleAction, TitleMint, Transfer,
}
use clearshade/types.{Active, Pledged, TitleDatum}
use clearshade/utils

/// The asset name of the title minted with `seed`: `blake2b_256(cbor(seed))`.
/// In Plutus V3 the seed serialises as `Constr 0 [B transaction_id, I output_index]`, with no
/// wrapper around the transaction ID. A UTxO is spent only once, so every name is unique.
pub fn title_asset_name(seed: OutputReference) -> AssetName {
  crypto.blake2b_256(cbor.serialise(seed))
}

/// The mint handler of the `title` policy `policy_id`.
///
/// `Issue { seed }`: `seed` is spent; exactly one token named `title_asset_name(seed)` is minted
/// and nothing else under the policy; exactly one output holds it, at the title script's
/// enterprise address, with only ADA beside it and an inline `TitleDatum` with `version = 1`,
/// `status = Active` and 32-byte commitments; the datum's `carrier` signs and is a carrier in the
/// registry found through the auth NFT. `holder` is not checked.
///
/// `Retire`: the policy has entries in the mint field and every quantity is -1.
pub fn mint(
  registry_policy: PolicyId,
  redeemer: TitleMint,
  policy_id: PolicyId,
  self: Transaction,
) -> Bool {
  when redeemer is {
    Issue { seed } -> {
      let name = title_asset_name(seed)
      let registry = utils.find_registry(self.reference_inputs, registry_policy)
      expect [out] = list.filter(
        self.outputs,
        fn(o) { assets.quantity_of(o.value, policy_id, name) > 0 },
      )
      expect InlineDatum(raw) = out.datum
      expect datum: TitleDatum = raw
      and {
        list.any(self.inputs, fn(i) { i.output_reference == seed })?,
        (dict.to_pairs(assets.tokens(self.mint, policy_id)) == [Pair(name, 1)])?,
        (out.address == utils.enterprise_script_address(policy_id))?,
        utils.is_ada_plus_token(out.value, policy_id, name)?,
        (datum.version == 1)?,
        (datum.status == Active)?,
        utils.signed_by(self, datum.carrier)?,
        pairs.has_key(registry.carriers, datum.carrier)?,
        utils.is_hash32(datum.bl_commitment)?,
        utils.is_hash32(datum.doc_commitment)?,
      }
    }
    Retire -> {
      let burned = dict.to_pairs(assets.tokens(self.mint, policy_id))
      and {
        (burned != [])?,
        list.all(burned, fn(entry) { entry.2nd == -1 })?,
      }
    }
  }
}

/// The invariants of DESIGN §5.4, checked on every spend except `Surrender`. Any breach halts
/// the script. Returns the title's asset name and the datum of the continuing output.
///
/// 1. One title per transaction: exactly one input has the title script as its payment
///    credential, whatever its staking part, and it holds exactly one token under the policy.
/// 2. Same place, same token: exactly one output has the title script as its payment credential;
///    it sits at exactly the input's address and holds the same token and only ADA.
/// 3. ADA cannot be drained: the continuing output keeps at least the input's ADA.
/// 4. Only permitted fields change: each redeemer compares the whole new datum with the one
///    datum it accepts (in `spend`).
/// 5. No stray minting: nothing is minted or burned under the title policy.
/// 6. Inline datum on the continuing output, and it decodes as a `TitleDatum`.
fn check_invariants(
  own_ref: OutputReference,
  self: Transaction,
) -> (AssetName, TitleDatum) {
  expect Some(own) = transaction.find_input(self.inputs, own_ref)
  expect Script(own_hash) = own.output.address.payment_credential
  // 1. One title per transaction.
  expect [title_in] = list.filter(
    self.inputs,
    fn(i) { i.output.address.payment_credential == Script(own_hash) },
  )
  expect title_in.output_reference == own_ref
  expect [Pair(name, 1)] = dict.to_pairs(
    assets.tokens(title_in.output.value, own_hash),
  )
  // 2. Same place, same token.
  expect [out] = list.filter(
    self.outputs,
    fn(o) { o.address.payment_credential == Script(own_hash) },
  )
  expect out.address == own.output.address
  expect utils.is_ada_plus_token(out.value, own_hash, name)
  // 3. ADA cannot be drained.
  expect assets.lovelace_of(out.value) >= assets.lovelace_of(own.output.value)
  // 5. No stray minting.
  expect dict.is_empty(assets.tokens(self.mint, own_hash))
  // 6. Inline datum.
  expect InlineDatum(raw) = out.datum
  expect new_datum: TitleDatum = raw
  (name, new_datum)
}

/// `List`, `CancelListing`, `Buy`, `ConfirmRelease` and `Surrender` are not built yet: they halt.
fn lands_in_22() -> Bool {
  todo @"S22"
}

/// The spend handler of a title UTxO with datum `datum`, spent as `own_ref`.
///
/// Every redeemer except `Surrender` first passes `check_invariants`, then requires the new datum
/// to equal the one datum it accepts. That single comparison keeps `version`, `carrier`,
/// `bl_commitment` and `doc_commitment` unchanged and lets `holder` and `status` change only as
/// the redeemer allows.
///
/// | Redeemer | From | To | Must sign | Also |
/// | --- | --- | --- | --- | --- |
/// | `Transfer { new_holder }` | Active | Active, `holder = new_holder` | holder | `new_holder != holder` |
/// | `Pledge { pledge }` | Active | Pledged with exactly this pledge | holder and `pledge.lender` | `lender != holder`; commitment and hash are 32 bytes |
/// | `ReleasePledge` | Pledged | Active | `pledge.lender` | |
/// | `Enforce { new_holder }` | Pledged | Active, `holder = new_holder` | `pledge.lender` only | finite lower validity bound at or after `enforceable_after` |
///
/// `registry_policy` and `deposit_policy` are used by the #22 redeemers.
pub fn spend(
  _registry_policy: PolicyId,
  _deposit_policy: PolicyId,
  datum: TitleDatum,
  redeemer: TitleAction,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  when redeemer is {
    // Surrender burns the title and has no continuing output: the invariants do not apply.
    Surrender -> lands_in_22()
    _ -> {
      let (_, new_datum) = check_invariants(own_ref, self)
      when redeemer is {
        Transfer { new_holder } -> and {
            (datum.status == Active)?,
            utils.signed_by(self, datum.holder)?,
            (new_holder != datum.holder)?,
            (new_datum == TitleDatum { ..datum, holder: new_holder })?,
          }
        redeemers.Pledge { pledge } -> and {
            (datum.status == Active)?,
            utils.signed_by(self, datum.holder)?,
            utils.signed_by(self, pledge.lender)?,
            (pledge.lender != datum.holder)?,
            utils.is_hash32(pledge.claim_commitment)?,
            utils.is_hash32(pledge.report_hash)?,
            (new_datum == TitleDatum { ..datum, status: Pledged { pledge } })?,
          }
        ReleasePledge -> {
          expect Pledged { pledge } = datum.status
          and {
            utils.signed_by(self, pledge.lender)?,
            (new_datum == TitleDatum { ..datum, status: Active })?,
          }
        }
        Enforce { new_holder } -> {
          expect Pledged { pledge } = datum.status
          and {
            utils.signed_by(self, pledge.lender)?,
            utils.valid_from(self.validity_range, pledge.enforceable_after)?,
            (new_datum == TitleDatum {
              ..datum,
              holder: new_holder,
              status: Active,
            })?,
          }
        }
        List { .. } | CancelListing | Buy | ConfirmRelease { .. } ->
          lands_in_22()
        // Not reached: `Surrender` is taken by the outer `when`.
        Surrender -> False
      }
    }
  }
}
