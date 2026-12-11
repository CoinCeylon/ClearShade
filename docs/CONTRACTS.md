# Contracts reference

What is on chain, what each contract checks, and where to find it on the test networks.

The design and its reasons are in [DESIGN.md](DESIGN.md) ([§5 Cardano](DESIGN.md#5-cardano-on-chain-design), [§6 Midnight](DESIGN.md#6-midnight-on-chain-design)). This document is the reference: names, types, hashes and tests. Where the two disagree, the code and the deployment files are right and this document is out of date.

Parts of this file are generated. Each generated part sits between a `BEGIN GENERATED` and an `END GENERATED` comment and is rewritten by `pnpm docs:gen` from the blueprint, the deployment files and the Aiken sources. Do not edit those parts by hand. Everything else is written by hand.

Test networks only: Cardano Preprod and Midnight Preview. Nothing here has value.

## Contents

1. [State of the build](#1-state-of-the-build)
2. [Deployment order and parameters](#2-deployment-order-and-parameters)
3. [Deployed on Preprod](#3-deployed-on-preprod)
4. [Validators and their types](#4-validators-and-their-types)
5. [`registry`](#5-registry)
6. [`deposit` (tUSD-D)](#6-deposit-tusd-d)
7. [`title`](#7-title)
8. [Tests](#8-tests)
9. [Midnight: `financing_registry`](#9-midnight-financing_registry)
10. [Values shared between the chains](#10-values-shared-between-the-chains)

## 1. State of the build

| Contract | Chain | State |
| --- | --- | --- |
| `always_fail` | Cardano | Built and deployed. Holds the reference scripts |
| `registry` | Cardano | Built, tested and deployed |
| `deposit` | Cardano | Built, tested and deployed |
| `title` | Cardano | **Built and tested, not deployed.** The minting policy (`Issue`, `Retire`), the six spend invariants and all nine spend redeemers are in the blueprint. [§7](#7-title) gives its rules; its types are in [§4](#4-validators-and-their-types) |
| `financing_registry` | Midnight | **Built, not deployed.** All five circuits (`registerClaim`, `renewClaim`, `releaseClaim`, `addMember`, `removeMember`) are written and pass their simulator tests (#12, #27). The Preview deployment follows (#27). See [§9](#9-midnight-financing_registry) |

The table above is written by hand. The generated parts below show what the blueprint and the deployment files hold, so they are the check on it.

## 2. Deployment order and parameters

From DESIGN [§5.1](DESIGN.md#51-validators-and-deployment-order):

```text
1. registry   (parameter: seed UTxO)              → mints the registry auth NFT once, guards the registry UTxO
2. deposit    (parameter: registry policy ID)     → mints and burns tUSD-D, member banks only
3. title      (parameters: registry policy ID,    → mints titles, guards every title UTxO
               tUSD-D policy ID)
```

- Each parameter is the hash of the step before, so the order cannot change.
- Each validator is published once as a **reference script**, in an output at the `always_fail` address. Nothing can spend that output, so every later transaction can refer to the script and none has to carry it.
- `pnpm deploy:cardano` writes every hash, address and reference UTxO to `deployments/preprod.json`. The services read that file at start-up.
- The blueprint's `hash` is the script **before** its parameters are applied. A deployed hash or policy ID is never read from the blueprint, only from the deployment file.
- **Freeze.** A change to a validator changes its hash, and with it every address and policy ID that follows. The validators are frozen at the go/no-go gate and are to be tagged `validators-v1` when the `title` validator is deployed. That tag does not exist yet.

## 3. Deployed on Preprod

<!-- BEGIN GENERATED: deployed -->

From `deployments/preprod.json`: network `preprod` (network ID 0), built with Aiken 1.1.24 at trace level `silent`.

| Validator | Script hash (also the policy ID) | Address | Reference script UTxO | Parameters applied |
| --- | --- | --- | --- | --- |
| `always_fail` | `288fea77a0f674c6080aadd8ed3ca42cd5a920bf1f00c0d3e63306e4` | [`addr_test1wq5gl6nh5rm8f3sgp2ka3mfu5skdt2fqhu0spsxnucesdeqxrttf6`](https://preprod.cardanoscan.io/address/addr_test1wq5gl6nh5rm8f3sgp2ka3mfu5skdt2fqhu0spsxnucesdeqxrttf6) | — | none |
| `registry` | `baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd` | [`addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g`](https://preprod.cardanoscan.io/address/addr_test1wza2luyknsmtumslfqstu77s59aczrn4q6dre4g9pr909lgpaqd6g) | [`c75e3e4400a1e7d2638723791f68ff70bafc8d0dec661d2c2aec4427dbf3cdcb`](https://preprod.cardanoscan.io/transaction/c75e3e4400a1e7d2638723791f68ff70bafc8d0dec661d2c2aec4427dbf3cdcb) #0 | `seed` = [`4dc7c666758c13c9af07e572f90699192a133f1497ffb1fa78f217714cb5f74c`](https://preprod.cardanoscan.io/transaction/4dc7c666758c13c9af07e572f90699192a133f1497ffb1fa78f217714cb5f74c) #0 |
| `deposit` | `16820ae274e55ff75ec47c12e49d29c5310ba9a8b459ef59bc14141c` | — (minting policy only) | [`4d384983d7e4c2d785ce3aee0146afd4e92f14b362f4b76523f37ba35506d997`](https://preprod.cardanoscan.io/transaction/4d384983d7e4c2d785ce3aee0146afd4e92f14b362f4b76523f37ba35506d997) #0 | `registry_policy` = `baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd` |
| `title` | `2b15e40fe57ac1e9ac87de38f0f230e58bf91ae8c080a20eae07c47c` | [`addr_test1wq43teq0u4avr6dvsl0r3u8jxrjch7g6arqgpgsw4cruglq9lwskx`](https://preprod.cardanoscan.io/address/addr_test1wq43teq0u4avr6dvsl0r3u8jxrjch7g6arqgpgsw4cruglq9lwskx) | see the deployment file | see the deployment file |

| Token | Policy ID | Asset name | Note |
| --- | --- | --- | --- |
| Registry auth NFT | `baaff0969c36be6e1f4820be7bd0a17b810e75069a3cd50508caf2fd` | `7265676973747279` ("registry") | Minted once, in [`622fb3611c4e0bc11f34ec897984508ebae1646bce23af10ddd07a62e3637bc1`](https://preprod.cardanoscan.io/transaction/622fb3611c4e0bc11f34ec897984508ebae1646bce23af10ddd07a62e3637bc1) |
| tUSD-D | `16820ae274e55ff75ec47c12e49d29c5310ba9a8b459ef59bc14141c` | `745553442d44` ("tUSD-D") | Test token without value |

<!-- END GENERATED: deployed -->

The registry UTxO itself is not recorded: it changes with every update. It is found by the registry auth NFT.

## 4. Validators and their types

All validators are written in Aiken, target Plutus V3 and use inline datums only. Each has a fallback handler, `else`, that refuses every other use of the script.

<!-- BEGIN GENERATED: blueprint -->

From `contracts/cardano/plutus.json`: clearshade/cardano 0.1.0, Plutus V3, compiled by Aiken v1.1.24+bacbeb3.

### `always_fail`

Script hash in the blueprint, **before** parameters are applied: `288fea77a0f674c6080aadd8ed3ca42cd5a920bf1f00c0d3e63306e4`.

No parameters.

| Handler | Datum | Redeemer |
| --- | --- | --- |
| `spend` | `Data` | `Data` |
| `else` | — | — |

### `deposit`

Script hash in the blueprint, **before** parameters are applied: `9e9abbdfd60b5e983b90d33abac3de731eaa829a4c7c374e8a476326`. This is not the deployed hash: see the table of what is deployed.

| Parameter | Type |
| --- | --- |
| `registry_policy` | `PolicyId` |

| Handler | Datum | Redeemer |
| --- | --- | --- |
| `mint` | — | `Data` |
| `else` | — | — |

### `registry`

Script hash in the blueprint, **before** parameters are applied: `b503ecb9227c1296f1281fb97961944ab792eb26e44ad9d48ba6716c`. This is not the deployed hash: see the table of what is deployed.

| Parameter | Type |
| --- | --- |
| `seed` | `OutputReference` |

| Handler | Datum | Redeemer |
| --- | --- | --- |
| `mint` | — | `RegistryMint` |
| `spend` | `RegistryDatum` | `RegistryAction` |
| `else` | — | — |

### `title`

Script hash in the blueprint, **before** parameters are applied: `1e33d3152c3a2ac4b3c46d8da2609e7dacb0c93ce903ac96400472f7`. This is not the deployed hash: see the table of what is deployed.

| Parameter | Type |
| --- | --- |
| `registry_policy` | `PolicyId` |
| `deposit_policy` | `PolicyId` |

| Handler | Datum | Redeemer |
| --- | --- | --- |
| `mint` | — | `TitleMint` |
| `spend` | `TitleDatum` | `TitleAction` |
| `else` | — | — |

### Types

A constructor's index and the order of its fields are the on-chain data format.

#### `Option<Pledge>`

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Some` (0) | (field 0) | `Pledge` |  |
| `None` (1) | — | — |  |

#### `OutputReference`

An `OutputReference` is a unique reference to an output on-chain. The `output_index` corresponds to the position in the output list of the transaction (identified by its id) that produced that output

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `OutputReference` (0) | `transaction_id` | `ByteArray` |  |
|  | `output_index` | `Int` |  |

#### `Pledge`

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Pledge` (0) | `lender` | `VerificationKeyHash` | One-time key for this loan, not the bank's known key. |
|  | `claim_commitment` | `ByteArray` | Links to the Midnight claim; only the lender can open it. |
|  | `report_hash` | `ByteArray` | Hash of the AI report the lender relied on. |
|  | `enforceable_after` | `Int` | POSIX ms, rounded up to a whole week (one hour in demo mode); the lender may enforce after this. |

#### `RegistryAction`

Spend redeemer of the registry UTxO.

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Update` (0) | — | — |  |

#### `RegistryDatum`

The datum of the single registry UTxO, identified by the auth NFT (DESIGN §5.2).

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `RegistryDatum` (0) | `version` | `Int` |  |
|  | `carriers` | `Pairs<VerificationKeyHash, ByteArray>` | Carrier key -> carrier code (SCAC or registry code), used in the Midnight shipment key. |
|  | `banks` | `List<VerificationKeyHash>` |  |
|  | `admins` | `List<VerificationKeyHash>` |  |
|  | `threshold` | `Int` | Admin signatures needed to update. |

#### `RegistryMint`

Mint redeemer of the `registry` policy.

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Bootstrap` (0) | — | — |  |

#### `SaleTerms`

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `SaleTerms` (0) | `buyer` | `VerificationKeyHash` |  |
|  | `expires_at` | `Int` | POSIX ms. |
|  | `settlement` | `Settlement` |  |

#### `Settlement`

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `AtomicSwap` (0) | `price` | `Int` |  |
|  | `lender_amount` | `Int` |  |
| `BankConfirmed` (1) | `buyer_bank` | `VerificationKeyHash` |  |
|  | `terms_hash` | `ByteArray` |  |

#### `TitleAction`

Spend redeemer of a title UTxO.

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Transfer` (0) | `new_holder` | `VerificationKeyHash` |  |
| `Pledge` (1) | `pledge` | `Pledge` |  |
| `ReleasePledge` (2) | — | — |  |
| `Enforce` (3) | `new_holder` | `VerificationKeyHash` |  |
| `List` (4) | `terms` | `SaleTerms` |  |
| `CancelListing` (5) | — | — |  |
| `Buy` (6) | — | — |  |
| `ConfirmRelease` (7) | `payment_ref` | `ByteArray` |  |
| `Surrender` (8) | — | — |  |

#### `TitleDatum`

The datum of a title UTxO (DESIGN §5.4).

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `TitleDatum` (0) | `version` | `Int` | 1 |
|  | `carrier` | `VerificationKeyHash` | Issuing carrier, a registry member at mint time. |
|  | `bl_commitment` | `ByteArray` | blake2b_256("clearshade:bl" \|\| bl_salt \|\| normalise(bl_number)); anchors the Midnight key. |
|  | `doc_commitment` | `ByteArray` | blake2b_256(doc_salt \|\| sha256(bill of lading PDF)). |
|  | `holder` | `VerificationKeyHash` | Current holder (exporter, then importer). |
|  | `status` | `TitleStatus` |  |

#### `TitleMint`

Mint redeemer of the `title` policy.

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Issue` (0) | `seed` | `OutputReference` |  |
| `Retire` (1) | — | — |  |

#### `TitleStatus`

| Constructor (index) | Field | Type | Note |
| --- | --- | --- | --- |
| `Active` (0) | — | — |  |
| `Pledged` (1) | `pledge` | `Pledge` |  |
| `Listed` (2) | `pledge` | `Option<Pledge>` |  |
|  | `terms` | `SaleTerms` |  |

#### Plain types

| Type | On chain |
| --- | --- |
| `ByteArray` | bytes |
| `Data` | any Plutus data |
| `Int` | integer |
| `List<VerificationKeyHash>` | list of `VerificationKeyHash` |
| `Pairs<VerificationKeyHash, ByteArray>` | map from `VerificationKeyHash` to `ByteArray`, in the order given |
| `PolicyId` | bytes |
| `VerificationKeyHash` | bytes |

<!-- END GENERATED: blueprint -->

## 5. `registry`

One UTxO holds the list of approved carriers and banks, and the admins who may change it. An NFT that can be minted only once identifies it. Source: `contracts/cardano/validators/registry.ak` and `lib/clearshade/registry_rules.ak`. Design: DESIGN [§5.2](DESIGN.md#52-registry-validator).

| Handler | Rule |
| --- | --- |
| mint `Bootstrap` | The seed UTxO is spent; exactly one token with asset name `"registry"` is minted; it goes to the registry's own address with a valid datum |
| spend `Update` | At least `threshold` of the current admins sign; exactly one continuing output at the same address holding the auth NFT and only ADA; the new datum is valid; the auth NFT is never burned |

A datum is valid when `threshold ≥ 1`, `threshold ≤ length(admins)`, and no admin key, bank key, carrier key or carrier code appears twice.

- The signatures that count are those of the admins in the datum **being spent**, not of the new datum.
- The other validators find the registry by looking for the auth NFT in a reference input. A copy of the registry without the NFT is ignored.
- A carrier's code goes into the Midnight shipment key ([§10](#10-values-shared-between-the-chains)), so changing a carrier's code changes the key of every bill of that carrier.
- `pnpm registry:update` builds and sends an update. It checks the new datum with the same rules first, and adds two of its own: a key hash is 28 bytes, and a carrier code is 1 to 16 upper-case letters or digits.

## 6. `deposit` (tUSD-D)

A test token that stands in for a tokenised bank deposit in Mode B settlement. It has no value. Source: `contracts/cardano/validators/deposit.ak` and `lib/clearshade/deposit_rules.ak`. Design: DESIGN [§5.3](DESIGN.md#53-deposit-validator-tusd-d).

| Handler | Rule |
| --- | --- |
| mint, positive quantity | The registry is a reference input holding the auth NFT; at least one signer is a bank in that registry; only the asset name `tUSD-D` is minted |
| mint, negative quantity (burn) | Always allowed, with no signature and no registry: whoever holds tokens may burn them |

- A burn needs no registry, so a registry update can never trap tokens, and a lender can burn a repayment where it arrived, at its one-time address (DESIGN [§5.5](DESIGN.md#55-what-cardano-reveals)).
- One transaction may mint or burn under this policy, not both, and only the one asset name.

## 7. `title`

**Built and tested, not deployed.** The minting policy (`Issue` and `Retire`, with the mint-time invariant), the six invariants on every spend and all nine spend redeemers are built and tested. Source: `contracts/cardano/validators/title.ak` and `lib/clearshade/title_rules.ak`. The rules below are those of DESIGN [§5.4](DESIGN.md#54-title-validator). The datum and redeemer types are in [§4](#4-validators-and-their-types).

How the code reads three of the rules below:

- **Time bounds.** `List`, `Buy` and `ConfirmRelease` need a finite upper validity bound strictly before `expires_at`. `CancelListing` without a signature needs a finite lower bound strictly after it. At `expires_at` itself a listing can be neither bought nor cancelled by a stranger.
- **`Buy` payments.** A payment is one output whose payment credential is the party's key, whose inline datum is the output reference of the title being bought, and which holds at least the amount in tUSD-D (the `deposit` policy, asset name `tUSD-D`). A share split over several outputs does not count. The staking part of the address is not looked at.
- **`Surrender`.** The mint field must hold exactly this title's token at −1 and nothing else under the title policy, so one transaction surrenders one title.

**Token.** The policy ID is the `title` script hash. The asset name is `blake2b_256(cbor(seed))`, where `seed` is a UTxO reference spent in the minting transaction, so every name is unique. The quantity is always 1. There is no CIP-25 or CIP-68 metadata with trade data, because metadata is public. Every title lives at the title script's enterprise address.

**Datum.** `TitleDatum { version, carrier, bl_commitment, doc_commitment, holder, status }`. `status` is `Active`, `Pledged { pledge }` or `Listed { pledge: Option<Pledge>, terms: SaleTerms }`. A `Pledge` is `{ lender, claim_commitment, report_hash, enforceable_after }`. `SaleTerms` is `{ buyer, expires_at, settlement }`, and `settlement` is `AtomicSwap { price, lender_amount }` or `BankConfirmed { buyer_bank, terms_hash }`.

### State machine

```text
                             mint: Issue
                                  │
                                  ▼
                               Active ───────── Pledge ─────────────▶ Pledged
                              │      ▲ ◀──── ReleasePledge, Enforce ───  │      ▲
                         List │      │ CancelListing               List  │      │ CancelListing
                              ▼      │                                   ▼      │ (same pledge)
                       Listed, no pledge                         Listed, with pledge
                              │                                          │
                              └─────────── Buy or ConfirmRelease ────────┘
                                                    │
                                                    ▼
                                         Active, holder = buyer
                                                    │
                                     Surrender: token burned (holder and carrier sign)

   Transfer keeps a title Active with a new holder. Enforce moves a pledged title to a holder the lender chooses.
```

### Spend redeemers

| Redeemer | From | To | Must sign | Other checks |
| --- | --- | --- | --- | --- |
| `Transfer { new_holder }` | Active | Active, `holder = new_holder` | holder | `new_holder ≠ holder` |
| `Pledge { pledge }` | Active | Pledged with exactly this pledge | holder **and** `pledge.lender` | `lender ≠ holder`; commitment and hash are 32 bytes |
| `ReleasePledge` | Pledged | Active | `pledge.lender` | — |
| `Enforce { new_holder }` | Pledged | Active, `holder = new_holder` | `pledge.lender` only | The validity range has a finite lower bound at or after `enforceable_after` |
| `List { terms }` | Active or Pledged | Listed, pledge carried over unchanged | holder, **and** `pledge.lender` if pledged | `buyer ≠ holder`; the validity range has a finite upper bound before `expires_at`. AtomicSwap: `price > 0`, `0 ≤ lender_amount ≤ price`, `lender_amount = 0` when not pledged. BankConfirmed: `terms_hash` is 32 bytes and `buyer_bank` is a registry bank |
| `CancelListing` | Listed | Active if no pledge; Pledged with the **same** pledge otherwise | holder, **or** `pledge.lender`, **or** anyone once the validity range starts after `expires_at` | Holder and every other field unchanged |
| `Buy` (Mode B) | Listed with AtomicSwap | Active, `holder = buyer` | `buyer` | The validity range has a finite upper bound before `expires_at`. If `lender_amount > 0`, an output to the lender's key holds at least `lender_amount` tUSD-D. If `price − lender_amount > 0`, an output to the holder's key holds at least that much. Each payment output carries an inline datum equal to the spent title's output reference |
| `ConfirmRelease { payment_ref }` (Mode A) | Listed with BankConfirmed | Active, `holder = buyer` | `buyer_bank`, **the holder**, **and** `pledge.lender` if pledged | The validity range has a finite upper bound before `expires_at`; `buyer_bank` is still a registry bank; `payment_ref` is 32 bytes |
| `Surrender` | Active | Token burned | holder **and** `datum.carrier` | The mint field burns exactly this token |

### Mint redeemers

| Redeemer | Rule |
| --- | --- |
| `Issue { seed }` | `seed` is spent; exactly one token named `blake2b_256(cbor(seed))` is minted and nothing else under this policy; the signer is a carrier in the registry; exactly one output holds the token, at the title script's enterprise address, with only ADA besides it and an inline datum with `version = 1`, `status = Active`, `carrier = signer`, and 32-byte `bl_commitment` and `doc_commitment` |
| `Retire` | Every quantity under this policy is −1; the matching title input is spent with `Surrender` |

### Invariants on every spend except `Surrender`

1. **One title per transaction.** Exactly one input has the title script as its payment credential, whatever its staking part, and that input holds exactly one token under the title policy.
2. **Same place, same token.** Exactly one output goes to the title script, at exactly the input's address, holding the same title token and only ADA.
3. **ADA cannot be drained.** The continuing output keeps at least the input's ADA.
4. **Only permitted fields change.** `version`, `carrier`, `bl_commitment` and `doc_commitment` never change. `holder` and `status` change only as the redeemer table allows.
5. **No stray minting.** The transaction mints nothing under the title policy.
6. **Inline datum required** on the continuing output.

### Mint-time invariant

A new title can be minted only straight into the title contract, at its enterprise address. A carrier cannot mint into an ordinary wallet, where no lock would apply.

What Cardano shows of a title, and why each field is acceptable, is in DESIGN [§5.5](DESIGN.md#55-what-cardano-reveals).

## 8. Tests

`aiken check` runs every test below, and CI runs `aiken check`. The rules of a validator are pure functions in `lib/clearshade/<name>_rules.ak`, tested in `lib/clearshade/tests/`; the tests beside each validator check only that a handler calls its rules.

The threat numbers in the first table are this document's reading of DESIGN [§12.1](DESIGN.md#121-threats-and-mitigations). A dash means §12.1 lists no threat for that rule.

The named loophole tests are gathered in `contracts/cardano/lib/clearshade/tests/loopholes.ak`, and CI checks that each name exists exactly once. What each one changes in a valid transaction, the rule that was broken to check that it can fail, the signer matrix and the cost of each happy path are in [contracts/cardano/COVERAGE.md](../contracts/cardano/COVERAGE.md).

The property tests DESIGN §5.7 lists as a stretch goal are in `contracts/cardano/lib/clearshade/tests/properties.ak`, on `aiken-lang/fuzz` 3.0.0. `aiken check` runs each on 100 random samples; `contracts/cardano/check-properties.sh` runs them on more. They check that no accepted spend changes an immutable field, that a pledge disappears only through `ReleasePledge`, `Enforce`, `Buy` or `ConfirmRelease`, and that valid spends are accepted.

<!-- BEGIN GENERATED: tests -->

**Named loophole tests (DESIGN §5.7):** 22 of 22 are in the Aiken sources.

| Test | Rule it proves | Threat (§12.1) | State |
| --- | --- | --- | --- |
| `mint_into_wallet_fails` | Mint-time invariant: a title is minted only into the title script | T1 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `mint_to_staked_address_fails` | Mint-time invariant: only the enterprise address, with no staking part | T1, T6 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `transfer_cannot_clear_pledge` | Invariant 4: only permitted fields change | T2 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `cancel_restores_pledge` | `CancelListing` returns to Pledged with the same pledge | T3 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `fake_registry_ignored` | The registry is found only by its auth NFT | T4 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `one_payment_two_titles_fails` | Invariant 1: one title per transaction | T5 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `two_titles_different_stake_parts_fails` | Invariant 1: title inputs are counted by payment credential | T5, T6 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `spend_forged_utxo_fails` | Invariant 1: the input holds exactly one token under the title policy | T6 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `junk_token_in_output_fails` | Invariant 2: the output holds the title token and only ADA | T6 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `redirect_to_other_address_fails` | Invariant 2: the output is at exactly the input's address | T6 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `surrender_while_pledged_fails` | `Surrender` is allowed from Active only | T2 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `buy_after_expiry_fails` | `Buy`: the validity range ends before `expires_at` | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `buy_without_upper_bound_fails` | `Buy`: the validity range has a finite upper bound | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `underpay_lender_fails` | `Buy`: the lender's output holds at least `lender_amount` | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `buy_unpledged_pays_holder_only` | `Buy`: with no pledge, the whole price goes to the holder | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `buy_lender_amount_equals_price` | `Buy`: no holder output is needed when the lender takes the whole price | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `confirm_release_without_holder_fails` | `ConfirmRelease`: the holder must sign | T13 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `enforce_before_maturity_fails` | `Enforce`: the validity range starts at or after `enforceable_after` | T22 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `enforce_by_holder_fails` | `Enforce`: only the lender signs | T22 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `lender_cancels_listing` | `CancelListing`: the lender may cancel | T22 | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `stranger_cancels_before_expiry_fails` | `CancelListing`: before expiry, only the holder or the lender | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |
| `anyone_cancels_after_expiry` | `CancelListing`: anyone, once the listing has expired | — | Written: `contracts/cardano/lib/clearshade/tests/loopholes.ak` |

**Every test in the Aiken sources:** 429. `aiken check` runs them all.

| File | Tests | Names |
| --- | --- | --- |
| `contracts/cardano/lib/clearshade/golden.ak` | 26 | `golden_registry_datum_bytes`, `golden_title_active_bytes`, `golden_title_pledged_bytes`, `golden_title_listed_swap_unpledged_bytes`, `golden_title_listed_swap_pledged_bytes`, `golden_title_listed_bank_confirmed_bytes`, `golden_action_transfer_bytes`, `golden_action_pledge_bytes`, `golden_action_release_pledge_bytes`, `golden_action_enforce_bytes`, `golden_action_list_bytes`, `golden_action_cancel_listing_bytes`, `golden_action_buy_bytes`, `golden_action_confirm_release_bytes`, `golden_action_surrender_bytes`, `golden_mint_issue_bytes`, `golden_mint_retire_bytes`, `golden_registry_bootstrap_bytes`, `golden_registry_update_bytes`, `golden_seed_bytes`, `golden_title_asset_name_bytes`, `golden_data_integers_bytes`, `golden_data_integer_wide_bytes`, `golden_data_byte_strings_bytes`, `golden_data_constructors_bytes`, `golden_data_maps_and_lists_bytes` |
| `contracts/cardano/lib/clearshade/testkit.ak` | 17 | `baseline_issue_ok`, `baseline_retire_ok`, `baseline_transfer_ok`, `baseline_pledge_ok`, `baseline_release_pledge_ok`, `baseline_enforce_ok`, `baseline_list_swap_pledged_ok`, `baseline_list_swap_unpledged_ok`, `baseline_list_bank_pledged_ok`, `baseline_list_bank_unpledged_ok`, `baseline_cancel_pledged_ok`, `baseline_cancel_unpledged_ok`, `baseline_buy_pledged_ok`, `baseline_buy_unpledged_ok`, `baseline_confirm_release_pledged_ok`, `baseline_confirm_release_unpledged_ok`, `baseline_surrender_ok` |
| `contracts/cardano/lib/clearshade/tests/deposit.ak` | 17 | `mint_by_registry_bank_ok`, `mint_by_any_listed_bank_among_other_signers_ok`, `mint_without_registry_reference_fails`, `mint_with_fake_registry_fails`, `mint_fake_registry_beside_real_ignored`, `mint_by_carrier_fails`, `mint_by_admin_only_fails`, `mint_unsigned_fails`, `mint_wrong_asset_name_fails`, `mint_two_asset_names_fails`, `mint_nothing_under_policy_fails`, `mint_beside_other_policy_ok`, `burn_without_signer_ok`, `burn_without_registry_ok`, `burn_wrong_asset_name_fails`, `burn_two_asset_names_fails`, `burn_in_place_at_one_time_address_ok` |
| `contracts/cardano/lib/clearshade/tests/loopholes.ak` | 24 | `mint_into_wallet_fails`, `mint_to_staked_address_fails`, `transfer_cannot_clear_pledge`, `surrender_while_pledged_fails`, `cancel_restores_pledge`, `fake_registry_ignored`, `fake_registry_alone_fails`, `one_payment_two_titles_fails`, `one_payment_tagged_for_another_title_fails`, `two_titles_different_stake_parts_fails`, `spend_forged_utxo_fails`, `junk_token_in_output_fails`, `redirect_to_other_address_fails`, `buy_after_expiry_fails`, `buy_without_upper_bound_fails`, `underpay_lender_fails`, `buy_unpledged_pays_holder_only`, `buy_lender_amount_equals_price`, `confirm_release_without_holder_fails`, `enforce_before_maturity_fails`, `enforce_by_holder_fails`, `lender_cancels_listing`, `stranger_cancels_before_expiry_fails`, `anyone_cancels_after_expiry` |
| `contracts/cardano/lib/clearshade/tests/properties.ak` | 9 | `prop_immutable_fields_never_change`, `prop_pledge_cleared_only_by_allowed_redeemers`, `prop_valid_baselines_accepted`, `prop_output_tampering_rejected`, `prop_missing_signer_rejected`, `prop_immutable_cases_change_an_immutable_field`, `prop_immutable_cases_are_otherwise_valid`, `prop_pledge_cases_drop_or_replace_the_pledge`, `prop_scenario_matches_its_case` |
| `contracts/cardano/lib/clearshade/tests/registry.ak` | 31 | `datum_valid_accepts_demo_datum`, `datum_valid_accepts_single_admin`, `bootstrap_ok`, `bootstrap_without_seed_fails`, `bootstrap_two_tokens_fails`, `bootstrap_wrong_asset_name_fails`, `bootstrap_extra_asset_name_fails`, `bootstrap_to_wallet_fails`, `bootstrap_to_staked_script_address_fails`, `bootstrap_junk_token_in_output_fails`, `bootstrap_datum_hash_not_inline_fails`, `bootstrap_threshold_zero_fails`, `bootstrap_threshold_above_admins_fails`, `bootstrap_duplicate_admin_fails`, `bootstrap_duplicate_bank_fails`, `bootstrap_duplicate_carrier_key_fails`, `bootstrap_duplicate_carrier_code_fails`, `update_two_of_three_ok`, `update_three_of_three_ok`, `update_one_of_three_fails`, `update_non_admin_signers_not_counted_fails`, `update_uses_current_threshold_fails`, `update_no_continuing_output_fails`, `update_two_continuing_outputs_fails`, `update_moves_to_other_address_fails`, `update_nft_sent_to_wallet_fails`, `update_junk_token_fails`, `update_invalid_new_datum_fails`, `update_burns_nft_fails`, `update_spend_without_nft_fails`, `fake_registry_ignored_by_lookup` |
| `contracts/cardano/lib/clearshade/tests/signers.ak` | 32 | `issue_ok`, `issue_without_carrier_fails`, `transfer_ok`, `transfer_without_holder_fails`, `pledge_ok`, `pledge_without_holder_fails`, `pledge_without_lender_fails`, `release_pledge_ok`, `release_pledge_without_lender_fails`, `enforce_ok`, `enforce_without_lender_fails`, `list_unpledged_ok`, `list_unpledged_without_holder_fails`, `list_pledged_ok`, `list_pledged_without_holder_fails`, `list_pledged_without_lender_fails`, `cancel_listing_by_holder_ok`, `cancel_listing_by_lender_ok`, `cancel_listing_after_expiry_ok`, `cancel_listing_without_holder_lender_or_expiry_fails`, `buy_ok`, `buy_without_buyer_fails`, `confirm_release_unpledged_ok`, `confirm_release_unpledged_without_buyer_bank_fails`, `confirm_release_unpledged_without_holder_fails`, `confirm_release_pledged_ok`, `confirm_release_pledged_without_buyer_bank_fails`, `confirm_release_pledged_without_holder_fails`, `confirm_release_pledged_without_lender_fails`, `surrender_ok`, `surrender_without_holder_fails`, `surrender_without_carrier_fails` |
| `contracts/cardano/lib/clearshade/tests/title_mint.ak` | 46 | `seed_cbor_has_no_transaction_id_wrapper`, `title_asset_name_matches_known_vector`, `title_asset_name_differs_per_output_index`, `issue_any_holder_ok`, `issue_title_output_last_ok`, `issue_beside_other_policy_mint_ok`, `issue_real_registry_beside_copy_ok`, `mint_to_script_staked_address_fails`, `mint_to_other_script_fails`, `issue_by_non_carrier_fails`, `issue_by_registry_bank_fails`, `issue_carrier_not_signing_fails`, `issue_unsigned_fails`, `issue_datum_names_other_carrier_fails`, `issue_without_registry_fails`, `issue_registry_as_input_only_fails`, `issue_second_token_fails`, `issue_second_token_to_wallet_fails`, `issue_two_title_outputs_fails`, `issue_token_in_two_outputs_fails`, `issue_second_name_in_title_output_fails`, `issue_wrong_asset_name_fails`, `issue_mint_field_has_other_name_fails`, `issue_mint_field_quantity_two_fails`, `issue_nothing_minted_fails`, `issue_token_in_no_output_fails`, `issue_seed_not_spent_fails`, `issue_seed_only_referenced_fails`, `issue_seed_other_index_spent_fails`, `issue_junk_token_in_output_fails`, `issue_datum_hash_not_inline_fails`, `issue_no_datum_fails`, `issue_datum_of_other_type_fails`, `issue_version_not_1_fails`, `issue_status_not_active_fails`, `issue_short_bl_commitment_fails`, `issue_short_doc_commitment_fails`, `retire_ok`, `retire_two_titles_ok`, `retire_quantity_minus_two_fails`, `retire_positive_quantity_fails`, `retire_redeemer_on_issue_fails`, `retire_burn_beside_mint_fails`, `retire_nothing_under_policy_fails`, `issue_redeemer_on_retire_fails`, `testkit_fee_sponsor_is_a_separate_key` |
| `contracts/cardano/lib/clearshade/tests/title_sale.ak` | 109 | `list_from_active_ok`, `list_from_pledged_ok`, `list_bank_confirmed_ok`, `list_swap_without_registry_ok`, `list_lender_amount_bounds_ok`, `list_up_to_expiry_ok`, `list_without_holder_fails`, `list_to_holder_fails`, `list_without_upper_bound_fails`, `list_after_expiry_fails`, `list_zero_price_fails`, `list_negative_lender_amount_fails`, `list_lender_amount_above_price_fails`, `list_unpledged_with_lender_amount_fails`, `list_drops_pledge_fails`, `list_changes_pledge_fails`, `list_adds_pledge_fails`, `list_bank_not_in_registry_fails`, `list_bank_without_registry_fails`, `list_bank_only_in_registry_copy_fails`, `list_bank_in_copy_beside_real_registry_fails`, `list_short_terms_hash_fails`, `list_from_listed_fails`, `list_from_listed_pledged_fails`, `list_output_terms_differ_from_redeemer_fails`, `list_changes_holder_fails`, `list_output_not_listed_fails`, `cancel_by_holder_ok`, `cancel_after_exclusive_expiry_bound_ok`, `cancel_without_lower_bound_fails`, `cancel_by_buyer_or_other_bank_fails`, `cancel_unpledged_by_lender_key_fails`, `cancel_drops_pledge_fails`, `cancel_changes_pledge_fails`, `cancel_changes_holder_fails`, `cancel_adds_pledge_fails`, `cancel_output_still_listed_fails`, `cancel_on_active_fails`, `cancel_on_pledged_fails`, `buy_ok_pledged`, `buy_signed_by_buyer_alone_ok`, `buy_pledged_with_zero_lender_amount_ok`, `buy_overpaying_or_reordered_ok`, `buy_payment_at_staked_key_address_ok`, `buy_up_to_expiry_ok`, `underpay_holder_fails`, `buy_without_lender_payment_fails`, `buy_without_holder_payment_fails`, `buy_payments_swapped_fails`, `buy_payment_split_across_outputs_fails`, `buy_payment_without_out_ref_datum_fails`, `buy_payment_with_other_out_ref_fails`, `buy_paid_in_other_token_fails`, `buy_payment_to_other_key_fails`, `buy_payment_to_script_fails`, `buy_bank_confirmed_listing_fails`, `buy_on_active_fails`, `buy_on_pledged_fails`, `buy_wrong_new_holder_fails`, `buy_output_not_active_fails`, `confirm_release_without_buyer_signature_ok`, `confirm_release_without_buyer_bank_fails`, `confirm_release_without_lender_fails`, `confirm_release_bank_removed_from_registry_fails`, `confirm_release_without_registry_fails`, `confirm_release_registry_copy_only_fails`, `confirm_release_after_expiry_fails`, `confirm_release_without_upper_bound_fails`, `confirm_release_short_payment_ref_fails`, `confirm_release_on_atomic_swap_fails`, `confirm_release_on_active_fails`, `confirm_release_wrong_new_holder_fails`, `confirm_release_output_not_active_fails`, `surrender_beside_other_policy_burn_ok`, `surrender_while_listed_fails`, `surrender_without_burn_fails`, `surrender_burns_other_token_fails`, `surrender_two_titles_fails`, `surrender_with_other_title_mint_fails`, `surrender_wrong_quantity_fails`, `surrender_forged_utxo_fails`, `surrender_input_with_two_tokens_fails`, `surrender_own_ref_not_among_inputs_fails`, `transfer_beside_surrender_fails`, `surrender_beside_transfer_is_refused_by_the_transfer`, `list_second_title_input_fails`, `list_output_at_staked_address_fails`, `list_ada_drained_fails`, `list_mint_during_spend_fails`, `list_output_datum_hash_fails`, `cancel_second_title_input_fails`, `cancel_output_at_staked_address_fails`, `cancel_ada_drained_fails`, `cancel_mint_during_spend_fails`, `cancel_output_datum_hash_fails`, `buy_second_title_input_fails`, `buy_output_at_staked_address_fails`, `buy_ada_drained_fails`, `buy_mint_during_spend_fails`, `buy_output_datum_hash_fails`, `buy_title_to_wallet_fails`, `confirm_release_second_title_input_fails`, `confirm_release_output_at_staked_address_fails`, `confirm_release_ada_drained_fails`, `confirm_release_mint_during_spend_fails`, `confirm_release_output_datum_hash_fails`, `sale_baselines_ok`, `sale_fixtures_are_consistent`, `with_own_output_keeps_the_out_ref` |
| `contracts/cardano/lib/clearshade/tests/title_spend.ak` | 75 | `baselines_ok`, `baselines_are_sponsored_and_time_bounded`, `transfer_to_any_other_key_ok`, `transfer_to_same_holder_fails`, `transfer_from_listed_fails`, `transfer_output_holder_differs_from_redeemer_fails`, `transfer_cannot_change_status`, `pledge_any_enforceable_after_ok`, `pledge_unsigned_fails`, `pledge_lender_is_holder_fails`, `pledge_short_claim_commitment_fails`, `pledge_short_report_hash_fails`, `pledge_output_differs_from_redeemer_fails`, `pledge_output_not_pledged_fails`, `pledge_changes_holder_fails`, `pledge_already_pledged_fails`, `pledge_from_listed_fails`, `release_pledge_changes_holder_fails`, `release_pledge_output_not_active_fails`, `release_pledge_on_active_fails`, `release_pledge_on_listed_fails`, `enforce_baseline_is_at_maturity_by_lender_alone`, `enforce_long_after_maturity_ok`, `enforce_to_current_holder_ok`, `enforce_exclusive_bound_before_maturity_fails`, `enforce_without_lower_bound_fails`, `enforce_with_holder_before_maturity_fails`, `enforce_output_holder_differs_from_redeemer_fails`, `enforce_output_still_pledged_fails`, `enforce_on_active_fails`, `enforce_on_listed_fails`, `second_title_input_fails`, `second_title_input_and_output_fails`, `second_input_without_token_fails`, `input_with_other_policy_token_fails`, `input_with_two_title_names_fails`, `input_with_two_units_fails`, `own_ref_not_among_inputs_fails`, `no_continuing_output_fails`, `title_output_missing_fails`, `two_continuing_outputs_fails`, `second_output_with_stake_part_fails`, `output_at_other_script_fails`, `staked_input_to_enterprise_address_fails`, `staked_input_continues_at_same_address_ok`, `output_with_other_title_token_fails`, `output_without_token_fails`, `ada_drained_fails`, `ada_increase_ok`, `version_change_fails`, `carrier_change_fails`, `bl_commitment_change_fails`, `doc_commitment_change_fails`, `mint_during_spend_fails`, `burn_during_spend_fails`, `mint_other_policy_during_spend_ok`, `output_datum_hash_fails`, `output_without_datum_fails`, `output_datum_of_other_type_fails`, `pledge_second_title_input_fails`, `pledge_output_at_staked_address_fails`, `pledge_ada_drained_fails`, `pledge_mint_during_spend_fails`, `pledge_output_datum_hash_fails`, `release_pledge_second_title_input_fails`, `release_pledge_output_at_staked_address_fails`, `release_pledge_ada_drained_fails`, `release_pledge_mint_during_spend_fails`, `release_pledge_output_datum_hash_fails`, `enforce_second_title_input_fails`, `enforce_output_at_staked_address_fails`, `enforce_ada_drained_fails`, `enforce_mint_during_spend_fails`, `enforce_output_datum_hash_fails`, `fixtures_have_expected_statuses` |
| `contracts/cardano/lib/clearshade/tests/utils.ak` | 26 | `find_registry_returns_nft_datum`, `find_registry_ignores_copy_without_nft`, `find_registry_fails_without_reference`, `find_registry_fails_with_two_nft_inputs`, `signed_by_accepts_signer`, `signed_by_rejects_non_signer`, `valid_before_inclusive_bound`, `valid_before_exclusive_bound`, `valid_before_rejects_positive_infinity`, `valid_from_at_exact_time`, `valid_from_rejects_negative_infinity`, `starts_after_is_strict`, `starts_after_rejects_negative_infinity`, `ada_plus_token_ok`, `ada_plus_token_rejects_junk_token`, `ada_plus_token_rejects_quantity_two`, `ada_plus_token_rejects_ada_only`, `enterprise_address_has_no_stake_part`, `pays_to_key_ignores_stake_part`, `has_script_credential_checks_payment_part`, `is_hash32_accepts_32_bytes`, `is_hash32_rejects_key_hash`, `all_unique_accepts_distinct`, `all_unique_detects_duplicate`, `fixture_key_hashes_are_28_bytes`, `fixture_hashes_are_32_bytes_and_distinct` |
| `contracts/cardano/validators/always_fail.ak` | 1 | `always_fail_refuses_any_spend` |
| `contracts/cardano/validators/deposit.ak` | 2 | `deposit_mint_rejects_empty_transaction`, `deposit_burn_through_handler_ok` |
| `contracts/cardano/validators/registry.ak` | 2 | `registry_spend_without_datum_fails`, `registry_mint_rejects_empty_transaction` |
| `contracts/cardano/validators/title.ak` | 12 | `title_issue_through_handler_ok`, `title_retire_through_handler_ok`, `title_mint_rejects_empty_transaction`, `title_mint_uses_first_parameter_as_registry`, `title_transfer_through_handler_ok`, `title_spend_refusal_through_handler`, `title_spend_without_datum_fails`, `title_spend_uses_given_out_ref`, `title_buy_through_handler_ok`, `title_confirm_release_through_handler_ok`, `title_surrender_through_handler_ok`, `title_spend_parameter_order_matters` |

<!-- END GENERATED: tests -->

The TypeScript codecs in `packages/cardano` are held to Aiken's bytes by the golden tests DESIGN §5.7 plans. `contracts/cardano/lib/clearshade/golden.ak` fixes the CBOR of every datum and redeemer as a constant, and each `golden_*_bytes` test above checks that `cbor.serialise` gives exactly those bytes. `packages/cardano/test/golden.test.ts` reads the same constants from that file and checks that the TypeScript codecs encode the same value to the same bytes and decode the bytes back to it. It fails if a constant has no TypeScript fixture, a fixture has no constant, or a constant has no Aiken test. The registry codec is also tested against the Preprod registry datum in `packages/cardano/test/registry-codec.test.ts`. The constants cover `RegistryDatum`, `TitleDatum` in each status, the nine `TitleAction` redeemers, `Issue` and `Retire`, `Bootstrap`, `Update`, the seed `OutputReference`, the title asset name, and the encoding rules (integers beyond 64 bits, bytes longer than 64, constructor tags 121 to 127, 1280 to 1400 and 102).

## 9. Midnight: `financing_registry`

**Built in part, not deployed.** One Compact contract, to be deployed to Midnight Preview. This section states the design from DESIGN [§6](DESIGN.md#6-midnight-on-chain-design) and says what of it exists.

| What | Where |
| --- | --- |
| Source | `contracts/midnight/financing_registry.compact` (Compact language 0.29, toolchain 0.37.0) |
| Compiled output | `contracts/midnight/managed/financing_registry/`: the contract module, the circuit files and the verifier keys, committed. The prover keys (90 MB) are not committed; `pnpm --filter @clearshade/financing-registry compact` writes them again, and the committed manifest holds their SHA-256 |
| Witnesses, constants, error codes | `contracts/midnight/src/` (`witnesses.ts`, `constants.ts`, `errors.ts`) |
| Simulator tests | `contracts/midnight/src/test/`, run with `pnpm --filter @clearshade/financing-registry test`. They need no compiler, node or proof server |
| TypeScript client and claims reader | `packages/midnight` (#29): `@clearshade/midnight` reads claims from the indexer with no wallet and no secret; `@clearshade/midnight/registry` calls the five circuits |
| Deployment and smoke run | `pnpm deploy:midnight --network undeployed\|preview`, then `pnpm midnight:smoke` with the same network ([SETUP.md §8](SETUP.md#8-the-financing-registry-on-the-local-midnight-network-12)). The Preview deployment itself has not been made yet |
| The auditor's check | `pnpm audit:claim --network preview --key <hex>`: which member registered a claim, from the consortium's audit tags (`scripts/src/lib/audit-claim.ts`). The tags and the party-to-index map are in `.keys/consortium/`, never in git |

<!-- BEGIN GENERATED: midnight-deployed -->

From `deployments/midnight-preview.json`:

| Field | Value |
| --- | --- |
| `network` | `preview` |
| `contractAddress` | `1f0606c026e230df537736b2e6d5c9b6bdcf3bea888313a038946c2f39d3629c` |
| `deployTx` | `00091e630731c2fc1e70f92bb091daa7469835ddb6f689fef61039680d8642e62d` |
| `deployBlock` | `495983` |
| `deployedAt` | `2026-12-11T13:43:24.508Z` |
| `toolchain` | `0.37.0` |
| `languageVersion` | `0.29.0` |
| `blockTimeUnit` | `seconds` |
| `maxClaimLife` | `31536000` |
| `memberCount` | `3` |

<!-- END GENERATED: midnight-deployed -->

### Public ledger state

| Field | Type | Meaning |
| --- | --- | --- |
| `admin_commitment` | `Bytes<32>`, sealed | `persistentHash([pad(32, "clearshade:admin"), admin_secret])` |
| `max_claim_life` | `Uint<64>`, sealed | The longest a claim may live after registration: 365 days, in block-time units |
| `members` | `MerkleTree<10, Bytes<32>>` | One leaf per member bank: `persistentHash([pad(32, "clearshade:member"), audit_tag])`. Up to 1,024 members |
| `claims` | `Map<Bytes<32>, Claim>` | One claim per financed shipment, keyed by the shipment key |

A sealed field is set once in the constructor and never changes. `audit_tag = persistentHash([pad(32, "clearshade:audit"), member_secret])` is derived in the circuit and is never published.

```text
struct Claim {
  owner_commitment : Bytes<32>   -- persistentHash([pad(32, "clearshade:owner"), claim_secret])
  audit_commitment : Bytes<32>   -- persistentHash([pad(32, "clearshade:claim-audit"), audit_tag, key])
  registered_at    : Uint<64>    -- block time at registration
  expires_at       : Uint<64>    -- rounded up to a whole week; never later than registered_at + max_claim_life
}
```

### Domain tags

| Tag | Used in |
| --- | --- |
| `clearshade:admin` | `admin_commitment` |
| `clearshade:member` | A member's leaf |
| `clearshade:audit` | A member's audit tag |
| `clearshade:owner` | A claim's `owner_commitment` |
| `clearshade:claim-audit` | A claim's `audit_commitment` |

### Circuits

| Circuit | Who calls | Proves and does |
| --- | --- | --- |
| `registerClaim(key, registered_at, expires_at)` | Lending bank | The caller is a member; `registered_at` is within one hour of the block time; no live claim exists for `key`; `expires_at` is in the future and no later than `registered_at + max_claim_life`. Stores the claim. Check and insert happen in one transaction |
| `renewClaim(key, new_expires_at)` | Lending bank | The caller knows the claim secret; the claim has not expired; the new expiry is later than the current one and within the lifetime cap |
| `releaseClaim(key)` | Lending bank | The caller knows the claim secret; removes the claim |
| `addMember(leaf)` / `removeMember(index)` | Consortium | The caller knows the admin secret; inserts the leaf, or overwrites the leaf at `index` with zero |

Checking whether a shipment is financed needs no transaction: a bank node computes the key and reads `claims` from the Midnight indexer.

`renewClaim` and `releaseClaim` ask for the claim secret only, not for membership, so a bank that has been removed can still renew and release what it registered; what it cannot do is register a new claim. A claim that has expired cannot be renewed: its key is free, and taking it again is a `registerClaim`.

`removeMember(index)` writes the zero leaf over the leaf at `index` (`members.insertIndex(default<Bytes<32>>, index)`: the value first, then the index, as the 0.37.0 compiler accepts it). The place is not handed out again, and the tree keeps no old root, so a proof built before any membership change fails and the caller builds it again with a fresh path. A circuit cannot read the tree's first free index, so the contract cannot tell an index that holds a member from one that never did: an index beyond the last member uses up the places before it. The client in `packages/midnight` therefore asks for the member's leaf as well as its index, and refuses before any transaction unless the ledger shows that leaf at that index.

### What a call makes public

Read from the public part of each call in the simulator tests (`register_reveals_no_member_identity`):

| Call | Public | Private (goes to the bank's own proof server only) |
| --- | --- | --- |
| `registerClaim` | The shipment key, `registered_at`, `expires_at`, the member tree's root, `owner_commitment`, `audit_commitment`, and whether a claim was already stored under the key | The member secret, the audit tag, the member's leaf, the Merkle path, the claim secret |
| `renewClaim` | The shipment key, the new `expires_at` and the claim that was stored under it | The claim secret |
| `releaseClaim` | The shipment key and the claim that was stored under it | The claim secret |
| `addMember` | The new leaf and the admin commitment it is checked against | The admin secret |
| `removeMember` | The index and the admin commitment it is checked against | The admin secret |

Two members registering the same key at the same time with the same claim secret produce the same public data except for `audit_commitment`, and that value can be recomputed only with the member's audit tag, which the member and the consortium auditor hold. An observer therefore learns that some member financed the shipment behind a key, when, and until when; not which member. The contract does not hide who paid the transaction fee: that is a wallet question, open in DESIGN [§17](DESIGN.md#17-open-items-to-verify).

### Witnesses

| Witness | Provides |
| --- | --- |
| `memberSecret()` | The bank's 32-byte member secret |
| `memberPath(leaf)` | The Merkle path to the bank's leaf, from the latest ledger state |
| `claimSecret(key)` | A fresh random secret for each claim, kept in the bank node |
| `adminSecret()` | The admin secret, only in the consortium's admin tooling |

No witness value is published. The secrets stay in the bank node or the admin tooling and are never sent to the platform or the web app.

### Settled, and still to confirm

- **The unit of block time is seconds.** `blockTimeLt` and `blockTimeGte` compare whole seconds since the Unix epoch, so `max_claim_life` is `31536000` and the one-hour window is `3600`. The evidence is in DESIGN [§17](DESIGN.md#17-open-items-to-verify). The Midnight indexer reports block times in milliseconds; `toBlockTime` converts them.
- **Still to confirm: the same check against a node.** The smoke script repeats it on the local network. It has not been run yet.
- **Still to confirm: the contract address on Preview**, which the generated part above shows once the contract is deployed (#27).
- **The compiled output is that of all five circuits** (#27). Adding `renewClaim` and `removeMember` left the circuit files and verifier keys of the other three byte for byte as they were. The output committed at the Preview deployment is frozen, because recompiling can change the verifier keys the bank nodes must match.

## 10. Values shared between the chains

These are computed off chain and appear on one chain or the other as 32 bytes. They are implemented once, in `packages/shared`, and frozen by `packages/shared/test-vectors/v1.json`. `‖` is concatenation; strings are UTF-8; every salt, nonce and key is exactly 32 bytes.

| Value | Formula | Function | Where it appears |
| --- | --- | --- | --- |
| Shipment key | `HMAC-SHA-256(pepper, "clearshade:shipment:v1" ‖ carrier_code ‖ 0x00 ‖ normalise(bl_number))` | `shipmentKey` | Midnight: the key of `claims`. Never on Cardano |
| `bl_commitment` | `blake2b_256("clearshade:bl" ‖ bl_salt ‖ normalise(bl_number))` | `blCommitment` | Cardano: the title datum |
| `doc_commitment` | `blake2b_256(doc_salt ‖ sha256(pdf))` | `docCommitment` | Cardano: the title datum |
| `claim_commitment` | `blake2b_256("clearshade:claim" ‖ key ‖ nonce)` | `claimCommitment` | Cardano: the pledge. Only the lender can open it |
| `terms_hash` | `blake2b_256(terms_salt ‖ canonical_json(terms))` | `termsHash` | Cardano: a Mode A listing |

- The pepper is a 32-byte secret shared only by member banks. It never enters a proof and never reaches the platform.
- `normalise(bl_number)` is `normaliseBlNumber`; its rule is in DESIGN [§6.1](DESIGN.md#61-the-shipment-key). It is applied inside `shipmentKey` and `blCommitment`, so a caller cannot skip it.
- The two salts differ on purpose. The document salt travels in the QR code on the bill, so anyone holding the PDF can check it. The bill-number salt goes only to the banks the exporter approaches.
- The terms of a Mode A sale, and the canonical JSON they are hashed in, are in DESIGN [§5.4](DESIGN.md#54-title-validator).
- What each chain reveals is in DESIGN [§5.5](DESIGN.md#55-what-cardano-reveals) and in the README.
