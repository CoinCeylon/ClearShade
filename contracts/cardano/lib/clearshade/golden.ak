//// Golden CBOR bytes (#24): the on-chain form of every datum and redeemer, fixed as constants.
////
//// Each `golden_<name>` constant is asserted twice. Here, `golden_<name>_bytes` checks that
//// `cbor.serialise` (the ledger's `serialiseData`) gives exactly these bytes for the Aiken value.
//// In `packages/cardano/test/golden.test.ts`, the TypeScript codecs must encode the same value
//// to the same bytes and decode the bytes back to it. That test reads this file, so the constants
//// are written once and neither side can change without the other failing.
////
//// Keep the form `const golden_<name>: ByteArray = #"<hex>"` and one `golden_<name>_bytes` test
//// per constant: the TypeScript test finds them by that pattern and fails if either is missing.
//// To add a fixture, trace `bytearray.to_hex(cbor.serialise(value))` in a test, run
//// `aiken check -m "clearshade/golden.{..}"`, and paste what Aiken prints.
////
//// The `golden_data_*` constants are not ClearShade types. They pin the encoding rules that the
//// fixtures above do not reach: integers at every width and beyond 64 bits, byte strings longer
//// than 64 bytes, constructor tags 121-127, 1280-1400 and 102, maps, and empty lists.

use aiken/builtin
use aiken/cbor
use aiken/crypto
use aiken/math
use aiken/primitive/bytearray
use clearshade/fixtures
use clearshade/redeemers.{
  Bootstrap, Buy, CancelListing, ConfirmRelease, Enforce, Issue, List, Pledge,
  RegistryAction, RegistryMint, ReleasePledge, Retire, Surrender, TitleAction,
  TitleMint, Transfer, Update,
}

// --- Redeemer values (the datums and the seed are in `clearshade/fixtures`) ------

pub const action_transfer: TitleAction =
  Transfer { new_holder: fixtures.importer }

pub const action_pledge: TitleAction = Pledge { pledge: fixtures.pledge }

pub const action_release_pledge: TitleAction = ReleasePledge

pub const action_enforce: TitleAction = Enforce { new_holder: fixtures.lender }

pub const action_list: TitleAction = List { terms: fixtures.atomic_swap_terms }

pub const action_cancel_listing: TitleAction = CancelListing

pub const action_buy: TitleAction = Buy

pub const action_confirm_release: TitleAction =
  ConfirmRelease { payment_ref: fixtures.payment_ref }

pub const action_surrender: TitleAction = Surrender

pub const mint_issue: TitleMint = Issue { seed: fixtures.seed }

pub const mint_retire: TitleMint = Retire

pub const registry_bootstrap: RegistryMint = Bootstrap

pub const registry_update: RegistryAction = Update

// --- Datums ----------------------------------------------------------------------

const golden_registry_datum: ByteArray =
  #"d8799f01a1581cca0000000000000000000000000000000000000000000000000000014444454d4f9f581c1d000000000000000000000000000000000000000000000000000004581cbc000000000000000000000000000000000000000000000000000005ff9f581cad000000000000000000000000000000000000000000000000000011581cad000000000000000000000000000000000000000000000000000012581cad000000000000000000000000000000000000000000000000000013ff02ff"

test golden_registry_datum_bytes() {
  cbor.serialise(fixtures.registry_datum) == golden_registry_datum
}

const golden_title_active: ByteArray =
  #"d8799f01581cca0000000000000000000000000000000000000000000000000000015820b1000000000000000000000000000000000000000000000000000000000000015820d000000000000000000000000000000000000000000000000000000000000002581ce1000000000000000000000000000000000000000000000000000002d87980ff"

test golden_title_active_bytes() {
  cbor.serialise(fixtures.title_active) == golden_title_active
}

const golden_title_pledged: ByteArray =
  #"d8799f01581cca0000000000000000000000000000000000000000000000000000015820b1000000000000000000000000000000000000000000000000000000000000015820d000000000000000000000000000000000000000000000000000000000000002581ce1000000000000000000000000000000000000000000000000000002d87a9fd8799f581c1d0000000000000000000000000000000000000000000000000000045820c10000000000000000000000000000000000000000000000000000000000000358204e000000000000000000000000000000000000000000000000000000000000041b000001a2814c7000ffffff"

test golden_title_pledged_bytes() {
  cbor.serialise(fixtures.title_pledged) == golden_title_pledged
}

const golden_title_listed_swap_unpledged: ByteArray =
  #"d8799f01581cca0000000000000000000000000000000000000000000000000000015820b1000000000000000000000000000000000000000000000000000000000000015820d000000000000000000000000000000000000000000000000000000000000002581ce1000000000000000000000000000000000000000000000000000002d87b9fd87a80d8799f581c1e0000000000000000000000000000000000000000000000000000031b000001a26cb30000d8799f1b0000000b4ad3450000ffffffff"

test golden_title_listed_swap_unpledged_bytes() {
  cbor.serialise(fixtures.title_listed_swap_unpledged) == golden_title_listed_swap_unpledged
}

