//// Redeemers (DESIGN §5.2 and §5.4).
////
//// These live apart from `clearshade/types` because the redeemer `Pledge { pledge }` and the
//// record type `Pledge` would otherwise define two constructors named `Pledge` in one module.
//// Refer to the record as `types.Pledge`.
////
//// Constructor order fixes the CBOR tag; never reorder:
////
//// | Type | Constructor | Index | CBOR tag |
//// | --- | --- | --- | --- |
//// | `RegistryMint` | `Bootstrap` | 0 | 121 |
//// | `RegistryAction` | `Update` | 0 | 121 |
//// | `TitleMint` | `Issue` | 0 | 121 |
//// | `TitleMint` | `Retire` | 1 | 122 |
//// | `TitleAction` | `Transfer` | 0 | 121 |
//// | `TitleAction` | `Pledge` | 1 | 122 |
//// | `TitleAction` | `ReleasePledge` | 2 | 123 |
//// | `TitleAction` | `Enforce` | 3 | 124 |
//// | `TitleAction` | `List` | 4 | 125 |
//// | `TitleAction` | `CancelListing` | 5 | 126 |
//// | `TitleAction` | `Buy` | 6 | 127 |
//// | `TitleAction` | `ConfirmRelease` | 7 | 1280 |
//// | `TitleAction` | `Surrender` | 8 | 1281 |
////
//// The `deposit` validator has no redeemer type (DESIGN §5.3): its handler takes `Data` and ignores it.

use aiken/crypto.{VerificationKeyHash}
use cardano/transaction.{OutputReference}
use clearshade/types

/// Mint redeemer of the `registry` policy.
pub type RegistryMint {
  Bootstrap
}

/// Spend redeemer of the registry UTxO.
pub type RegistryAction {
  Update
}

/// Mint redeemer of the `title` policy.
pub type TitleMint {
  Issue { seed: OutputReference }
  Retire
}

/// Spend redeemer of a title UTxO.
pub type TitleAction {
  Transfer { new_holder: VerificationKeyHash }
  Pledge { pledge: types.Pledge }
  ReleasePledge
  Enforce { new_holder: VerificationKeyHash }
  List { terms: types.SaleTerms }
  CancelListing
  Buy
  ConfirmRelease { payment_ref: ByteArray }
  Surrender
}
