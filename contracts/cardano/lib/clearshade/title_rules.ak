//// Rules of the `title` validator (DESIGN §5.4). The validator only calls these.
////
//// mint `Issue`: a registry carrier mints exactly one title, straight into the title script's
//// enterprise address (the mint-time invariant). `Retire` burns titles; the spend handler makes
//// sure a burned title is spent with `Surrender`.
////
//// spend: six invariants hold on every spend except `Surrender`, then each redeemer names the
//// one datum it accepts on the continuing output. A sale is a state of the title UTxO, so a
//// pledge is carried through `Listed` and comes back on `CancelListing`. `Surrender` burns the
//// title, so it has no continuing output and checks the burn instead.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use clearshade/redeemers.{
  Buy, CancelListing, ConfirmRelease, Enforce, Issue, List, ReleasePledge,
  Retire, Surrender, TitleAction, TitleMint, Transfer,
}
use clearshade/types.{
  Active, AtomicSwap, BankConfirmed, Listed, Pledged, TitleDatum,
}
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
/// the script. Returns the datum of the continuing output.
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
fn check_invariants(own_ref: OutputReference, self: Transaction) -> TitleDatum {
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
  new_datum
}

/// With a pledge, the lender's key signs; without one, nothing is asked.
fn lender_consents(pledge: Option<types.Pledge>, self: Transaction) -> Bool {
  when pledge is {
    Some(p) -> utils.signed_by(self, p.lender)
    None -> True
  }
}

/// `bank` is a bank in the registry found through the auth NFT in a reference input.
fn is_registry_bank(
  registry_policy: PolicyId,
  bank: VerificationKeyHash,
  self: Transaction,
) -> Bool {
  list.has(
    utils.find_registry(self.reference_inputs, registry_policy).banks,
    bank,
  )
}

/// A `Buy` payment: some output has `key` as its payment credential, carries `own_ref` (the
/// spent title's output reference) as its inline datum, and holds at least `minimum` tUSD-D.
/// The datum ties the payment to this one title, so it cannot also settle another obligation.
fn paid(
  outputs: List<Output>,
  deposit_policy: PolicyId,
  key: VerificationKeyHash,
  minimum: Int,
  own_ref: OutputReference,
) -> Bool {
  let tag: Data = own_ref
  list.any(
    outputs,
    fn(o) {
      and {
        utils.pays_to_key(o, key),
        o.datum == InlineDatum(tag),
        assets.quantity_of(o.value, deposit_policy, utils.deposit_asset_name) >= minimum,
      }
    },
  )
}