const golden_title_listed_swap_pledged: ByteArray =
  #"d8799f01581cca0000000000000000000000000000000000000000000000000000015820b1000000000000000000000000000000000000000000000000000000000000015820d000000000000000000000000000000000000000000000000000000000000002581ce1000000000000000000000000000000000000000000000000000002d87b9fd8799fd8799f581c1d0000000000000000000000000000000000000000000000000000045820c10000000000000000000000000000000000000000000000000000000000000358204e000000000000000000000000000000000000000000000000000000000000041b000001a2814c7000ffffd8799f581c1e0000000000000000000000000000000000000000000000000000031b000001a26cb30000d8799f1b0000000b4ad345001b00000006fc23ac00ffffffff"

test golden_title_listed_swap_pledged_bytes() {
  cbor.serialise(fixtures.title_listed_swap_pledged) == golden_title_listed_swap_pledged
}

const golden_title_listed_bank_confirmed: ByteArray =
  #"d8799f01581cca0000000000000000000000000000000000000000000000000000015820b1000000000000000000000000000000000000000000000000000000000000015820d000000000000000000000000000000000000000000000000000000000000002581ce1000000000000000000000000000000000000000000000000000002d87b9fd8799fd8799f581c1d0000000000000000000000000000000000000000000000000000045820c10000000000000000000000000000000000000000000000000000000000000358204e000000000000000000000000000000000000000000000000000000000000041b000001a2814c7000ffffd8799f581c1e0000000000000000000000000000000000000000000000000000031b000001a26cb30000d87a9f581cbc00000000000000000000000000000000000000000000000000000558207400000000000000000000000000000000000000000000000000000000000005ffffffff"

test golden_title_listed_bank_confirmed_bytes() {
  cbor.serialise(fixtures.title_listed_bank_confirmed) == golden_title_listed_bank_confirmed
}

// --- Spend redeemers of a title (`TitleAction`) ----------------------------------

const golden_action_transfer: ByteArray =
  #"d8799f581c1e000000000000000000000000000000000000000000000000000003ff"

test golden_action_transfer_bytes() {
  cbor.serialise(action_transfer) == golden_action_transfer
}

const golden_action_pledge: ByteArray =
  #"d87a9fd8799f581c1d0000000000000000000000000000000000000000000000000000045820c10000000000000000000000000000000000000000000000000000000000000358204e000000000000000000000000000000000000000000000000000000000000041b000001a2814c7000ffff"

test golden_action_pledge_bytes() {
  cbor.serialise(action_pledge) == golden_action_pledge
}

const golden_action_release_pledge: ByteArray = #"d87b80"

test golden_action_release_pledge_bytes() {
  cbor.serialise(action_release_pledge) == golden_action_release_pledge
}

const golden_action_enforce: ByteArray =
  #"d87c9f581c1d000000000000000000000000000000000000000000000000000004ff"

test golden_action_enforce_bytes() {
  cbor.serialise(action_enforce) == golden_action_enforce
}

const golden_action_list: ByteArray =
  #"d87d9fd8799f581c1e0000000000000000000000000000000000000000000000000000031b000001a26cb30000d8799f1b0000000b4ad345001b00000006fc23ac00ffffff"

test golden_action_list_bytes() {
  cbor.serialise(action_list) == golden_action_list
}

const golden_action_cancel_listing: ByteArray = #"d87e80"

test golden_action_cancel_listing_bytes() {
  cbor.serialise(action_cancel_listing) == golden_action_cancel_listing
}

const golden_action_buy: ByteArray = #"d87f80"

test golden_action_buy_bytes() {
  cbor.serialise(action_buy) == golden_action_buy
}

const golden_action_confirm_release: ByteArray =
  #"d905009f58209a00000000000000000000000000000000000000000000000000000000000006ff"

test golden_action_confirm_release_bytes() {
  cbor.serialise(action_confirm_release) == golden_action_confirm_release
}

const golden_action_surrender: ByteArray = #"d9050180"

test golden_action_surrender_bytes() {
  cbor.serialise(action_surrender) == golden_action_surrender
}

// --- Mint redeemers of the title policy (`TitleMint`) ----------------------------

const golden_mint_issue: ByteArray =
  #"d8799fd8799f58205eed00000000000000000000000000000000000000000000000000000000000000ffff"

test golden_mint_issue_bytes() {
  cbor.serialise(mint_issue) == golden_mint_issue
}

const golden_mint_retire: ByteArray = #"d87a80"

test golden_mint_retire_bytes() {
  cbor.serialise(mint_retire) == golden_mint_retire
}

// --- Registry redeemers ----------------------------------------------------------

const golden_registry_bootstrap: ByteArray = #"d87980"

test golden_registry_bootstrap_bytes() {
  cbor.serialise(registry_bootstrap) == golden_registry_bootstrap
}

const golden_registry_update: ByteArray = #"d87980"

test golden_registry_update_bytes() {
  cbor.serialise(registry_update) == golden_registry_update
}

// --- The seed and the title asset name -------------------------------------------

