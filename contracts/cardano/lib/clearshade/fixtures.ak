//// Fixed test values reused by every test module and by the golden CBOR tests (#24).
//// Every byte string is made up. None of them is a real key, and no private key exists for any.

use aiken/crypto.{VerificationKeyHash}
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Inline, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, ValidityRange,
}
use clearshade/types.{
  Active, AtomicSwap, BankConfirmed, Listed, Pledge, Pledged, RegistryDatum,
  SaleTerms, TitleDatum,
}
use clearshade/utils

// --- Key hashes (28 bytes) ---------------------------------------------------

pub const carrier: VerificationKeyHash =
  #"ca000000000000000000000000000000000000000000000000000001"

pub const exporter: VerificationKeyHash =
  #"e1000000000000000000000000000000000000000000000000000002"

pub const importer: VerificationKeyHash =
  #"1e000000000000000000000000000000000000000000000000000003"

/// One-time pledge key of the lender for one loan.
pub const lender: VerificationKeyHash =
  #"1d000000000000000000000000000000000000000000000000000004"

pub const bank_c: VerificationKeyHash =
  #"bc000000000000000000000000000000000000000000000000000005"

pub const admin_1: VerificationKeyHash =
  #"ad000000000000000000000000000000000000000000000000000011"

pub const admin_2: VerificationKeyHash =
  #"ad000000000000000000000000000000000000000000000000000012"

pub const admin_3: VerificationKeyHash =
  #"ad000000000000000000000000000000000000000000000000000013"

pub const stranger: VerificationKeyHash =
  #"57000000000000000000000000000000000000000000000000000099"

/// A staking key hash, for addresses with a staking part.
pub const stake_key: VerificationKeyHash =
  #"5e000000000000000000000000000000000000000000000000000077"

// --- Policy IDs (28 bytes) ---------------------------------------------------

pub const registry_policy: PolicyId =
  #"00000000000000000000000000000000000000000000000000000a01"

pub const deposit_policy: PolicyId =
  #"00000000000000000000000000000000000000000000000000000a02"

pub const title_policy: PolicyId =
  #"00000000000000000000000000000000000000000000000000000a03"

pub const junk_policy: PolicyId =
  #"00000000000000000000000000000000000000000000000000000bad"

// --- Hashes and commitments (32 bytes) ---------------------------------------

pub const bl_commitment: ByteArray =
  #"b100000000000000000000000000000000000000000000000000000000000001"

pub const doc_commitment: ByteArray =
  #"d000000000000000000000000000000000000000000000000000000000000002"

pub const claim_commitment: ByteArray =
  #"c100000000000000000000000000000000000000000000000000000000000003"

pub const report_hash: ByteArray =
  #"4e00000000000000000000000000000000000000000000000000000000000004"

pub const terms_hash: ByteArray =
  #"7400000000000000000000000000000000000000000000000000000000000005"

pub const payment_ref: ByteArray =
  #"9a00000000000000000000000000000000000000000000000000000000000006"

/// Title asset name: blake2b_256(cbor(seed)) in real use; a fixed value here.
pub const title_name: ByteArray =
  #"7100000000000000000000000000000000000000000000000000000000000007"

// --- Seed and times ----------------------------------------------------------

pub const seed: OutputReference =
  OutputReference {
    transaction_id: #"5eed000000000000000000000000000000000000000000000000000000000000",
    output_index: 0,
  }

/// Thu 10 Dec 2026 00:00 UTC.
pub const now: Int = 1_796_860_800_000

/// Thu 17 Dec 2026 00:00 UTC (a week boundary counted from the Unix epoch).
pub const enforceable_after: Int = 1_797_465_600_000

/// Sun 13 Dec 2026 00:00 UTC.
pub const listing_expires_at: Int = 1_797_120_000_000

pub const price: Int = 48_500_000_000

pub const lender_amount: Int = 30_000_000_000

// --- Datums ------------------------------------------------------------------

