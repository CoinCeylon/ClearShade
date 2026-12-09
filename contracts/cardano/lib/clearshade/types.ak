//// On-chain data types (DESIGN §5.2 and §5.4).
////
//// Field order and constructor order **are** the on-chain data format. Do not reorder,
//// rename or insert anything: the TypeScript codecs (#24) and every deployed UTxO depend on it.
////
//// Constructor indices (Plutus `Constr` tag):
////
//// | Type | Constructor | Index | CBOR tag |
//// | --- | --- | --- | --- |
//// | `TitleStatus` | `Active` | 0 | 121 |
//// | `TitleStatus` | `Pledged` | 1 | 122 |
//// | `TitleStatus` | `Listed` | 2 | 123 |
//// | `Settlement` | `AtomicSwap` | 0 | 121 |
//// | `Settlement` | `BankConfirmed` | 1 | 122 |
//// | `Option` | `Some` | 0 | 121 |
//// | `Option` | `None` | 1 | 122 |
//// | records (`RegistryDatum`, `TitleDatum`, `Pledge`, `SaleTerms`) | single constructor | 0 | 121 |
////
//// Redeemer indices are in `clearshade/redeemers`.

use aiken/crypto.{VerificationKeyHash}

/// The datum of the single registry UTxO, identified by the auth NFT (DESIGN §5.2).
pub type RegistryDatum {
  version: Int,
  /// Carrier key -> carrier code (SCAC or registry code), used in the Midnight shipment key.
  carriers: Pairs<VerificationKeyHash, ByteArray>,
  banks: List<VerificationKeyHash>,
  admins: List<VerificationKeyHash>,
  /// Admin signatures needed to update.
  threshold: Int,
}

/// The datum of a title UTxO (DESIGN §5.4).
pub type TitleDatum {
  /// 1
  version: Int,
  /// Issuing carrier, a registry member at mint time.
  carrier: VerificationKeyHash,
  /// blake2b_256("clearshade:bl" || bl_salt || normalise(bl_number)); anchors the Midnight key.
  bl_commitment: ByteArray,
  /// blake2b_256(doc_salt || sha256(bill of lading PDF)).
  doc_commitment: ByteArray,
  /// Current holder (exporter, then importer).
  holder: VerificationKeyHash,
  status: TitleStatus,
}

pub type TitleStatus {
  Active
  Pledged { pledge: Pledge }
  Listed { pledge: Option<Pledge>, terms: SaleTerms }
}

pub type Pledge {
  /// One-time key for this loan, not the bank's known key.
  lender: VerificationKeyHash,
  /// Links to the Midnight claim; only the lender can open it.
  claim_commitment: ByteArray,
  /// Hash of the AI report the lender relied on.
  report_hash: ByteArray,
  /// POSIX ms, rounded up to a whole week (one hour in demo mode); the lender may enforce after this.
  enforceable_after: Int,
}

pub type SaleTerms {
  buyer: VerificationKeyHash,
  /// POSIX ms.
  expires_at: Int,
  settlement: Settlement,
}

pub type Settlement {
  /// tUSD-D base units; public by design (Mode B).
  AtomicSwap { price: Int, lender_amount: Int }
  /// Mode A: only a salted hash of the sale terms.
  BankConfirmed { buyer_bank: VerificationKeyHash, terms_hash: ByteArray }
}