const golden_seed: ByteArray =
  #"d8799f58205eed00000000000000000000000000000000000000000000000000000000000000ff"

test golden_seed_bytes() {
  cbor.serialise(fixtures.seed) == golden_seed
}

/// The asset name of the title minted with `fixtures.seed`: blake2b_256 of the seed's CBOR
/// (DESIGN §5.4). These are the 32 bytes of the name itself, not CBOR.
const golden_title_asset_name: ByteArray =
  #"8b69cc21ee52312e588cfa614dafabad97eca04240b6d38fc323fc0d6190f557"

test golden_title_asset_name_bytes() {
  crypto.blake2b_256(cbor.serialise(fixtures.seed)) == golden_title_asset_name
}

// --- Encoding rules ------------------------------------------------------------

fn fill(byte: Int, count: Int) -> ByteArray {
  if count <= 0 {
    #""
  } else {
    bytearray.push(fill(byte, count - 1), byte)
  }
}

/// Integers on both sides of every width: one byte, two, four, eight, then a big number.
fn data_integers() -> Data {
  let integers: List<Int> = [
    0,
    23,
    24,
    255,
    256,
    65535,
    65536,
    4294967295,
    4294967296,
    18446744073709551615,
    18446744073709551616,
    -1,
    -24,
    -25,
    -256,
    -257,
    -4294967296,
    -4294967297,
    -18446744073709551616,
    -18446744073709551617,
  ]
  let data: Data = integers
  data
}

/// 2^600 and -(2^600) - 1: big numbers of 76 bytes, more than fit in one 64-byte chunk.
fn data_integer_wide() -> Data {
  let integers: List<Int> = [math.pow(2, 600), -math.pow(2, 600) - 1]
  let data: Data = integers
  data
}

/// Byte strings of 0, 1, 23, 24, 64, 65 and 129 bytes: over 64 bytes they are split in chunks.
fn data_byte_strings() -> Data {
  let strings: List<ByteArray> = [
    #"",
    #"01",
    fill(0x17, 23),
    fill(0x18, 24),
    fill(0x40, 64),
    fill(0x41, 65),
    fill(0x81, 129),
  ]
  let data: Data = strings
  data
}

/// Constructors 0, 6, 7, 127, 128 and 65536, with and without fields.
fn data_constructors() -> Data {
  builtin.list_data(
    [
      builtin.constr_data(0, []),
      builtin.constr_data(6, [builtin.i_data(1)]),
      builtin.constr_data(7, []),
      builtin.constr_data(7, [builtin.i_data(1)]),
      builtin.constr_data(127, [builtin.b_data(#"7f")]),
      builtin.constr_data(128, []),
      builtin.constr_data(128, [builtin.i_data(1), builtin.b_data(#"80")]),
      builtin.constr_data(65536, [builtin.constr_data(128, [])]),
    ],
  )
}

/// Empty and nested lists and maps. A map keeps the order it was written in.
fn data_maps_and_lists() -> Data {
  builtin.list_data(
    [
      builtin.list_data([]),
      builtin.map_data([]),
      builtin.map_data(
        [
          Pair(builtin.i_data(2), builtin.b_data(#"02")),
          Pair(builtin.i_data(1), builtin.list_data([builtin.i_data(1)])),
          Pair(builtin.b_data(#"00"), builtin.map_data([])),
        ],
      ),
      builtin.list_data(
        [builtin.list_data([]), builtin.list_data([builtin.list_data([])])],
      ),
    ],
  )
}

const golden_data_integers: ByteArray =
  #"9f0017181818ff19010019ffff1a000100001affffffff1b00000001000000001bffffffffffffffffc2490100000000000000002037381838ff3901003affffffff3b00000001000000003bffffffffffffffffc349010000000000000000ff"

test golden_data_integers_bytes() {
  cbor.serialise(data_integers()) == golden_data_integers
}

const golden_data_integer_wide: ByteArray =
  #"9fc25f5840010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004c000000000000000000000000ffc35f5840010000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000004c000000000000000000000000ffff"

test golden_data_integer_wide_bytes() {
  cbor.serialise(data_integer_wide()) == golden_data_integer_wide
}

const golden_data_byte_strings: ByteArray =
  #"9f40410157171717171717171717171717171717171717171717171758181818181818181818181818181818181818181818181818185840404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040404040405f5840414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141414141ff5f5840818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181815840818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181818181814181ffff"

test golden_data_byte_strings_bytes() {
  cbor.serialise(data_byte_strings()) == golden_data_byte_strings
}

const golden_data_constructors: ByteArray =
  #"9fd87980d87f9f01ffd9050080d905009f01ffd905789f417fffd86682188080d8668218809f014180ffd866821a000100009fd86682188080ffff"

test golden_data_constructors_bytes() {
  cbor.serialise(data_constructors()) == golden_data_constructors
}

const golden_data_maps_and_lists: ByteArray =
  #"9f80a0a3024102019f01ff4100a09f809f80ffffff"

test golden_data_maps_and_lists_bytes() {
  cbor.serialise(data_maps_and_lists()) == golden_data_maps_and_lists
}