pub const registry_datum: RegistryDatum =
  RegistryDatum {
    version: 1,
    carriers: [Pair(carrier, "DEMO")],
    banks: [lender, bank_c],
    admins: [admin_1, admin_2, admin_3],
    threshold: 2,
  }

pub const pledge: Pledge =
  Pledge { lender, claim_commitment, report_hash, enforceable_after }

pub const atomic_swap_terms: SaleTerms =
  SaleTerms {
    buyer: importer,
    expires_at: listing_expires_at,
    settlement: AtomicSwap { price, lender_amount },
  }

/// Mode B terms for an unpledged title: lender_amount must be 0.
pub const atomic_swap_terms_unpledged: SaleTerms =
  SaleTerms {
    buyer: importer,
    expires_at: listing_expires_at,
    settlement: AtomicSwap { price, lender_amount: 0 },
  }

pub const bank_confirmed_terms: SaleTerms =
  SaleTerms {
    buyer: importer,
    expires_at: listing_expires_at,
    settlement: BankConfirmed { buyer_bank: bank_c, terms_hash },
  }

pub const title_active: TitleDatum =
  TitleDatum {
    version: 1,
    carrier,
    bl_commitment,
    doc_commitment,
    holder: exporter,
    status: Active,
  }

pub const title_pledged: TitleDatum =
  TitleDatum { ..title_active, status: Pledged { pledge } }

pub const title_listed_swap_pledged: TitleDatum =
  TitleDatum {
    ..title_active,
    status: Listed { pledge: Some(pledge), terms: atomic_swap_terms },
  }

pub const title_listed_swap_unpledged: TitleDatum =
  TitleDatum {
    ..title_active,
    status: Listed { pledge: None, terms: atomic_swap_terms_unpledged },
  }

pub const title_listed_bank_confirmed: TitleDatum =
  TitleDatum {
    ..title_active,
    status: Listed { pledge: Some(pledge), terms: bank_confirmed_terms },
  }

// --- Builders ----------------------------------------------------------------

/// An output reference with the given index on a fixed transaction.
pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"7800000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// The registry UTxO: auth NFT, 2 ADA and the registry datum at the registry's enterprise address.
pub fn registry_input() -> Input {
  Input {
    output_reference: out_ref(0),
    output: Output {
      address: utils.enterprise_script_address(registry_policy),
      value: assets.from_lovelace(2_000_000)
        |> assets.add(registry_policy, utils.registry_asset_name, 1),
      datum: InlineDatum(registry_datum),
      reference_script: None,
    },
  }
}

/// A copy of the registry datum at the same address, without the auth NFT.
pub fn registry_copy_input() -> Input {
  Input {
    output_reference: out_ref(1),
    output: Output {
      address: utils.enterprise_script_address(registry_policy),
      value: assets.from_lovelace(2_000_000),
      datum: InlineDatum(
        RegistryDatum { ..registry_datum, admins: [stranger], threshold: 1 },
      ),
      reference_script: None,
    },
  }
}

/// A key output with no datum.
pub fn key_output(key: VerificationKeyHash, value: assets.Assets) -> Output {
  Output {
    address: address.from_verification_key(key),
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// A key output whose address also has a staking part.
pub fn staked_key_output(
  key: VerificationKeyHash,
  value: assets.Assets,
) -> Output {
  Output {
    address: Address {
      payment_credential: VerificationKey(key),
      stake_credential: Some(Inline(VerificationKey(stake_key))),
    },
    value,
    datum: NoDatum,
    reference_script: None,
  }
}

/// A validity range [lower, upper] with the given bound inclusivity.
pub fn range(
  lower: Int,
  lower_inclusive: Bool,
  upper: Int,
  upper_inclusive: Bool,
) -> ValidityRange {
  Interval {
    lower_bound: IntervalBound {
      bound_type: Finite(lower),
      is_inclusive: lower_inclusive,
    },
    upper_bound: IntervalBound {
      bound_type: Finite(upper),
      is_inclusive: upper_inclusive,
    },
  }
}