/// `Surrender`: the title leaves the contract, so the invariants do not apply. The title is
/// Active, the holder and the issuing carrier sign, and the mint field burns exactly the one
/// token this input holds and nothing else under the policy. Each surrendered input demands a
/// mint that holds only its own token, so two titles cannot be surrendered in one transaction,
/// and the `Retire` mint handler can burn nothing that is not surrendered.
fn surrender(
  datum: TitleDatum,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  expect Some(own) = transaction.find_input(self.inputs, own_ref)
  expect Script(own_hash) = own.output.address.payment_credential
  expect [Pair(name, 1)] = dict.to_pairs(
    assets.tokens(own.output.value, own_hash),
  )
  and {
    (datum.status == Active)?,
    utils.signed_by(self, datum.holder)?,
    utils.signed_by(self, datum.carrier)?,
    (dict.to_pairs(assets.tokens(self.mint, own_hash)) == [Pair(name, -1)])?,
  }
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
/// | `List { terms }` | Active or Pledged | Listed, pledge carried over | holder, and `pledge.lender` if pledged | `buyer != holder`; finite upper bound before `expires_at`; AtomicSwap: `price > 0`, `0 <= lender_amount <= price`, `lender_amount = 0` when not pledged; BankConfirmed: 32-byte `terms_hash`, `buyer_bank` is a registry bank |
/// | `CancelListing` | Listed | Active, or Pledged with the same pledge | holder, or `pledge.lender`, or nobody once the range starts after `expires_at` | |
/// | `Buy` | Listed with AtomicSwap | Active, `holder = buyer` | `buyer` | finite upper bound before `expires_at`; the lender is paid `lender_amount` and the holder the rest, in tUSD-D, each in an output tagged with the title's out-ref |
/// | `ConfirmRelease { payment_ref }` | Listed with BankConfirmed | Active, `holder = buyer` | `buyer_bank`, the holder, and `pledge.lender` if pledged | finite upper bound before `expires_at`; `buyer_bank` is still a registry bank; 32-byte `payment_ref` |
/// | `Surrender` | Active | burned | holder and `carrier` | the mint burns exactly this token |
pub fn spend(
  registry_policy: PolicyId,
  deposit_policy: PolicyId,
  datum: TitleDatum,
  redeemer: TitleAction,
  own_ref: OutputReference,
  self: Transaction,
) -> Bool {
  when redeemer is {
    Surrender -> surrender(datum, own_ref, self)
    _ -> {
      let new_datum = check_invariants(own_ref, self)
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
        List { terms } -> {
          // The pledge to carry over. A Listed title cannot be listed again.
          let pledge = when datum.status is {
            Active -> None
            Pledged { pledge } -> Some(pledge)
            Listed { .. } -> fail @"already listed"
          }
          let settlement_ok = when terms.settlement is {
            AtomicSwap { price, lender_amount } -> and {
                (price > 0)?,
                (lender_amount >= 0)?,
                (lender_amount <= price)?,
                (pledge != None || lender_amount == 0)?,
              }
            BankConfirmed { buyer_bank, terms_hash } -> and {
                utils.is_hash32(terms_hash)?,
                is_registry_bank(registry_policy, buyer_bank, self)?,
              }
          }
          and {
            utils.signed_by(self, datum.holder)?,
            lender_consents(pledge, self)?,
            (terms.buyer != datum.holder)?,
            utils.valid_before(self.validity_range, terms.expires_at)?,
            settlement_ok?,
            (new_datum == TitleDatum {
              ..datum,
              status: Listed { pledge, terms },
            })?,
          }
        }
        CancelListing -> {
          expect Listed { pledge, terms } = datum.status
          // Without a pledge there is no lender, and the title returns to Active.
          let (lender_signed, restored) = when pledge is {
            Some(p) -> (utils.signed_by(self, p.lender), Pledged { pledge: p })
            None -> (False, Active)
          }
          let authorised = or {
            utils.signed_by(self, datum.holder),
            lender_signed,
            utils.starts_after(self.validity_range, terms.expires_at),
          }
          and {
            authorised?,
            (new_datum == TitleDatum { ..datum, status: restored })?,
          }
        }
        Buy -> {
          expect Listed { pledge, terms } = datum.status
          expect AtomicSwap { price, lender_amount } = terms.settlement
          let lender_ok = if lender_amount > 0 {
            expect Some(p) = pledge
            paid(self.outputs, deposit_policy, p.lender, lender_amount, own_ref)
          } else {
            True
          }
          let holder_ok = if price - lender_amount > 0 {
            paid(
              self.outputs,
              deposit_policy,
              datum.holder,
              price - lender_amount,
              own_ref,
            )
          } else {
            True
          }
          and {
            utils.signed_by(self, terms.buyer)?,
            utils.valid_before(self.validity_range, terms.expires_at)?,
            lender_ok?,
            holder_ok?,
            (new_datum == TitleDatum {
              ..datum,
              holder: terms.buyer,
              status: Active,
            })?,
          }
        }
        ConfirmRelease { payment_ref } -> {
          expect Listed { pledge, terms } = datum.status
          expect BankConfirmed { buyer_bank, .. } = terms.settlement
          and {
            utils.signed_by(self, buyer_bank)?,
            utils.signed_by(self, datum.holder)?,
            lender_consents(pledge, self)?,
            utils.valid_before(self.validity_range, terms.expires_at)?,
            is_registry_bank(registry_policy, buyer_bank, self)?,
            utils.is_hash32(payment_ref)?,
            (new_datum == TitleDatum {
              ..datum,
              holder: terms.buyer,
              status: Active,
            })?,
          }
        }
        // Not reached: `Surrender` is taken by the outer `when`.
        Surrender -> False
      }
    }
  }
}
